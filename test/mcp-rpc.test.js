'use strict';

const assert = require('node:assert');
const { handleRpc } = require('../lib/mcp-rpc');

// Deliberately a plain object (not null-prototype): handleRpc must not resolve
// caller-supplied names through the prototype chain regardless of registry flavour.
function registry() {
    return {
        open  : { description: 'open tool',  schema: { type: 'object', properties: {} }, timeoutMs: 5000, requiredValue: '' },
        gated : { description: 'gated tool', schema: { type: 'object', properties: {} }, timeoutMs: 5000, requiredValue: 'media' }
    };
}

function deps(overrides = {}) {
    return Object.assign({
        serverName        : 'test-server',
        serverVersion     : '9.9.9',
        instructions      : '',
        requiredClaim     : 'groups',
        requiredValue     : '',
        tools             : registry(),
        callTool          : async () => 'tool ok'
    }, overrides);
}

const claims = groups => ({ sub: 'u', groups });

const call = (name, d) => handleRpc({ id: 1, method: 'tools/call', params: { name } }, d.claims, d.deps);

describe('lib/mcp-rpc initialize', function () {
    it('lists visible tool names, server info and no-store caching', async function () {
        const out = await handleRpc({ id: 1, method: 'initialize' }, claims(['media']), deps());
        assert.strictEqual(out.status, 200);
        assert.deepStrictEqual(out.headers, { 'Cache-Control': 'no-store' });
        assert.strictEqual(out.body.result.serverInfo.version, '9.9.9');
        assert.strictEqual(out.body.result.instructions, 'Available tools: open, gated.');
    });

    it('prefixes configured instructions and hides gated tools from unqualified callers', async function () {
        const out = await handleRpc({ id: 1, method: 'initialize' }, claims(['guest']),
            deps({ instructions: 'Be nice.' }));
        assert.strictEqual(out.body.result.instructions, 'Be nice. Available tools: open.');
    });

    it('names no tools at all when the server list is not cleared', async function () {
        const out = await handleRpc({ id: 1, method: 'initialize' }, claims(['guest']),
            deps({ requiredValue: 'staff' }));
        assert.strictEqual(out.body.result.instructions, '');
    });
});

describe('lib/mcp-rpc protocol plumbing', function () {
    it('acks notifications/initialized with a bodyless 204', async function () {
        const out = await handleRpc({ method: 'notifications/initialized' }, claims([]), deps());
        assert.strictEqual(out.status, 204);
        assert.strictEqual(out.body, undefined);
    });

    it('answers ping with an empty result', async function () {
        const out = await handleRpc({ id: 7, method: 'ping' }, claims([]), deps());
        assert.deepStrictEqual(out.body, { jsonrpc: '2.0', id: 7, result: {} });
    });

    it('echoes the request id, defaulting to null', async function () {
        const out = await handleRpc({ method: 'nope' }, claims([]), deps());
        assert.strictEqual(out.body.id, null);
        assert.strictEqual(out.body.error.code, -32601);
    });

    it('rejects unknown methods and a missing body without throwing', async function () {
        const out = await handleRpc(undefined, claims([]), deps());
        assert.strictEqual(out.body.error.code, -32601);
    });
});

describe('lib/mcp-rpc tools/list', function () {
    it('filters by the per-tool gate', async function () {
        const out = await handleRpc({ id: 1, method: 'tools/list' }, claims(['guest']), deps());
        assert.deepStrictEqual(out.body.result.tools.map(t => t.name), ['open']);
    });

    it('is empty when the server list is not cleared, whatever the tool lists say', async function () {
        const out = await handleRpc({ id: 1, method: 'tools/list' }, claims(['media']),
            deps({ requiredValue: 'staff' }));
        assert.deepStrictEqual(out.body.result.tools, []);
    });
});

describe('lib/mcp-rpc scope gate', function () {
    // The client axis, ANDed with the claim: a read-only client must not act for a user who may.
    const scoped = (scope, extra) => Object.assign({ sub: 'u', groups: ['media'], scope }, extra);
    const list = d => handleRpc({ id: 1, method: 'tools/list' }, d.claims, d.deps);

    it('hides every tool from a token without the required scope', async function () {
        const out = await list({ claims: scoped('openid mcp:read'), deps: deps({ requiredScope: 'mcp:write' }) });
        assert.deepStrictEqual(out.body.result.tools, []);
    });

    it('refuses a call from a token without the required scope, whatever the user may do', async function () {
        const out = await call('open', { claims: scoped('openid'), deps: deps({ requiredScope: 'mcp:write' }) });
        assert.strictEqual(out.body.result.isError, true);
    });

    it('lets a token carrying the scope through to the claim gate', async function () {
        const out = await list({ claims: scoped('openid mcp:write'), deps: deps({ requiredScope: 'mcp:write' }) });
        assert.deepStrictEqual(out.body.result.tools.map(t => t.name).sort(), ['gated', 'open']);
    });

    it('imposes nothing when no scope is required', async function () {
        const out = await list({ claims: claims(['media']), deps: deps() });
        assert.strictEqual(out.body.result.tools.length, 2);
    });
});

