'use strict';
// Server configuration as the MCP Server node reads it: the route an empty path gives, the
// instructions nodes contribute, and the debug user's claims following the access claim.

const assert = require('node:assert');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { handleRpc } = require('../lib/mcp-rpc');
const { createMcpAuth } = require('../lib/mcp-auth');
const { localEndpoint } = require('../lib/admin/api');
const { instructionsFor } = require('../lib/admin/tools');

const SERVER = path.join(__dirname, '..', 'nodes', 'mcp-server.js');

function loadServer(config) {
    let ctor = null;
    const routes = [], warnings = [], handlers = {};
    const RED = {
        nodes: {
            createNode(node, cfg) { node.id = cfg.id; },
            registerType: (name, fn) => { if (name === 'ftb-mcp-server') ctor = fn; }
        },
        httpNode: {
            get : (p, ...chain) => { routes.push('GET ' + p); handlers['GET ' + p] = chain[chain.length - 1]; },
            post: (p, ...chain) => { routes.push('POST ' + p); handlers[p] = chain[chain.length - 1]; },
            delete: (p) => routes.push('DELETE ' + p),
            _router: { stack: [] }
        },
        settings: { httpAdminRoot: '/' }
    };
    delete require.cache[require.resolve(SERVER)];
    require(SERVER)(RED);
    const node = new EventEmitter();
    node.status = () => {}; node.log = () => {}; node.error = () => {};
    node.warn = m => warnings.push(m);
    node.credentials = { localDebugToken: 'dbg' };
    ctor.call(node, Object.assign({ id: 's1', serverUrl: 'https://mcp.example.com' }, config));
    // Calls the server's own MCP route the way Express would, past the middlewares.
    const call = (route, body) => new Promise(resolve => {
        const res = { set() { return res; }, status() { return res; }, json: b => resolve(b), send: () => resolve(undefined) };
        handlers[route]({ headers: { authorization: 'Bearer dbg' }, body }, res);
    });
    return { node, routes, warnings, call, handler: route => handlers[route] };
}

describe('MCP Server path', function () {
    it('serves /mcp/<path>, with both well-known forms', function () {
        const { routes, warnings } = loadServer({ path: 'tools' });
        assert.deepStrictEqual(routes.sort(), [
            'DELETE /mcp/tools',
            'GET /.well-known/oauth-protected-resource/mcp/tools',
            'GET /mcp/tools',
            'GET /mcp/tools/.well-known/oauth-protected-resource',
            'POST /mcp/tools']);
        assert.ok(!warnings.some(w => w.includes('hostname filtering')), warnings.join('\n'));
    });

    it('serves /mcp itself when the path is empty, and warns without hostname filtering', function () {
        const { routes, warnings } = loadServer({ path: '' });
        assert.deepStrictEqual(routes.sort(), [
            'DELETE /mcp',
            'GET /.well-known/oauth-protected-resource/mcp',
            'GET /mcp',
            'GET /mcp/.well-known/oauth-protected-resource',
            'POST /mcp']);
        assert.ok(warnings.some(w => w.includes('without hostname filtering')), warnings.join('\n'));
    });

    it('does not warn about a bare /mcp that is filtered by hostname', function () {
        const { warnings } = loadServer({ path: '/', filterHost: true });
        assert.ok(!warnings.some(w => w.includes('hostname filtering')), warnings.join('\n'));
    });
});

describe('MCP Server resource_name', function () {
    const named = config => {
        const { handler } = loadServer({ path: 'tools', ...config });
        let meta;
        const res = { status() { return res; }, json: b => { meta = b; } };
        handler('GET /.well-known/oauth-protected-resource/mcp/tools')({}, res);
        return meta.resource_name;
    };
    it('is the node name, then Server name, then the default server name', function () {
        assert.strictEqual(named({ name: ' Seerr ', serverName: 'seerr-id' }), 'Seerr');
        assert.strictEqual(named({ name: '', serverName: 'seerr-id' }), 'seerr-id');
        assert.strictEqual(named({}), 'mcp-tools');
    });
});

