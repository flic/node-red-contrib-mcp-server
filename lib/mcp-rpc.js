'use strict';
// The MCP JSON-RPC dispatcher: everything that decides what a caller may see and do —
// initialize, tools/list, tools/call, ping — separated from Express and Node-RED so the
// whole decision surface is unit-testable. The mcp-server node's route handler is thin
// glue: authenticate, call handleRpc, write the described response.
//
// Side effects stay injected via deps: `callTool` performs the actual flow dispatch
// (pending-call promise, event emit, timeout) and `status` updates the node's editor
// badge. handleRpc itself never touches the network or the runtime.

const { createToolGate, visibleTools } = require('./claim-gate');
const { validateArgs, withoutNulls } = require('./schema');
const { createToolIndex }            = require('./tool-search');

// Server-side tool search (deps.toolSearch): tools/list offers the tools registered as always
// listed, plus these two. A server cannot change what a client has loaded, so the rest is reached
// through call_tool — which means the client sees call_tool, not the tool, for those calls.
const SEARCH_TOOL = 'search_tools';
const CALL_TOOL   = 'call_tool';
const SEARCH_DEFINITION = {
    name: SEARCH_TOOL,
    description: 'Find tools on this server that are not listed. Describe what you need in English, with words '
        + 'likely to be in the tool names, or give exact names. Answers each tool\'s name, description and input '
        + 'schema; call it with ' + CALL_TOOL + '.',
    inputSchema: {
        type: 'object',
        properties: {
            query: { type: 'string', description: 'What the tool should do, in English keywords' },
            names: { type: 'array', items: { type: 'string' }, description: 'Exact tool names' },
            limit: { type: 'integer', minimum: 1, maximum: 10, description: 'At most this many (default 5)' }
        }
    },
    annotations: { readOnlyHint: true }
};
const CALL_DEFINITION = {
    name: CALL_TOOL,
    description: 'Call a tool found with ' + SEARCH_TOOL + ', by its name, with arguments that follow its input schema.',
    inputSchema: {
        type: 'object',
        properties: {
            name: { type: 'string', description: 'The tool\'s exact name' },
            arguments: { type: 'object', description: 'The tool\'s arguments' }
        },
        required: ['name']
    }
};