describe('lib/mcp-rpc tools/call', function () {
    it('denies at the server gate with the server-level message', async function () {
        const out = await call('open', { claims: claims(['guest']), deps: deps({ requiredValue: 'staff' }) });
        assert.strictEqual(out.body.result.isError, true);
        assert.ok(out.body.result.content[0].text.includes('use this server'));
    });

    it('denies at the per-tool gate, naming the tool', async function () {
        const out = await call('gated', { claims: claims(['guest']), deps: deps() });
        assert.strictEqual(out.body.result.isError, true);
        assert.ok(out.body.result.content[0].text.includes('"gated" tool requires a permission'));
    });

    it('dispatches an allowed call and wraps a string result', async function () {
        const seen = [];
        const d = deps({ callTool: async (name, timeoutMs, args) => { seen.push([name, timeoutMs, args]); return 'did it'; } });
        const out = await handleRpc({ id: 1, method: 'tools/call', params: { name: 'open', arguments: { a: 1 } } },
            claims(['guest']), d);
        assert.deepStrictEqual(out.body.result.content, [{ type: 'text', text: 'did it' }]);
        assert.deepStrictEqual(seen, [['open', 5000, { a: 1 }]]);
    });

    it('passes an array result through as the content array', async function () {
        const blocks = [{ type: 'text', text: 'x' }, { type: 'image', data: '...' }];
        const out = await call('open', { claims: claims([]), deps: deps({ callTool: async () => blocks }) });
        assert.deepStrictEqual(out.body.result.content, blocks);
        assert.strictEqual(out.body.result.isError, undefined);
    });

    it('reports a timeout as a tool result, not a protocol error', async function () {
        const out = await call('open', { claims: claims([]), deps: deps({ callTool: async () => { throw new Error('timeout'); } }) });
        assert.deepStrictEqual(JSON.parse(out.body.result.content[0].text), { error: 'Tool timed out: open' });
    });

    it('returns -32601 for unknown tools, including prototype-chain names', async function () {
        for (const name of ['missing', '__proto__', 'constructor', 'hasOwnProperty']) {
            const out = await call(name, { claims: claims([]), deps: deps() });
            assert.strictEqual(out.body.error && out.body.error.code, -32601, name);
        }
    });
});

describe('lib/mcp-rpc argument validation', function () {
    const call = (args, entry) => handleRpc({ id: 9, method: 'tools/call', params: { name: 'tv', arguments: args } },
        { groups: [] }, deps({ tools: { tv: Object.assign({ description: 'tv', timeoutMs: 1000, requiredValue: '',
            schema: { type: 'object', required: ['tmdbId'], properties: { tmdbId: { type: 'integer' } } } }, entry) },
            callTool: async (n, t, a) => 'ran with ' + JSON.stringify(a) }));

    it('refuses arguments that do not match the schema, before the flow runs', async function () {
        const out = await call({ tmdbId: '../settings' });
        assert.strictEqual(out.body.result.isError, true);
        assert.ok(out.body.result.content[0].text.includes('tmdbId must be an integer'), out.body.result.content[0].text);
    });

    it('passes matching arguments through', async function () {
        const out = await call({ tmdbId: 7 });
        assert.deepStrictEqual(out.body.result.content, [{ type: 'text', text: 'ran with {"tmdbId":7}' }]);
    });

    it('hands the flow an optional null as not sent, as the check counted it', async function () {
        // A flow testing `=== undefined` would otherwise read the null as a value.
        const out = await call({ tmdbId: 7, season: null }, { schema: { type: 'object', required: ['tmdbId'],
            properties: { tmdbId: { type: 'integer' }, season: { type: 'integer' } } } });
        assert.deepStrictEqual(out.body.result.content, [{ type: 'text', text: 'ran with {"tmdbId":7}' }]);
    });

    it('lets a tool registered with validate: false take anything', async function () {
        const out = await call({ tmdbId: 'x' }, { validate: false });
        assert.ok(out.body.result.content[0].text.startsWith('ran with'));
    });
});