describe('MCP Server tool registration', function () {
    it('validates by default, records an opt-out, and names schema keywords it does not check', function () {
        const { node, warnings } = loadServer({ path: 'x' });
        node.registerMCPTool('a', 'A', { type: 'object', properties: { e: { type: 'string', format: 'email' } } }, 30, '', 'n1');
        node.registerMCPTool('b', 'B', { type: 'object', properties: { e: { anyOf: [] } } }, 30, '', 'n2', { validate: false });
        assert.strictEqual(node.mcpRegisteredTools.a.validate, true);
        assert.strictEqual(node.mcpRegisteredTools.b.validate, false);
        assert.ok(warnings.some(w => w.includes('"a"') && w.includes('format')), warnings.join('\n'));
        assert.ok(!warnings.some(w => w.includes('"b"')), 'no warning for a tool that does not validate');
    });
});

describe('MCP Servers sharing a path', function () {
    // Two server nodes on one router: an unfiltered one, and a filtered one that is restarted —
    // which puts its routes last, behind the unfiltered one.
    function twoServers() {
        const stack = [];
        const RED = {
            nodes: { createNode(node, cfg) { node.id = cfg.id; }, registerType: (n, fn) => { RED.ctor = fn; } },
            httpNode: { get: (p, ...chain) => stack.push({ m: 'GET', p, chain }),
                        post: (p, ...chain) => stack.push({ m: 'POST', p, chain }),
                        delete: (p, ...chain) => stack.push({ m: 'DELETE', p, chain }), _router: { stack: [] } },
            settings: { httpAdminRoot: '/' }
        };
        delete require.cache[require.resolve(SERVER)];
        require(SERVER)(RED);
        const start = cfg => {
            const node = new EventEmitter();
            node.status = () => {}; node.log = () => {}; node.warn = () => {}; node.error = () => {};
            node.credentials = {};
            RED.ctor.call(node, cfg);
            return node;
        };
        // The first route on POST /mcp whose host filter lets the request through.
        const answers = host => {
            for (const r of stack) {
                if (r.m !== 'POST' || r.p !== '/mcp' || r.dead) continue;
                let arg = 'NOT_CALLED';
                r.chain[0]({ headers: { host }, method: 'POST', route: { path: '/mcp' } }, {}, a => { arg = a; });
                if (arg === undefined) return r.chain[0]._mcpOwner;
            }
            return null;
        };
        return { stack, start, answers };
    }

    it('answers each hostname from the right server, also after the filtered one restarts', function () {
        const { stack, start, answers } = twoServers();
        start({ id: 'admin', path: '', serverUrl: 'https://admin.example.com', filterHost: true });
        const general = start({ id: 'general', path: '', serverUrl: 'https://mcp.example.com', filterHost: false });
        assert.strictEqual(answers('admin.example.com'), 'admin');
        assert.strictEqual(answers('mcp.example.com'), 'general');
        // Restart the filtered server: its old routes go, new ones are added after the unfiltered.
        stack.filter(r => r.chain[0]._mcpOwner === 'admin').forEach(r => { r.dead = true; });
        start({ id: 'admin', path: '', serverUrl: 'https://admin.example.com', filterHost: true });
        assert.strictEqual(answers('admin.example.com'), 'admin');
        assert.strictEqual(answers('mcp.example.com'), 'general');
        assert.ok(general);
    });
});

