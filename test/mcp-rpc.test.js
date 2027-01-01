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
        assert.strictEqual(out.body.result.instructions, 'Available tools: gated, open.');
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
    it('accepts notifications/initialized with a bodyless 202', async function () {
        const out = await handleRpc({ method: 'notifications/initialized' }, claims([]), deps());
        assert.strictEqual(out.status, 202);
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

    const perTool = () => ({
        requiredScope: 'mcp:a,mcp:b',
        tools: {
            a: { description: 'a', schema: { type: 'object', properties: {} }, timeoutMs: 5000, requiredValue: '', requiredScope: 'mcp:a' },
            b: { description: 'b', schema: { type: 'object', properties: {} }, timeoutMs: 5000, requiredValue: '', requiredScope: 'mcp:b' },
            free: { description: 'free', schema: { type: 'object', properties: {} }, timeoutMs: 5000, requiredValue: '' }
        }
    });
    const seen = async scope => (await list({ claims: scoped(scope), deps: deps(perTool()) })).body.result.tools.map(t => t.name);

    it('lists only the tools whose own scope the token carries', async function () {
        assert.deepStrictEqual(await seen('openid mcp:a'), ['a', 'free']);
        assert.deepStrictEqual(await seen('openid mcp:a mcp:b'), ['a', 'b', 'free']);
        assert.deepStrictEqual(await seen('openid'), []);
    });

    it('refuses a tool by name when its own scope is missing, and lets the others through', async function () {
        const refused = await call('b', { claims: scoped('openid mcp:a'), deps: deps(perTool()) });
        assert.strictEqual(refused.body.result.isError, true);
        assert.ok(refused.body.result.content[0].text.includes('Access denied'));
        const ok = await call('a', { claims: scoped('openid mcp:a'), deps: deps(perTool()) });
        assert.ok(!ok.body.result.isError);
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

    it('returns -32602 for unknown tools, including prototype-chain names', async function () {
        for (const name of ['missing', '__proto__', 'constructor', 'hasOwnProperty']) {
            const out = await call(name, { claims: claims([]), deps: deps() });
            assert.strictEqual(out.body.error && out.body.error.code, -32602, name);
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
        assert.deepStrictEqual(out.body.result.tools.map(t => t.annotations), [undefined, { readOnlyHint: true, openWorldHint: false }, undefined]);
        const init = await rpc('initialize', {}, ['guest']);
        assert.match(init.body.result.instructions, /found with search_tools and called with call_tool\.$/);
    });

    it('is the plain list when off, or when nothing is hidden', async function () {
        const off = await rpc('tools/list', {}, ['guest'], { toolSearch: false });
        assert.deepStrictEqual(off.body.result.tools.map(t => t.name), ['container_logs', 'list_containers']);
        const reg = searchRegistry();
        reg.container_logs.alwaysListed = true;
        const all = await rpc('tools/list', {}, ['guest'], { tools: reg });
        assert.deepStrictEqual(all.body.result.tools.map(t => t.name), ['container_logs', 'list_containers']);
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
        assert.strictEqual(out.body.error.code, -32602);
    });
});

describe('lib/mcp-rpc protocol versions (4.0.0)', function () {
    const M = 'io.modelcontextprotocol/';
    const modernMeta = extra => Object.assign({ [M + 'protocolVersion']: '2026-07-28', [M + 'clientCapabilities']: {},
        [M + 'clientInfo']: { name: 'c', version: '1' } }, extra);
    const headersFor = (method, name, version = '2026-07-28') => Object.assign({ 'mcp-protocol-version': version, 'mcp-method': method },
        name !== undefined ? { 'mcp-name': name } : {});
    const modern = (method, params, hdrs) => handleRpc({ jsonrpc: '2.0', id: 3, method,
        params: Object.assign({}, params, { _meta: modernMeta(params && params._meta) }) },
    claims(['media']), deps({ instructions: 'Server text.' }), { headers: hdrs || headersFor(method, params && params.name) });

    it('answers initialize with the client\'s version when it is one of the older ones, else 2025-11-25', async function () {
        const init = v => handleRpc({ id: 1, method: 'initialize', params: { protocolVersion: v } }, claims([]), deps());
        assert.strictEqual((await init('2025-06-18')).body.result.protocolVersion, '2025-06-18');
        assert.strictEqual((await init('2024-11-05')).body.result.protocolVersion, '2024-11-05');
        assert.strictEqual((await init('2026-07-28')).body.result.protocolVersion, '2025-11-25');
        assert.strictEqual((await init('1.0')).body.result.protocolVersion, '2025-11-25');
        assert.ok(!('resultType' in (await init('2025-11-25')).body.result));
    });

    it('describes the server with server/discover, uncached and private', async function () {
        const out = await modern('server/discover', {});
        assert.strictEqual(out.status, 200);
        const r = out.body.result;
        assert.strictEqual(r.resultType, 'complete');
        assert.deepStrictEqual(r.supportedVersions, ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
        assert.deepStrictEqual(r.capabilities, { tools: {} });
        assert.strictEqual(r.instructions, 'Server text. Available tools: gated, open.');
        assert.deepStrictEqual([r.ttlMs, r.cacheScope], [0, 'private']);
        assert.deepStrictEqual(r._meta[M + 'serverInfo'], { name: 'test-server', version: '9.9.9' });
    });

    it('marks modern results complete, with the server, and tools/list as a cacheable result; ping too', async function () {
        const list = (await modern('tools/list', {})).body.result;
        assert.deepStrictEqual([list.resultType, list.ttlMs, list.cacheScope], ['complete', 0, 'private']);
        assert.deepStrictEqual(list.tools.map(t => t.name), ['gated', 'open']);
        const call = (await modern('tools/call', { name: 'open', arguments: {} })).body.result;
        assert.strictEqual(call.resultType, 'complete');
        assert.ok(!('ttlMs' in call));
        assert.strictEqual((await modern('ping', {})).body.result.resultType, 'complete');
    });

    it('refuses mismatched or missing headers with 400 and -32020', async function () {
        const cases = [
            ['tools/list', {}, { 'mcp-method': 'tools/list' }, /MCP-Protocol-Version header value missing/],
            ['tools/list', {}, headersFor('tools/call'), /Mcp-Method header value 'tools\/call'/],
            ['tools/call', { name: 'open' }, headersFor('tools/call', 'gated'), /Mcp-Name header value 'gated' does not match body value 'open'/],
            ['tools/call', { name: 'open' }, headersFor('tools/call'), /Mcp-Name header value missing/],
            ['tools/list', {}, headersFor('tools/list', undefined, '2025-11-25'), /MCP-Protocol-Version header value '2025-11-25'/]
        ];
        for (const [method, params, hdrs, msg] of cases) {
            const out = await modern(method, params, hdrs);
            assert.strictEqual(out.status, 400, String(msg));
            assert.strictEqual(out.body.error.code, -32020);
            assert.match(out.body.error.message, msg);
            assert.ok(out.problem);
        }
    });

    it('refuses a modern version it does not have with -32022 and the supported list, and a request without capabilities', async function () {
        const out = await handleRpc({ id: 1, method: 'tools/list', params: { _meta: { [M + 'protocolVersion']: '2099-01-01', [M + 'clientCapabilities']: {} } } },
            claims([]), deps(), { headers: { 'mcp-protocol-version': '2099-01-01', 'mcp-method': 'tools/list' } });
        assert.deepStrictEqual([out.status, out.body.error.code, out.body.error.data.requested], [400, -32022, '2099-01-01']);
        assert.ok(out.body.error.data.supported.includes('2026-07-28'));
        const bare = await handleRpc({ id: 1, method: 'tools/list', params: { _meta: { [M + 'protocolVersion']: '2026-07-28' } } },
            claims([]), deps(), { headers: headersFor('tools/list') });
        assert.deepStrictEqual([bare.status, bare.body.error.code], [400, -32602]);
    });

    it('refuses an older-era request that names 2026-07-28 or a version it does not know, and assumes one when none is named', async function () {
        const legacy = hdrs => handleRpc({ id: 1, method: 'tools/list' }, claims([]), deps(), { headers: hdrs });
        assert.deepStrictEqual([(await legacy({ 'mcp-protocol-version': '2026-07-28' })).status, (await legacy({ 'mcp-protocol-version': '2026-07-28' })).body.error.code], [400, -32602]);
        assert.strictEqual((await legacy({ 'mcp-protocol-version': '1999-01-01' })).status, 400);
        assert.strictEqual((await legacy({ 'mcp-protocol-version': '2025-06-18' })).status, 200);
        assert.strictEqual((await legacy({})).status, 200);
        assert.ok(!('resultType' in (await legacy({})).body.result));
    });

    it('answers an unknown method with 404 in 2026-07-28 and as before in the older versions; notifications with 202', async function () {
        const out = await modern('resources/list', {});
        assert.deepStrictEqual([out.status, out.body.error.code], [404, -32601]);
        const old = await handleRpc({ id: 1, method: 'resources/list' }, claims([]), deps());
        assert.deepStrictEqual([old.status, old.body.error.code], [200, -32601]);
        const note = await handleRpc({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { _meta: modernMeta() } },
            claims([]), deps(), { headers: { 'mcp-protocol-version': '2026-07-28' } });
        assert.deepStrictEqual([note.status, note.body], [202, undefined]);
    });

    it('lists a tool\'s title before its description, when it has one', async function () {
        const out = await handleRpc({ id: 1, method: 'tools/list' }, claims([]), deps({ tools: {
            natverk: { title: 'Nätverk', description: 'n', schema: { type: 'object', properties: {} }, requiredValue: '' },
            resor: { description: 'r', schema: { type: 'object', properties: {} }, requiredValue: '' } } }));
        assert.deepStrictEqual(out.body.result.tools.map(t => Object.keys(t)), [['name', 'title', 'description', 'inputSchema'], ['name', 'description', 'inputSchema']]);
        assert.strictEqual(out.body.result.tools[0].title, 'Nätverk');
    });
});