// handleRpc(body, claims, deps) → { status, headers?, body? }
//   body    — the parsed JSON-RPC request (may be null/undefined)
//   claims  — the caller's verified JWT claims (from requireBearer)
//   deps    — {
//     serverName, serverVersion, instructions, // instructions: a string, or a function giving one
//     requiredClaim, requiredValue,            // the server-wide claim gate (what the user may do)
//     requiredScope,                           // the server-wide scope gate (what the client may do)
//     tools,                                   // live registry: name → { description, schema, timeoutMs, requiredValue, validate }
//     callTool(name, timeoutMs, args, claims), // dispatch one dynamic tool call, resolves content
//     status(statusObj)                        // optional node.status passthrough
//   }
// An absent body field is missing from the result: body:undefined means "no JSON body"
// (used for the 204 notification ack).
async function handleRpc(body, claims, deps) {
    const {
        serverName, serverVersion,
        requiredClaim, requiredValue,
        requiredScope,
        tools, callTool,
        status = () => {}
    } = deps;

    // A function when nodes contribute text after the server started (an MCP Admin node does).
    const instructions = (typeof deps.instructions === 'function' ? deps.instructions() : deps.instructions) || '';

    body = body || {};
    const id     = body.id !== undefined ? body.id : null;
    const method = body.method || null;
    const params = body.params || {};

    const respond = (result, headers) => ({ status: 200, headers, body: { jsonrpc: '2.0', id, result } });
    const rpcErr  = (code, message)   => ({ status: 200, body: { jsonrpc: '2.0', id, error: { code, message } } });
    const toolOk  = text => respond({ content: [{ type: 'text', text }] });
    // Denials surfaced as a tool result (isError) rather than a JSON-RPC protocol error —
    // clients show a result's text to the model, but collapse a protocol error into a
    // generic "tool execution failed" with no reason.
    const denied  = text => respond({ content: [{ type: 'text', text }], isError: true });

    // One gate per request: `serverGranted` is the whole-server list, `allows(list)` adds a
    // tool's own list on top of it. Every tool goes through `allows`.
    // Two axes, ANDed: the claim says what the user may do, the scope what the client was
    // authorized to do on their behalf (see createToolGate).
    const gate    = createToolGate({ claims, claimName: requiredClaim, serverValue: requiredValue,
                                     serverScope: requiredScope });
    const allowed = gate.serverGranted;

    // The registry may be a plain object built by older code — never resolve caller-supplied
    // names ("__proto__", "constructor", …) through its prototype chain.
    const toolEntry = name =>
        Object.prototype.hasOwnProperty.call(tools, name) ? tools[name] : undefined;

    // With tool search on, and something for it to find: the tools this caller may see that are
    // not always listed. A registered tool named search_tools or call_tool keeps its name.
    const searchable = () => {
        if (!deps.toolSearch || !allowed) return null;
        const visible = visibleTools(tools, gate);
        const hidden = visible.filter(t => !(toolEntry(t.name) || {}).alwaysListed);
        if (!hidden.length) return null;
        return { visible, hidden, own: name => !toolEntry(name) };
    };

    // One call of a registered tool: the per-tool gate, the argument check, the flow. tools/call
    // and call_tool both come here, so the gates cannot differ between the two ways in.
    async function callEntry(toolName, args) {
        status({ fill: 'blue', shape: 'dot', text: toolName });
        const entry = toolEntry(toolName);
        if (!entry) return null;
        // Per-tool gate, checked on every call rather than only at listing time.
        if (!gate.allows(entry.requiredValue)) {
            status({ fill: 'red', shape: 'ring', text: 'forbidden' });
            return denied('Access denied: the "' + toolName + '" tool requires a permission '
                + 'your token does not have. This is a permission restriction, not a tool error.');
        }
        // Arguments are the caller's: checked against the tool's own schema before a flow builds
        // anything from them. A tool can opt out (validate: false), never by default.
        if (entry.validate !== false) {
            const problems = validateArgs(entry.schema, args);
            if (problems.length) {
                status({ fill: 'red', shape: 'ring', text: 'invalid arguments' });
                return denied('Invalid arguments for "' + toolName + '": ' + problems.join('; ')
                    + '. Check the tool\'s input schema and call again.');
            }
            args = withoutNulls(entry.schema, args);
        }
        try {
            const result = await callTool(toolName, entry.timeoutMs || 30000, args, claims);
            status({ fill: 'green', shape: 'dot', text: 'ready' });
            return Array.isArray(result)
                ? respond({ content: result })
                : toolOk(result);
        } catch (e) {
            status({ fill: 'red', shape: 'dot', text: 'timeout' });
            return toolOk(JSON.stringify({ error: e.message === 'timeout' ? 'Tool timed out: ' + toolName : e.message }));
        }
    }

    if (method === 'initialize') {
        status({ fill: 'green', shape: 'dot', text: 'connected' });
        // Don't leak tool names to callers who lack the required claim — neither the
        // server's own list nor any individual tool's. Same filter as tools/list.
        const toolNames = allowed ? visibleTools(tools, gate).map(t => t.name) : [];
        const search = searchable();
        return respond({
            protocolVersion : '2024-11-05',
            capabilities    : { tools: {} },
            serverInfo      : { name: serverName, version: serverVersion },
            instructions    : (instructions ? instructions + ' ' : '') +
                              (toolNames.length ? 'Available tools: ' + toolNames.join(', ') + '.' : '') +
                              (search ? ' Those not in the tool list are found with ' + SEARCH_TOOL
                                  + ' and called with ' + CALL_TOOL + '.' : '')
        }, { 'Cache-Control': 'no-store' });
    }

    if (method === 'notifications/initialized') {
        return { status: 204 };
    }

    // MCP-level keepalive; some clients probe with it and treat an error as a dead server.
    if (method === 'ping') {
        return respond({});
    }

    if (method === 'tools/list') {
        if (!allowed) return respond({ tools: [] });
        const search = searchable();
        if (!search) return respond({ tools: visibleTools(tools, gate) });
        const listed = search.visible.filter(t => (toolEntry(t.name) || {}).alwaysListed);
        if (search.own(SEARCH_TOOL)) listed.push(SEARCH_DEFINITION);
        if (search.own(CALL_TOOL)) listed.push(CALL_DEFINITION);
        return respond({ tools: listed });
    }

    if (method === 'tools/call') {
        if (!allowed) {
            return denied('Access denied: your account lacks the required permission to use this server.');
        }
        const toolName = params.name;
        const args     = params.arguments || {};

        const direct = await callEntry(toolName, args);
        if (direct) return direct;

        const search = searchable();
        if (search && toolName === SEARCH_TOOL) {
            const index = createToolIndex(search.visible);
            const names = Array.isArray(args.names) ? args.names.map(String) : [];
            const found = index.search(String(args.query || ''), { names, limit: args.limit });
            if (!found.length) {
                return toolOk('No tools matched. Try other words — in English, as they would appear in tool '
                    + 'names — or exact names.');
            }
            const byName = new Map(search.visible.map(t => [t.name, t]));
            return toolOk(found.map(n => {
                const t = byName.get(n);
                return '## ' + n + '\n' + (t.description || '') + '\nInput schema: ' + JSON.stringify(t.inputSchema);
            }).join('\n\n') + '\n\nCall these with ' + CALL_TOOL + ' { "name": …, "arguments": { … } }.');
        }
        if (search && toolName === CALL_TOOL) {
            const inner = typeof args.name === 'string' ? args.name : '';
            const innerArgs = args.arguments && typeof args.arguments === 'object' ? args.arguments : {};
            // A name the caller may not see is answered like one that does not exist.
            const viaSearch = search.visible.some(t => t.name === inner) ? await callEntry(inner, innerArgs) : null;
            if (viaSearch) return viaSearch;
            return denied('Unknown tool: ' + inner + '. Find tools with ' + SEARCH_TOOL + '.');
        }

        return rpcErr(-32601, 'Unknown tool: ' + toolName);
    }

    return rpcErr(-32601, 'Unknown method: ' + (method || 'null'));
}

module.exports = { handleRpc };