describe('MCP Server instructions', function () {
    const deps = instructions => ({
        serverName: 's', serverVersion: '1', instructions, requiredClaim: 'sub', requiredValue: '',
        tools: {}, callTool: async () => ''
    });

    it('takes a function, read at initialize, so contributions after start count', async function () {
        let text = 'first';
        const d = deps(() => text);
        assert.strictEqual((await handleRpc({ id: 1, method: 'initialize' }, {}, d)).body.result.instructions, 'first ');
        text = 'second';
        assert.strictEqual((await handleRpc({ id: 1, method: 'initialize' }, {}, d)).body.result.instructions, 'second ');
    });

    it('joins its own text with what nodes contribute, each owner replacing or withdrawing its own', async function () {
        const { node, call } = loadServer({ path: 'x', instructions: 'Server text.' });
        node.setInstructions('admin1', 'Admin text.');
        node.setInstructions('admin1', 'Admin text, revised.');
        node.setInstructions('other', 'Other text.');
        node.setInstructions('other', '');
        const out = await call('/mcp/x', { jsonrpc: '2.0', id: 1, method: 'initialize' });
        assert.strictEqual(out.result.instructions, 'Server text.\n\nAdmin text, revised. ');
    });

    it('gives the same text to a client in this Node-RED through getInstructions', function () {
        const { node } = loadServer({ path: 'x', instructions: 'Server text.' });
        node.setInstructions('admin1', 'Admin text.');
        assert.strictEqual(node.getInstructions(), 'Server text.\n\nAdmin text.');
        assert.strictEqual(loadServer({ path: 'y' }).node.getInstructions(), '');
    });

    it('gives its skill to a client in this Node-RED through getSkills, and none when it is off or cannot be served (4.3.0)', function () {
        const skill = '---\nname: my-skill\ndescription: Does it.\n---\n\nDo it.\n';
        const [s, ...more] = loadServer({ path: 'x', skillsEnabled: true, skill }).node.getSkills();
        assert.deepStrictEqual([s.uri, s.text, s.entry.frontmatter.name, more.length], ['skill://my-skill/SKILL.md', skill, 'my-skill', 0]);
        assert.deepStrictEqual(loadServer({ path: 'y', skill }).node.getSkills(), []);
        assert.deepStrictEqual(loadServer({ path: 'z', skillsEnabled: true, skill: 'no' }).node.getSkills(), []);
    });

    it('sends only what nodes contribute when the server has no text of its own', async function () {
        const { node, call } = loadServer({ path: 'x' });
        node.setInstructions('admin1', instructionsFor({ read: true }));
        const out = await call('/mcp/x', { jsonrpc: '2.0', id: 1, method: 'initialize' });
        assert.ok(out.result.instructions.startsWith('These tools administer a Node-RED instance.'));
    });

    it('opens with the instance and its description when given', function () {
        const text = instructionsFor({ read: true }, { name: 'Hemma', description: 'Home automation: Zigbee, music.' });
        assert.ok(text.startsWith('These tools administer the Node-RED instance "Hemma" — Home automation: Zigbee, music. '), text);
        assert.ok(text.includes('names the instance'));
        assert.ok(instructionsFor({ read: true }, { name: '', description: 'x' }).startsWith('These tools administer a Node-RED instance.'));
    });

    it('describes only the admin groups that are on', function () {
        const readOnly = instructionsFor({ read: true });
        assert.ok(readOnly.includes('list_flows'));
        assert.ok(!readOnly.includes('patch_nodes') && !readOnly.includes('get_debug'));
        const all = instructionsFor({ read: true, flows: true, test: true });
        assert.ok(all.includes('patch_nodes') && all.includes('rollback') && all.includes('get_debug'));
    });
});

describe('debug token claims follow the access claim', function () {
    const build = (gateClaim, groups) => createMcpAuth({
        localDebugToken: 'dbg', localDebugGroups: groups, gateClaim, httpGet: async () => ({ status: 404 })
    });

    it('gives sub the first value', async function () {
        const c = await build('sub', ['user-1', 'user-2']).validateToken('dbg');
        assert.strictEqual(c.sub, 'user-1');
        assert.strictEqual((await build('sub', []).validateToken('dbg')).sub, 'debug');
    });

    it('gives a list claim every value, nested for a dotted name, and keeps groups', async function () {
        const roles = await build('realm_access.roles', ['ops']).validateToken('dbg');
        assert.deepStrictEqual(roles.realm_access, { roles: ['ops'] });
        assert.deepStrictEqual(roles.groups, ['ops']);
        assert.deepStrictEqual((await build('groups', ['a']).validateToken('dbg')).groups, ['a']);
    });
});

