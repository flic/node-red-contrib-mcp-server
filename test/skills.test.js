'use strict';

const assert = require('node:assert');
const crypto = require('node:crypto');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { handleRpc } = require('../lib/mcp-rpc');
const { parseSkill } = require('../lib/skills');

const M = 'io.modelcontextprotocol/';
const EXT = M + 'skills';
const md = (front, text = '# Steps\n\n1. Do it.\n') => '---\n' + front + '\n---\n\n' + text;
const GOOD = md('name: my-skill\ndescription: Does it. Use when asked.');
const URI = 'skill://my-skill/SKILL.md';
const sha = text => 'sha256:' + crypto.createHash('sha256').update(text).digest('hex');

const modern = (method, params) => ({
    body: { id: 1, method, params: Object.assign({ _meta: { [M + 'protocolVersion']: '2026-07-28', [M + 'clientCapabilities']: {} } }, params) },
    headers: Object.assign({ 'mcp-protocol-version': '2026-07-28', 'mcp-method': method }, method === 'resources/read' ? { 'mcp-name': params.uri } : {})
});
function rpc(method, params, over, headers) {
    const deps = Object.assign({
        serverName: 's', serverVersion: '1', instructions: '', requiredClaim: 'groups', requiredValue: '', tools: {},
        callTool: async () => 'ok', skill: parseSkill(GOOD)
    }, over);
    const m = modern(method, params);
    return handleRpc(m.body, { sub: 'u', groups: ['guest'] }, deps, { headers: Object.assign(m.headers, headers) });
}

describe('lib/skills', function () {
    it('serves the text as written, with its digest, size and every frontmatter field', function () {
        const source = md('name: my-skill\ndescription: "Säg \\"ja\\": R&D"\nversion: 1.2\ndate: 2026-12-27\nmetadata:\n  tags: [a, b]', 'Åäö');
        const { uri, text, entry } = parseSkill(source.replace(/\n/g, '\r\n'));
        assert.strictEqual(text, source + '\n');
        assert.deepStrictEqual(entry.frontmatter, { name: 'my-skill', description: 'Säg "ja": R&D', version: 1.2, date: '2026-12-27', metadata: { tags: ['a', 'b'] } });
        assert.strictEqual(uri, URI);
        assert.deepStrictEqual(entry.resources, [{ uri: URI, digest: sha(text), size: Buffer.byteLength(text) }]);
    });

    it('leaves a --- further down in the text alone', function () {
        assert.ok(parseSkill(md('name: a\ndescription: b', 'one\n\n---\n\ntwo\n')).text.endsWith('one\n\n---\n\ntwo\n'));
    });

    it('says what is wrong with one that cannot be served', function () {
        const bad = (source, re) => assert.throws(() => parseSkill(source), re, source);
        bad(undefined, /start with frontmatter/);
        bad('# No frontmatter', /start with frontmatter/);
        bad(md('name: [a'), /not valid YAML/);
        bad(md('just text'), /must have name/);
        for (const name of ['', 'Upper', 'a--b', '-a', 'a-', 'å', 'a/b', '123', 'x'.repeat(65)]) bad(md('name: ' + name + '\ndescription: b'), /name must be/);
        bad(md('name: anthropic-skills\ndescription: b'), /reserved/);
        bad(md('name: a'), /description is needed/);
        bad(md('name: a\ndescription: ' + 'x'.repeat(1025)), /longer than/);
        bad(md('name: a\ndescription: b', ' '), /no text/);
        bad(md('name: a\ndescription: b', 'å'.repeat(600000)), /1 MB/);
    });
});

