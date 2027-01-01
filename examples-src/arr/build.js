#!/usr/bin/env node
'use strict';
// Builds ../../examples/{sonarr,radarr}-mcp.json from lib.js. The code tested in lib.test.js is embedded
// in the function nodes as-is: edit lib.js and rebuild, never the JSON.
//   node examples-src/arr/build.js
const fs = require('fs');
const path = require('path');

const lib = fs.readFileSync(path.join(__dirname, 'lib.js'), 'utf8');
const bundle = 'const L = (function () { const module = { exports: {} };\n' + lib + '\nreturn module.exports; })();\n';

const int = (description, minimum, maximum) => ({ type: 'integer', ...(minimum === undefined ? {} : { minimum }), ...(maximum ? { maximum } : {}), description });
const day = (description) => ({ type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description });
const TITLE = { type: 'string', description: 'Only titles containing this. Give the English or original title: only some translated titles are known, so a translated one can miss films that are there. Case, accents and punctuation do not matter.' };
const TIMES = 'Times are UTC.';
const ORDERS = 'Read only: new titles are requested elsewhere (Seerr), not here.';

const SERVICES = {
    sonarr: {
        label: 'Sonarr', prefix: 'snr',
        instructions: 'The TV library in Sonarr: what there is (sonarr_get_series, sonarr_get_episodes), what was downloaded lately (sonarr_recent), '
            + `what is downloading or stuck (sonarr_get_queue), what airs soon (sonarr_get_calendar) and what is missing (sonarr_get_missing). ${TIMES} ${ORDERS}`,
        tools: [
            ['series', 'Get series', 'sonarr_get_series', 'TV series in the library, by title: year, status, monitored, and episode counts. episodes counts only aired episodes that are monitored or downloaded, episodes_in_all every one, unaired and specials too. Filter on title or on incomplete series. For what one series really lacks, take its id to sonarr_get_episodes.',
                { series_id: int('Only this series, by its Sonarr id'), title: TITLE, incomplete: { type: 'boolean', description: 'true: only series with monitored, aired episodes missing; false: only those with none missing' } }],
            ['episodes', 'Get episodes', 'sonarr_get_episodes', 'The episodes of one series. Without season_number: a line per season with how many are downloaded, the numbers of the aired episodes that are missing (monitored or not), and how many have not aired; season 0 is specials. With season_number: every episode of that season.',
                { series_id: int('From sonarr_get_series'), season_number: int('Only this season', 0) }, ['series_id']],
            ['recent', 'Recent downloads', 'sonarr_recent', 'What was downloaded most recently, newest first, one line per season of a series with the episode numbers that came. Use it for "what is new" and "the latest episode". total counts the seasons among the last 200 imports.',
                { limit: int('Max lines (default 10)', 1, 50) }],
            ['queue', 'Download queue', 'sonarr_get_queue', 'Episodes downloading now: percent, time left, and why one is stuck (problem). total 0 means nothing is downloading.', {}],
            ['calendar', 'Calendar', 'sonarr_get_calendar', 'Monitored episodes airing in a period, by default the next 7 days.',
                { start_date: day('YYYY-MM-DD (default today)'), end_date: day('YYYY-MM-DD, that day included (default 7 days from the start)') }],
            ['missing', 'Missing episodes', 'sonarr_get_missing', 'Episodes that have aired but are not downloaded, latest first. Counts only monitored episodes; total is the full count.',
                { limit: int('Max episodes (default 50)', 1, 200) }],
        ],
    },
    radarr: {
        label: 'Radarr', prefix: 'rdr',
        instructions: 'The film library in Radarr: what there is (radarr_list_movies, radarr_get_movie), what was downloaded lately (radarr_recent), '
            + `what is downloading or stuck (radarr_get_queue) and what is being released (radarr_get_calendar). ${TIMES} ${ORDERS}`,
        tools: [
            ['list', 'List movies', 'radarr_list_movies', 'Films in the library, by title. has_file says whether the film is downloaded; without it the film is only on the list. Filter on title or has_file.',
                { title: TITLE, has_file: { type: 'boolean', description: 'true: only downloaded films; false: only those not downloaded' }, limit: int('Max films (default 200)', 1, 500) }],
            ['get-movie', 'Get movie details', 'radarr_get_movie', 'One film in the library: quality, size, path, when it was added and a short overview.',
                { radarr_id: int('From radarr_list_movies or radarr_recent') }, ['radarr_id']],
            ['recent', 'Recent downloads', 'radarr_recent', 'Films downloaded most recently, newest first. Use it for "what is new" and "the latest film". total counts the films among the last 200 imports.',
                { limit: int('Max films (default 10)', 1, 50) }],
            ['queue', 'Download queue', 'radarr_get_queue', 'Films downloading now: percent, time left, and why one is stuck (problem). total 0 means nothing is downloading.', {}],
            ['calendar', 'Calendar', 'radarr_get_calendar', 'Monitored films with a release in a period, by default the next 90 days: cinema, digital and physical dates apart. One of them falls in the period, the others may not.',
                { start_date: day('YYYY-MM-DD (default today)'), end_date: day('YYYY-MM-DD, that day included (default 90 days from the start)') }],
        ],
    },
};