describe('lib/admin/api localEndpoint', function () {
    it('uses uiPort on loopback over http by default', function () {
        assert.deepStrictEqual(localEndpoint({ uiPort: 1881 }),
            { protocol: 'http', host: '127.0.0.1', port: 1881, urlHost: '127.0.0.1' });
        assert.strictEqual(localEndpoint({}).port, 1880);
    });

    it('treats wildcard binds as loopback, and uses a specific bind address', function () {
        assert.strictEqual(localEndpoint({ uiHost: '::' }).host, '127.0.0.1');
        assert.strictEqual(localEndpoint({ uiHost: '0.0.0.0' }).host, '127.0.0.1');
        assert.strictEqual(localEndpoint({ uiHost: '192.168.1.5' }).host, '192.168.1.5');
        assert.strictEqual(localEndpoint({ uiHost: '::1' }).urlHost, '[::1]');
    });

    it('follows Node-RED onto https', function () {
        assert.strictEqual(localEndpoint({ https: { key: 'k', cert: 'c' } }).protocol, 'https');
    });
});

describe('MCP Server progress (3.6.0)', function () {
    // A response that records what a stream writes, or the one JSON answer.
    function response() {
        const r = new EventEmitter();
        Object.assign(r, { statusCode: 200, headers: {}, chunks: [], json: null, writableEnded: false,
            status(c) { r.statusCode = c; return r; }, set(h) { Object.assign(r.headers, h); return r; },
            flushHeaders() {}, write(c) { r.chunks.push(c); }, end() { r.writableEnded = true; r.emit('done'); },
            send() { r.emit('done'); } });
        r.json = b => { r.body = b; r.emit('done'); };
        return r;
    }
    function setup() {
        const loaded = loadServer({ path: 'x' });
        const { node } = loaded;
        node.registerMCPTool('ask', 'Ask', { type: 'object', properties: {} }, 5, '', 'in1');
        // The flow: two lines, then the answer.
        node.on('mcp_tool_ask', msg => {
            const lines = msg.args.lines || [];
            for (const l of lines) node.progressMCPCall(msg._mcpCallId, l);
            setImmediate(() => node.resolveMCPCall(msg._mcpCallId, 'done'));
        });
        return loaded;
    }
    const post = (route, body, accept, res) => new Promise(resolve => {
        res.once('done', resolve);
        loadedHandlers.handler(route)({ headers: { authorization: 'Bearer dbg', accept }, body }, res);
    });
    let loadedHandlers;
    const events = r => r.chunks.map(c => JSON.parse(/^event: message\ndata: (.*)\n\n$/s.exec(c)[1]));

    it('streams the lines as notifications/progress, then the answer, to a client that asks', async function () {
        const loaded = setup();
        loadedHandlers = { handler: route => loaded.handler(route) };
        const res = response();
        await post('/mcp/x', { jsonrpc: '2.0', id: 7, method: 'tools/call',
            params: { name: 'ask', arguments: { lines: ['Använder a', 'Använder b'] }, _meta: { progressToken: 42 } } },
        'application/json, text/event-stream', res);
        assert.strictEqual(res.headers['Content-Type'], 'text/event-stream');
        const ev = events(res);
        assert.deepStrictEqual(ev.slice(0, 2).map(e => [e.method, e.params.progressToken, e.params.progress, e.params.message]),
            [['notifications/progress', 42, 1, 'Använder a'], ['notifications/progress', 42, 2, 'Använder b']]);
        assert.strictEqual(ev[2].id, 7);
        assert.deepStrictEqual(ev[2].result.content, [{ type: 'text', text: 'done' }]);
        assert.ok(res.writableEnded);
    });

    it('answers with plain JSON when no line comes, the client sends no token, or does not accept a stream', async function () {
        const loaded = setup();
        loadedHandlers = { handler: route => loaded.handler(route) };
        const call = (args, meta, accept) => { const res = response(); return post('/mcp/x', { jsonrpc: '2.0', id: 1, method: 'tools/call',
            params: Object.assign({ name: 'ask', arguments: args }, meta ? { _meta: meta } : {}) }, accept, res).then(() => res); };
        for (const res of [await call({}, { progressToken: 't' }, 'application/json, text/event-stream'),
            await call({ lines: ['x'] }, null, 'application/json, text/event-stream'),
            await call({ lines: ['x'] }, { progressToken: 't' }, 'application/json')]) {
            assert.strictEqual(res.chunks.length, 0);
            assert.deepStrictEqual(res.body.result.content, [{ type: 'text', text: 'done' }]);
        }
    });

    it('drops a line for a call that is done, unknown, or from a flow-side caller', async function () {
        const { node } = setup();
        assert.strictEqual(node.progressMCPCall('nope', 'x'), false);
        const result = await node.callTool('ask', { lines: ['x'] }, null, {});
        assert.deepStrictEqual(result, { ok: true, text: 'done' });
    });
});