describe('lib/mcp-rpc skills (4.2.0)', function () {
    it('declares the extension and resources only with a skill the caller may have', async function () {
        const caps = async over => (await rpc('server/discover', {}, over)).body.result.capabilities;
        assert.deepStrictEqual(await caps(), { tools: {}, resources: {}, extensions: { [EXT]: {} } });
        assert.deepStrictEqual(await caps({ skill: null }), { tools: {} });
        assert.deepStrictEqual(await caps({ requiredValue: 'staff' }), { tools: {} });
    });

    it('lists the skill, gives its entry, and a file whose bytes match it', async function () {
        const r = (await rpc('skills/list', {})).body.result;
        assert.deepStrictEqual([r.skills.length, r.resultType, r.ttlMs, r.cacheScope], [1, 'complete', 0, 'private']);
        const { skill } = (await rpc('skills/get', { uri: URI })).body.result;
        assert.deepStrictEqual(skill, r.skills[0]);
        const [file] = (await rpc('resources/read', { uri: URI })).body.result.contents;
        assert.deepStrictEqual([file.uri, sha(file.text)], [URI, skill.resources[0].digest]);
        assert.deepStrictEqual((await rpc('resources/list', {})).body.result.resources, []);
        assert.deepStrictEqual((await rpc('resources/templates/list', {})).body.result.resourceTemplates, []);
    });

    it('refuses an unknown uri, and an Mcp-Name that does not match', async function () {
        for (const method of ['skills/get', 'resources/read']) {
            assert.strictEqual((await rpc(method, { uri: 'skill://none/SKILL.md' })).body.error.code, -32602, method);
        }
        const out = await rpc('resources/read', { uri: URI }, {}, { 'mcp-name': 'skill://other/SKILL.md' });
        assert.deepStrictEqual([out.status, out.body.error.code], [400, -32020]);
    });

    it('does not know the methods without a skill, behind a closed gate, or in an older version', async function () {
        assert.strictEqual((await rpc('skills/list', {}, { skill: null })).status, 404);
        assert.strictEqual((await rpc('resources/read', { uri: URI }, { requiredValue: 'staff' })).status, 404);
        const old = await handleRpc({ id: 1, method: 'skills/list' }, { sub: 'u' }, { tools: {}, skill: parseSkill(GOOD), callTool: async () => '' });
        assert.strictEqual(old.body.error.code, -32601);
    });
});

describe('MCP Server Skills tab', function () {
    async function skillsOf(config) {
        const SERVER = path.join(__dirname, '..', 'nodes', 'mcp-server.js');
        let ctor, route;
        delete require.cache[require.resolve(SERVER)];
        require(SERVER)({
            nodes: { createNode(n, c) { n.id = c.id; }, registerType: (_n, f) => { ctor = f; } },
            httpNode: { get() {}, delete() {}, post: (_p, ...chain) => { route = chain.at(-1); }, _router: { stack: [] } },
            settings: { httpAdminRoot: '/' }
        });
        const node = new EventEmitter(), errors = [];
        node.status = node.log = node.warn = () => {};
        node.error = m => errors.push(m);
        node.credentials = { localDebugToken: 'dbg' };
        ctor.call(node, Object.assign({ id: 's1', path: 't', serverUrl: 'https://mcp.example.com' }, config));
        const m = modern('skills/list', {});
        const body = await new Promise(resolve => {
            const res = { set() { return res; }, status() { return res; }, json: resolve, send: resolve };
            route({ headers: Object.assign({ authorization: 'Bearer dbg' }, m.headers), body: m.body }, res);
        });
        return { names: body.result && body.result.skills.map(s => s.frontmatter.name), errors };
    }

    it('serves the skill only when switched on', async function () {
        assert.deepStrictEqual(await skillsOf({ skillsEnabled: true, skill: GOOD }), { names: ['my-skill'], errors: [] });
        assert.deepStrictEqual(await skillsOf({ skillsEnabled: false, skill: GOOD }), { names: undefined, errors: [] });
        assert.deepStrictEqual(await skillsOf({}), { names: undefined, errors: [] });
    });

    it('says why a broken one is not served', async function () {
        const { names, errors } = await skillsOf({ skillsEnabled: true, skill: 'no frontmatter' });
        assert.strictEqual(names, undefined);
        assert.match(errors[0], /not served: it must start with frontmatter/);
    });
});