describe('lib/mcp-rpc tool search', function () {
    function searchRegistry() {
        const obj = { type: 'object', properties: { id: { type: 'string', description: 'Container id' } }, required: ['id'] };
        return {
            list_containers: { description: 'List containers.', schema: { type: 'object', properties: {} }, timeoutMs: 5000, requiredValue: '', alwaysListed: true },
            container_logs : { description: 'The last lines of a container log.', schema: obj, timeoutMs: 5000, requiredValue: '' },
            restart_secret : { description: 'Restart a container log shipper.', schema: obj, timeoutMs: 5000, requiredValue: 'admin' }
        };
    }
    const rpc = (method, params, groups, over) => handleRpc({ id: 1, method, params }, claims(groups),
        deps(Object.assign({ toolSearch: true, tools: searchRegistry() }, over)));

    it('lists the always-listed tools, search_tools and call_tool', async function () {
        const out = await rpc('tools/list', {}, ['guest']);
        assert.deepStrictEqual(out.body.result.tools.map(t => t.name), ['list_containers', 'search_tools', 'call_tool']);
        // search_tools only reads; what call_tool does depends on the tool it calls
        assert.deepStrictEqual(out.body.result.tools.map(t => t.annotations), [undefined, { readOnlyHint: true }, undefined]);
        const init = await rpc('initialize', {}, ['guest']);
        assert.match(init.body.result.instructions, /found with search_tools and called with call_tool\.$/);
    });

    it('is the plain list when off, or when nothing is hidden', async function () {
        const off = await rpc('tools/list', {}, ['guest'], { toolSearch: false });
        assert.deepStrictEqual(off.body.result.tools.map(t => t.name), ['list_containers', 'container_logs']);
        const reg = searchRegistry();
        reg.container_logs.alwaysListed = true;
        const all = await rpc('tools/list', {}, ['guest'], { tools: reg });
        assert.deepStrictEqual(all.body.result.tools.map(t => t.name), ['list_containers', 'container_logs']);
    });

    it('finds tools with their schema, never one the caller may not see', async function () {
        const guest = await rpc('tools/call', { name: 'search_tools', arguments: { query: 'container logs restart' } }, ['guest']);
        const text = guest.body.result.content[0].text;
        assert.match(text, /## container_logs\nThe last lines of a container log\.\nInput schema: \{"type":"object"/);
        assert.ok(!text.includes('restart_secret'));
        const admin = await rpc('tools/call', { name: 'search_tools', arguments: { names: ['restart_secret'] } }, ['admin']);
        assert.match(admin.body.result.content[0].text, /^## restart_secret/);
    });

    it('calls through call_tool with the same gates and argument checks as tools/call', async function () {
        const seen = [];
        const callTool = async (name, ms, args) => { seen.push([name, args]); return 'ran ' + name; };
        const ok = await rpc('tools/call', { name: 'call_tool', arguments: { name: 'container_logs', arguments: { id: 'x' } } }, ['guest'], { callTool });
        assert.strictEqual(ok.body.result.content[0].text, 'ran container_logs');
        const bad = await rpc('tools/call', { name: 'call_tool', arguments: { name: 'container_logs', arguments: {} } }, ['guest'], { callTool });
        assert.strictEqual(bad.body.result.isError, true);
        assert.match(bad.body.result.content[0].text, /^Invalid arguments for "container_logs"/);
        const hidden = await rpc('tools/call', { name: 'call_tool', arguments: { name: 'restart_secret', arguments: { id: 'x' } } }, ['guest'], { callTool });
        assert.strictEqual(hidden.body.result.isError, true);
        assert.match(hidden.body.result.content[0].text, /^Unknown tool: restart_secret\./);
        assert.deepStrictEqual(seen, [['container_logs', { id: 'x' }]]);
        // A hidden tool called by its own name still works, through the same checks.
        const direct = await rpc('tools/call', { name: 'container_logs', arguments: { id: 'y' } }, ['guest'], { callTool });
        assert.strictEqual(direct.body.result.content[0].text, 'ran container_logs');
    });

    it('lets a registered tool named search_tools keep its name', async function () {
        const reg = searchRegistry();
        reg.search_tools = { description: 'Mine.', schema: { type: 'object', properties: {} }, timeoutMs: 5000, requiredValue: '' };
        const callTool = async name => 'ran ' + name;
        const list = await rpc('tools/list', {}, ['guest'], { tools: reg });
        assert.deepStrictEqual(list.body.result.tools.map(t => t.name), ['list_containers', 'call_tool']);
        const out = await rpc('tools/call', { name: 'search_tools', arguments: {} }, ['guest'], { tools: reg, callTool });
        assert.strictEqual(out.body.result.content[0].text, 'ran search_tools');
    });

    it('leaves search_tools and call_tool unknown when the server has tool search off', async function () {
        const out = await rpc('tools/call', { name: 'search_tools', arguments: { query: 'x' } }, ['guest'], { toolSearch: false });
        assert.strictEqual(out.body.error.code, -32601);
    });
});