describe('MCP Out (4.0.0)', function () {
    const NODE = path.join(__dirname, '..', 'nodes', 'mcp-out.js');
    const pendingCalls = require('../lib/pending-calls');
    function make(config) {
        let ctor = null;
        const RED = { nodes: { createNode(n, c) { n.id = c.id; }, registerType: (t, fn) => { ctor = fn; } } };
        delete require.cache[require.resolve(NODE)];
        require(NODE)(RED);
        const n = new EventEmitter();
        n.errors = [];
        n.status = s => { n._status = s; }; n.error = e => n.errors.push(e);
        ctor.call(n, Object.assign({ id: 'o1' }, config));
        return n;
    }
    it('answers the call on whatever server it came in through, with no server of its own', async function () {
        const a = loadServer({ id: 'sa', path: 'a' }).node;
        const b = loadServer({ id: 'sb', path: 'b' }).node;
        for (const s of [a, b]) {
            s.registerMCPTool('t', 'T', { type: 'object', properties: {} }, 5, '', 'in-' + s.id);
            s.on('mcp_tool_t', msg => setImmediate(() => out.emit('input', { _mcpCallId: msg._mcpCallId, payload: 'from ' + s.id })));
        }
        // A node saved before 4.0.0 still names a server; it is not used.
        const out = make({ mcpServer: 'sa' });
        assert.deepStrictEqual(await b.callTool('t', {}, null, {}), { ok: true, text: 'from sb' });
        assert.deepStrictEqual(await a.callTool('t', {}, null, {}), { ok: true, text: 'from sa' });
        assert.strictEqual(pendingCalls.serverOf('nope'), undefined);
        out.emit('input', { _mcpCallId: 'gone', payload: 'late' });
        assert.deepStrictEqual(out._status, { fill: 'yellow', shape: 'ring', text: 'no call waiting' });
        // Without _mcpCallId the message belongs to another way out (4.0.2): passed over, counted, no error.
        out.emit('input', { payload: 'no id' });
        out.emit('input', { payload: 'no id', _dispatchId: 'd1' });
        assert.deepStrictEqual(out.errors, []);
        assert.deepStrictEqual(out._status, { fill: 'grey', shape: 'ring', text: '2 without _mcpCallId, passed over' });
        out.emit('close');
    });
    it('forgets a call that timed out, and one whose server closed', async function () {
        const s = loadServer({ id: 'sc', path: 'c' }).node;
        let id;
        s.registerMCPTool('slow', 'S', { type: 'object', properties: {} }, 0.05, '', 'in1');
        s.on('mcp_tool_slow', msg => { id = msg._mcpCallId; });
        await s.callTool('slow', {}, null, {});
        assert.ok(id);
        assert.strictEqual(pendingCalls.serverOf(id), undefined);
        s.registerMCPTool('hang', 'H', { type: 'object', properties: {} }, 5, '', 'in2');
        s.on('mcp_tool_hang', msg => { id = msg._mcpCallId; });
        const pending = s.callTool('hang', {}, null, {});
        assert.strictEqual(pendingCalls.serverOf(id), s);
        s.emit('close');
        await pending;
        assert.strictEqual(pendingCalls.serverOf(id), undefined);
    });
    it('as an error: fails the call with the reason, over MCP and for a caller in this Node-RED (4.4.0)', async function () {
        const loaded = loadServer({ id: 'se', path: 'e' });
        const s = loaded.node;
        const statuses = [];
        s.status = x => statuses.push(x.text);
        const out = make({ send: 'error' });
        let msg;
        s.registerMCPTool('t', 'T', { type: 'object', properties: {} }, 5, '', 'in1');
        s.on('mcp_tool_t', ev => setImmediate(() => out.emit('input', Object.assign({ _mcpCallId: ev._mcpCallId }, msg))));
        const said = async m => { msg = m; return (await s.callTool('t', {}, null, {})).message; };

        // As a Catch node sends it: msg.error beside whatever payload the flow had got to.
        msg = { payload: { half: 'done' }, error: { message: 'connect ECONNREFUSED', source: { id: 'n1', type: 'http request' } } };
        assert.deepStrictEqual(await s.callTool('t', {}, null, {}), { ok: false, code: -32000, message: 'connect ECONNREFUSED' });
        assert.strictEqual(out._status.text, 'error sent');
        const rpc = await loaded.call('/mcp/e', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 't', arguments: {} } });
        assert.deepStrictEqual(rpc.result.content, [{ type: 'text', text: 'connect ECONNREFUSED' }]);
        assert.strictEqual(rpc.result.isError, true);
        assert.strictEqual(statuses.pop(), 'tool error', 'not called a timeout');

        // Sent by the flow itself, without a Catch: the payload is the reason.
        assert.strictEqual(await said({ payload: 'No such room' }), 'No such room');
        assert.strictEqual(await said({ payload: { code: 7 } }), '{"code":7}');
        assert.strictEqual(await said({ payload: 'x', error: 'plain text' }), 'plain text');
        assert.strictEqual(await said({}), 'The tool failed without saying why.');

        // The first answer wins, and one without a call belongs to another way out.
        out.emit('input', { _mcpCallId: 'gone', error: { message: 'late' } });
        assert.strictEqual(out._status.text, 'no call waiting');
        out.emit('input', { error: { message: 'another flow' } });
        assert.strictEqual(out._status.text, '1 without _mcpCallId, passed over');
        out.emit('close');
    });
    it('as a status line: sends the payload for the call, counts what went, and drops the rest quietly', function () {
        const seen = [];
        const server = { progressMCPCall: (id, t) => { seen.push([id, t]); return id === 'live'; } };
        pendingCalls.add('live', server);
        pendingCalls.add('asked-nothing', server);
        const n = make({ send: 'status' });
        let done = 0;
        n.emit('input', { _mcpCallId: 'live', payload: ' Använder a ' }, null, () => done++);
        n.emit('input', { _mcpCallId: 'asked-nothing', payload: 'x' }, null, () => done++);
        n.emit('input', { _mcpCallId: 'unknown', payload: 'x' }, null, () => done++);
        n.emit('input', { payload: 'no call' }, null, () => done++);
        n.emit('input', { _mcpCallId: 'live', payload: '' }, null, () => done++);
        assert.deepStrictEqual(seen, [['live', 'Använder a'], ['asked-nothing', 'x']]);
        assert.deepStrictEqual(n._status, { fill: 'blue', shape: 'dot', text: 'sent 1' });
        assert.deepStrictEqual(n.errors, []);
        assert.strictEqual(done, 5);
        pendingCalls.remove('live'); pendingCalls.remove('asked-nothing');
        n.emit('close');
    });
});

