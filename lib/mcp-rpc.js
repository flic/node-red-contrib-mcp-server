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
const { EXTENSION: SKILLS }          = require('./skills');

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
    annotations: { readOnlyHint: true, openWorldHint: false }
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

// Protocol versions (4.0.0). 2026-07-28 has no handshake and no sessions: each request carries its
// version in _meta and in the MCP-Protocol-Version header, and server/discover says what the server
// is. The older ones open with initialize. This server is stateless either way, so it serves both
// eras on one endpoint: a request with the modern _meta is served as 2026-07-28, initialize and
// everything else as the version the client negotiated (MCP-Protocol-Version, or 2025-03-26 when
// absent, as 2025-11-25 says).
const MODERN  = '2026-07-28';
const LEGACY  = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SUPPORTED = [MODERN].concat(LEGACY);
const META    = 'io.modelcontextprotocol/';
// JSON-RPC codes of 2026-07-28.
const HEADER_MISMATCH = -32020;
const UNSUPPORTED_VERSION = -32022;

// handleRpc(body, claims, deps, http?) → { status, headers?, body?, problem? }
//   body    — the parsed JSON-RPC request (may be null/undefined)
//   claims  — the caller's verified JWT claims (from requireBearer)
//   deps    — {
//     serverName, serverVersion, instructions, // instructions: a string, or a function giving one
//     requiredClaim, requiredValue,            // the server-wide claim gate (what the user may do)
//     requiredScope,                           // the server-wide scope gate (what the client may do)
//     tools,                                   // live registry: name → { description, schema, timeoutMs, requiredValue, validate }
//     skill,                                   // optional: { uri, text, entry } (parseSkill in lib/skills.js)
//     callTool(name, timeoutMs, args, claims), // dispatch one dynamic tool call, resolves content
//     status(statusObj)                        // optional node.status passthrough
//   }
//   http    — { headers }: the request's headers, lower-case names as Node gives them
// An absent body field is missing from the result: body:undefined means "no JSON body"
// (used for the 202 notification ack). problem: why a request was refused at the protocol level
// (version, headers), for the node to log.
async function handleRpc(body, claims, deps, http) {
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

    const headers = (http && http.headers) || {};
    const header  = name => { const v = headers[name]; return Array.isArray(v) ? v[0] : v; };
    const meta    = params._meta && typeof params._meta === 'object' ? params._meta : {};
    // The era: modern per-request _meta, or the handshake and what follows it.
    const modernVersion = method !== 'initialize' ? meta[META + 'protocolVersion'] : undefined;
    const modern = modernVersion !== undefined;
    const serverInfo = { name: serverName, version: serverVersion };

    // 2026-07-28 results say they are complete and who answers; a cacheable one for how long.
    const decorate = result => modern
        ? Object.assign({}, result, { resultType: 'complete', _meta: Object.assign({}, result._meta, { [META + 'serverInfo']: serverInfo }) })
        : result;
    const respond = (result, hdrs) => ({ status: 200, headers: hdrs, body: { jsonrpc: '2.0', id, result: decorate(result) } });
    const rpcErr  = (code, message)   => ({ status: 200, body: { jsonrpc: '2.0', id, error: { code, message } } });
    const refuse  = (httpStatus, code, message, data) => ({ status: httpStatus, problem: message,
        body: { jsonrpc: '2.0', id, error: Object.assign({ code, message }, data ? { data } : {}) } });

    // ── Version and headers, before anything else is looked at ──
    if (modern) {
        const said = header('mcp-protocol-version');
        if (said !== modernVersion) {
            return refuse(400, HEADER_MISMATCH, 'Header mismatch: MCP-Protocol-Version header value '
                + (said === undefined ? 'missing' : '\'' + said + '\'') + ' does not match body value \'' + modernVersion + '\'');
        }
        if (modernVersion !== MODERN) {
            return refuse(400, UNSUPPORTED_VERSION, 'Unsupported protocol version', { supported: SUPPORTED, requested: modernVersion });
        }
    } else if (method !== 'initialize') {
        const said = header('mcp-protocol-version');
        if (said === MODERN) {
            return refuse(400, -32602, 'Invalid params: a ' + MODERN + ' request needs _meta["' + META + 'protocolVersion"]');
        }
        if (said !== undefined && !LEGACY.includes(said)) {
            return refuse(400, -32602, 'Unsupported protocol version', { supported: SUPPORTED, requested: said });
        }
    }
    // A notification (no id) is accepted without an answer: 202, both eras.
    if (body.id === undefined && method && method.startsWith('notifications/')) {
        return { status: 202 };
    }
    if (modern) {
        if (header('mcp-method') !== method) {
            return refuse(400, HEADER_MISMATCH, 'Header mismatch: Mcp-Method header value '
                + (header('mcp-method') === undefined ? 'missing' : '\'' + header('mcp-method') + '\'') + ' does not match body value \'' + method + '\'');
        }
        if (method === 'tools/call' && header('mcp-name') !== params.name) {
            return refuse(400, HEADER_MISMATCH, 'Header mismatch: Mcp-Name header value '
                + (header('mcp-name') === undefined ? 'missing' : '\'' + header('mcp-name') + '\'') + ' does not match body value \'' + params.name + '\'');
        }
        if (method === 'resources/read' && header('mcp-name') !== params.uri) {
            return refuse(400, HEADER_MISMATCH, 'Header mismatch: Mcp-Name header value '
                + (header('mcp-name') === undefined ? 'missing' : '\'' + header('mcp-name') + '\'') + ' does not match body value \'' + params.uri + '\'');
        }
        if (!meta[META + 'clientCapabilities'] || typeof meta[META + 'clientCapabilities'] !== 'object') {
            return refuse(400, -32602, 'Invalid params: _meta["' + META + 'clientCapabilities"] is required');
        }
    }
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

    // The server's skill, for a caller its gates let in. Modern only, since an older version has no way
    // to declare an extension.
    const skill = modern && allowed && deps.skill ? deps.skill : null;

    // The instructions as initialize and server/discover give them: the server's text, the tool
    // names this caller may see, and how the rest are reached.
    const describe = (toolNames, search) => (instructions ? instructions + ' ' : '') +
        (toolNames.length ? 'Available tools: ' + toolNames.join(', ') + '.' : '') +
        (search ? ' Those not in the tool list are found with ' + SEARCH_TOOL + ' and called with ' + CALL_TOOL + '.' : '');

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
        if (!gate.allows(entry.requiredValue, entry.requiredScope)) {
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
            if (e.toolError) {
                status({ fill: 'red', shape: 'dot', text: 'tool error' });
                return denied(e.message);
            }
            status(e.message === 'cancelled' ? { fill: 'grey', shape: 'ring', text: 'cancelled' } : { fill: 'red', shape: 'dot', text: 'timeout' });
            return toolOk(JSON.stringify({ error: e.message === 'timeout' ? 'Tool timed out: ' + toolName : e.message }));
        }
    }

    if (method === 'initialize') {
        status({ fill: 'green', shape: 'dot', text: 'connected' });
        // Don't leak tool names to callers who lack the required claim — neither the
        // server's own list nor any individual tool's. Same filter as tools/list.
        const toolNames = allowed ? visibleTools(tools, gate).map(t => t.name) : [];
        const search = searchable();
        // The client's version when it is one of ours, else the latest we have (2025-11-25 lifecycle).
        const asked = params.protocolVersion;
        return respond({
            protocolVersion : LEGACY.includes(asked) ? asked : LEGACY[0],
            capabilities    : { tools: {} },
            serverInfo      : serverInfo,
            instructions    : describe(toolNames, search)
        }, { 'Cache-Control': 'no-store' });
    }

    // 2026-07-28: what the server is, in place of initialize. Not cached: the tools and the
    // instructions follow deploys and what the caller may see.
    if (method === 'server/discover') {
        status({ fill: 'green', shape: 'dot', text: 'connected' });
        const toolNames = allowed ? visibleTools(tools, gate).map(t => t.name) : [];
        const text = describe(toolNames, searchable());
        const capabilities = Object.assign({ tools: {} },
            skill ? { resources: {}, extensions: { [SKILLS]: {} } } : {});
        return respond(Object.assign({ supportedVersions: SUPPORTED, capabilities },
            text ? { instructions: text } : {}, { ttlMs: 0, cacheScope: 'private' }), { 'Cache-Control': 'no-store' });
    }

    // MCP-level keepalive; some clients probe with it and treat an error as a dead server.
    if (method === 'ping') {
        return respond({});
    }

    if (method === 'tools/list') {
        // In 2026-07-28 a cacheable result: private (it follows the caller's claims), and stale at
        // once, since a deploy changes it and a stateless server cannot say so.
        const cache = modern ? { ttlMs: 0, cacheScope: 'private' } : {};
        if (!allowed) return respond(Object.assign({ tools: [] }, cache));
        const search = searchable();
        if (!search) return respond(Object.assign({ tools: visibleTools(tools, gate) }, cache));
        const listed = search.visible.filter(t => (toolEntry(t.name) || {}).alwaysListed);
        if (search.own(SEARCH_TOOL)) listed.push(SEARCH_DEFINITION);
        if (search.own(CALL_TOOL)) listed.push(CALL_DEFINITION);
        return respond(Object.assign({ tools: listed }, cache));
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

        // A protocol error with Invalid params, as the 2025-11-25 and 2026-07-28 tools pages show it.
        return rpcErr(-32602, 'Unknown tool: ' + toolName);
    }

    // The skill (4.2.0), and the resources methods a server with resources must answer. Private and
    // stale at once, as tools/list. Without a skill the methods are unknown, as they are undeclared.
    if (skill) {
        const cache = { ttlMs: 0, cacheScope: 'private' };
        const known = params.uri === skill.uri;
        if (method === 'skills/list') return respond(Object.assign({ skills: [skill.entry] }, cache));
        if (method === 'skills/get') {
            return known ? respond(Object.assign({ skill: skill.entry }, cache)) : rpcErr(-32602, 'Unknown skill: ' + params.uri);
        }
        if (method === 'resources/read') {
            return known
                ? respond(Object.assign({ contents: [{ uri: skill.uri, mimeType: 'text/markdown', text: skill.text }] }, cache))
                : rpcErr(-32602, 'Resource not found: ' + params.uri);
        }
        // The skill is found with skills/list; there are no other resources.
        if (method === 'resources/list') return respond(Object.assign({ resources: [] }, cache));
        if (method === 'resources/templates/list') return respond(Object.assign({ resourceTemplates: [] }, cache));
    }

    // 2026-07-28: an unknown method is a 404 as well.
    if (modern) return Object.assign(rpcErr(-32601, 'Unknown method: ' + (method || 'null')), { status: 404 });
    return rpcErr(-32601, 'Unknown method: ' + (method || 'null'));
}

module.exports = { handleRpc, SUPPORTED, MODERN, LEGACY };