const code = (body) => `${bundle}try {\n${body}\n} catch (e) { node.error(e.message, msg); return null; }`;

function build(service) {
    const { label, prefix, instructions, tools } = SERVICES[service];
    const Z = `tab-${service}-mcp`;
    const SERVER = `${prefix}-server`;
    const ENV = service.toUpperCase();
    const nodes = [
        { id: Z, type: 'tab', label: `${label} MCP`, disabled: false, info: 'GENERATED by examples-src/arr/build.js (in the GitHub repo, not the npm package): edit lib.js and rebuild, not this flow.\n\n'
            + `Read only. Needs the environment variables ${ENV}_URL and ${ENV}_API_KEY.` },
        {
            id: SERVER, type: 'ftb-mcp-server', name: label, path: service, serverUrl: '', filterHost: false, serverName: '', instructions,
            issuerUrl: '', extraScopes: '', audience: '', tokenCacheTTL: 300, localDebugGroups: '', requiredClaim: 'groups', requiredValue: '', requiredScope: '',
        },
    ];
    const fn = { type: 'function', z: Z, outputs: 1, timeout: 0, noerr: 0, initialize: '', finalize: '', libs: [] };
    let y = 80;
    for (const [id, name, toolName, description, properties, required] of tools) {
        const n = (kind) => `${prefix}-${kind}-${id}`;
        nodes.push(
            {
                id: n('in'), type: 'ftb-mcp-in', z: Z, name, mcpServer: SERVER, toolName, description,
                inputSchema: JSON.stringify({ type: 'object', properties, ...(required ? { required } : {}), additionalProperties: false }),
                topic: '', timeout: 30, requiredValue: '', validateArgs: true, access: 'read', world: 'closed', alwaysListed: false, exposeClaims: false,
                x: 120, y, wires: [[n('fn') + '-req']],
            },
            {
                ...fn, id: n('fn') + '-req', name: 'Build request', x: 320, y, wires: [[n('http')]],
                func: code(`msg.arrArgs = msg.payload || {};
Object.assign(msg, L.request('${toolName}', msg.arrArgs, { base: env.get('${ENV}_URL'), key: env.get('${ENV}_API_KEY'), now: new Date() }));
msg.requestTimeout = 15000;
return msg;`),
            },
            {
                id: n('http'), type: 'http request', z: Z, name: `GET ${label}`, method: 'GET', ret: 'obj', paytoqs: 'ignore', url: '', tls: '',
                persist: false, proxy: '', insecureHTTPParser: false, authType: '', senderr: true, headers: [], x: 520, y, wires: [[n('fn') + '-resp']],
            },
            {
                ...fn, id: n('fn') + '-resp', name: 'Format response', x: 720, y, wires: [[n('out')]],
                func: code(`delete msg.headers;
if (msg.statusCode !== 200) throw new Error(L.httpError('${label}', msg.statusCode, msg.payload));
msg.payload = JSON.stringify(L.format('${toolName}', msg.arrArgs, msg.payload, new Date()));
return msg;`),
            },
            { id: n('out'), type: 'ftb-mcp-out', z: Z, name: '', x: 920, y, wires: [] },
        );
        y += 80;
    }
    nodes.push(
        {
            id: `${prefix}-catch`, type: 'catch', z: Z, name: 'Tool errors', scope: nodes.filter((n) => n.type === 'function' || n.type === 'http request').map((n) => n.id),
            uncaught: false, x: 720, y, wires: [[`${prefix}-out-error`]],
        },
        { id: `${prefix}-out-error`, type: 'ftb-mcp-out', z: Z, name: '', send: 'error', emptyMessage: 'No results found.', x: 920, y, wires: [] },
    );
    return nodes;
}

module.exports = { build };

if (require.main === module) {
    for (const s of Object.keys(SERVICES)) {
        const out = path.join(__dirname, '..', '..', 'examples', `${s}-mcp.json`);
        const nodes = build(s);
        fs.writeFileSync(out, JSON.stringify(nodes, null, 2) + '\n');
        console.log(`wrote ${path.relative(process.cwd(), out)}: ${nodes.length} nodes`);
    }
}