describe('MCP Server HTTP (4.0.0)', function () {
    function response() {
        const r = new EventEmitter();
        Object.assign(r, { statusCode: 200, headers: {}, writableFinished: false, writableEnded: false,
            status(c) { r.statusCode = c; return r; }, set(h) { Object.assign(r.headers, h); return r; },
            json(b) { r.body = b; r.writableFinished = true; r.emit('done'); }, send() { r.writableFinished = true; r.emit('done'); },
            write() {}, end() { r.writableEnded = r.writableFinished = true; r.emit('done'); } });
        return r;
    }
    const post = (loaded, headers, body, res) => {
        const done = new Promise(resolve => res.once('done', resolve));
        loaded.handler('/mcp/x')({ headers: Object.assign({ authorization: 'Bearer dbg' }, headers), body }, res);
        return done;
    };

    it('refuses an origin it does not know with 403, and lets the server\'s own, listed ones and none through, and no client by name (4.0.1)', async function () {
        const loaded = loadServer({ path: 'x', allowedOrigins: 'http://localhost:6274/' });
        const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
        const bad = response();
        await post(loaded, { origin: 'https://evil.example' }, ping, bad);
        assert.strictEqual(bad.statusCode, 403);
        assert.ok(loaded.warnings.some(w => w.includes('https://evil.example')));
        const claude = response();
        await post(loaded, { origin: 'https://claude.ai' }, ping, claude);
        assert.strictEqual(claude.statusCode, 403);
        for (const origin of ['https://mcp.example.com', 'http://localhost:6274', undefined]) {
            const ok = response();
            await post(loaded, origin ? { origin } : {}, ping, ok);
            assert.strictEqual(ok.statusCode, 200, String(origin));
        }
    });

    it('lets a call go when its client goes away, and writes nothing to it', async function () {
        const loaded = loadServer({ path: 'x' });
        const { node } = loaded;
        node.registerMCPTool('slow', 'Slow', { type: 'object', properties: {} }, 30, '', 'in1');
        let started;
        const seen = new Promise(resolve => { started = resolve; });
        node.on('mcp_tool_slow', msg => started(msg._mcpCallId));
        const res = response();
        let wrote = false;
        res.json = () => { wrote = true; };
        loaded.handler('/mcp/x')({ headers: { authorization: 'Bearer dbg' },
            body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slow', arguments: {} } } }, res);
        const callId = await seen;
        assert.ok(node.mcpPendingCalls[callId]);
        res.emit('close');
        await new Promise(r => setImmediate(r));
        assert.strictEqual(node.mcpPendingCalls[callId], undefined);
        node.resolveMCPCall(callId, 'late');
        await new Promise(r => setImmediate(r));
        assert.strictEqual(wrote, false);
    });
});

describe('MCP Server a tool\'s own scope', function () {
    const register = (serverScope, toolScope) => {
        const { node, warnings } = loadServer({ path: 'tools', requiredScope: serverScope });
        node.registerMCPTool('t', 'd', { type: 'object', properties: {} }, 5, '', 'o', { requiredScope: toolScope });
        return { entry: node.mcpRegisteredTools.t, said: warnings.filter(w => w.includes('does not tell clients to ask for')) };
    };

    it('keeps it, quietly when the server names it', function () {
        const { entry, said } = register('mcp:a,mcp:b', 'mcp:b');
        assert.strictEqual(entry.requiredScope, 'mcp:b');
        assert.deepStrictEqual(said, []);
    });

    it('warns when the server does not name it, and not for a tool without one', function () {
        assert.strictEqual(register('mcp:a', 'mcp:b').said.length, 1);
        assert.deepStrictEqual(register('mcp:a', undefined), { entry: register('mcp:a', '').entry, said: [] });
    });
});
