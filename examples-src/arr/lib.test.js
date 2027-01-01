'use strict';
// node --test examples-src/arr/lib.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('./lib.js');

const NOW = new Date('2027-01-01T12:00:00Z');
const d = { base: 'http://x', key: 'k', now: NOW };
const u = (t, a) => L.request(t, a || {}, d).url;

test('requests', () => {
    assert.equal(u('radarr_list_movies'), 'http://x/api/v3/movie');
    assert.equal(L.request('radarr_list_movies', {}, d).headers['X-Api-Key'], 'k');
    assert.equal(u('sonarr_get_series', { series_id: 7 }), 'http://x/api/v3/series/7');
    const cal = new URL(u('sonarr_get_calendar')).searchParams;
    assert.deepEqual([cal.get('start'), cal.get('end')], ['2027-01-01', '2027-01-08']);
    assert.equal(new URL(u('radarr_get_calendar')).searchParams.get('end'), '2027-04-01');
    assert.throws(() => L.request('radarr_recent', {}, { ...d, key: '' }), /RADARR_API_KEY not set/);
});

const MOVIES = [
    { id: 2, title: 'The Good, the Bad and the Ugly', originalTitle: 'Il buono, il brutto, il cattivo', alternateTitles: [{ title: 'Den gode, den onde, den fule' }], year: 1966, hasFile: true, monitored: true },
    { id: 1, title: 'Amélie', year: 2001, hasFile: false, monitored: true },
];
const list = (a) => L.format('radarr_list_movies', a, MOVIES, NOW);

test('movie list: filters, accents, Swedish titles, cap', () => {
    assert.deepEqual(list({}).movies.map((m) => m.id), [1, 2]);
    assert.deepEqual(list({ title: 'amelie' }).movies.map((m) => m.id), [1]);
    assert.deepEqual(list({ title: 'DEN GODE' }).movies.map((m) => m.id), [2]);
    assert.deepEqual(list({ has_file: false }).movies.map((m) => m.id), [1]);
    const one = list({ limit: 1 });
    assert.deepEqual([one.total, one.shown], [2, 1]);
    assert.deepEqual(list({ title: 'zzz' }), { total: 0, shown: 0, movies: [] });
});

test('series read their counts from statistics', () => {
    const body = [
        { id: 1, title: 'A', statistics: { seasonCount: 2, episodeCount: 10, episodeFileCount: 8 } },
        { id: 2, title: 'B', statistics: { seasonCount: 1, episodeCount: 5, episodeFileCount: 5 } },
    ];
    const r = L.format('sonarr_get_series', { incomplete: true }, body, NOW);
    assert.equal(r.total, 1);
    assert.deepEqual([r.series[0].episodes, r.series[0].episodes_downloaded, r.series[0].seasons], [10, 8, 2]);
});

test('sonarr_recent groups a season and counts an upgraded episode once', () => {
    const rec = (date, n) => ({ date, seriesId: 1, episodeId: n, series: { title: 'S' }, episode: { seasonNumber: 1, episodeNumber: n, title: 'E' + n }, quality: { quality: { name: 'WEBDL-2160p' } } });
    const r = L.format('sonarr_recent', {}, { records: [rec('2026-12-31T08:02:00Z', 2), rec('2026-12-31T08:01:00Z', 1), rec('2026-12-30T08:00:00Z', 2)] }, NOW);
    assert.equal(r.total, 1);
    assert.deepEqual(r.downloads[0].episodes, [1, 2]);
    assert.equal(r.downloads[0].date, '2026-12-31T08:02:00Z');
    assert.equal(r.downloads[0].latest_title, 'E2');
});

test('radarr_recent: upgraded film once, deleted film by its source title', () => {
    const r = L.format('radarr_recent', {}, { records: [
        { date: '2026-12-30T12:00:00Z', movieId: 2, movie: { title: 'M', year: 1966, movieFileId: 7 } },
        { date: '2026-12-29T12:00:00Z', movieId: 2, movie: { title: 'M', year: 1966, movieFileId: 7 } },
        { date: '2026-12-28T12:00:00Z', movieId: 9, sourceTitle: 'Gone.2020.1080p' },
        { date: '2026-12-27T12:00:00Z', movieId: 3, movie: { title: 'Deleted', movieFileId: 0 } },
    ] }, NOW);
    assert.deepEqual(r.downloads.map((x) => [x.title, x.has_file]), [['M', true], ['Gone.2020.1080p', false], ['Deleted', false]]);
});

test('queue: why it is stuck, and an empty queue', () => {
    const q = (rec) => L.format('radarr_get_queue', {}, { totalRecords: 1, records: [{ movie: { title: 'M' }, size: 100, sizeleft: 25, ...rec }] }, NOW).queue[0];
    assert.equal(q({ errorMessage: 'stalled' }).problem, 'stalled');
    assert.equal(q({ statusMessages: [{ messages: ['No files found', 'Sample'] }] }).problem, 'No files found; Sample');
    assert.deepEqual([q({}).problem, q({}).percent], [null, 75]);
    assert.deepEqual(L.format('sonarr_get_queue', {}, { totalRecords: 0, records: [] }, NOW), { total: 0, shown: 0, queue: [] });
});

test('calendar keeps the three release dates apart', () => {
    const [m] = L.format('radarr_get_calendar', {}, [{ id: 1, title: 'D', inCinemas: 'a', digitalRelease: 'b' }], NOW).movies;
    assert.deepEqual([m.in_cinemas, m.digital, m.physical], ['a', 'b', null]);
});

test('missing: total is the service\'s own count', () => {
    const r = L.format('sonarr_get_missing', { limit: 1 }, { totalRecords: 25, records: [{ seasonNumber: 1 }, { seasonNumber: 2 }] }, NOW);
    assert.deepEqual([r.total, r.shown], [25, 1]);
});

test('a page that is not data is an error, never an empty list', () => {
    for (const t of ['radarr_list_movies', 'radarr_recent', 'radarr_get_movie']) assert.throws(() => L.format(t, {}, '<html>', NOW), /Radarr returned something other than JSON data/);
    assert.throws(() => L.format('sonarr_get_missing', {}, {}, NOW), /Sonarr returned/);
    assert.equal(L.httpError('Radarr', 401, { message: 'Unauthorized' }), 'Radarr answered HTTP 401: Unauthorized');
});

test('titles match without their punctuation', () => {
    const lib = ['Avengers: Infinity War', 'Ant-Man', 'Stargate SG-1', 'Will & Grace', 'M*A*S*H'].map((title, id) => ({ id, title }));
    const hit = (title) => L.format('radarr_list_movies', { title }, lib, NOW).movies.map((m) => m.title);
    assert.deepEqual(hit('avengers infinity war'), ['Avengers: Infinity War']);
    assert.deepEqual(hit('Ant Man'), ['Ant-Man']);
    assert.deepEqual(hit('stargate sg1'), ['Stargate SG-1']);
    assert.deepEqual(hit('will and grace'), ['Will & Grace']);
    assert.deepEqual(hit('MASH'), ['M*A*S*H']);
    assert.deepEqual(hit('?!'), [], 'nothing but punctuation must not match everything');
});

test('a calendar\'s last day counts', () => {
    for (const t of ['sonarr_get_calendar', 'radarr_get_calendar']) {
        const q = new URL(u(t, { start_date: '2027-01-31', end_date: '2027-01-31' })).searchParams;
        assert.deepEqual([q.get('start'), q.get('end')], ['2027-01-31', '2027-02-01']);
    }
});

test('a series with nothing monitored is not complete', () => {
    const body = [{ id: 1, title: 'Farscape', statistics: { episodeCount: 0, episodeFileCount: 0, totalEpisodeCount: 90 } }];
    assert.equal(L.format('sonarr_get_series', { incomplete: false }, body, NOW).total, 0);
    assert.equal(L.format('sonarr_get_series', {}, body, NOW).series[0].episodes_in_all, 90);
});

test('episodes: a summary per season, the whole list for one season', () => {
    const ep = (seasonNumber, episodeNumber, hasFile, airDateUtc) => ({ seasonNumber, episodeNumber, hasFile, airDateUtc, monitored: false });
    const body = [ep(1, 1, true, '2020-01-01T00:00:00Z'), ep(1, 2, false, '2020-01-08T00:00:00Z'), ep(2, 1, false, '2027-06-01T00:00:00Z'), ep(2, 2, false, undefined)];
    assert.deepEqual(L.format('sonarr_get_episodes', { series_id: 1 }, body, NOW), { total: 2, shown: 2, seasons: [
        { season: 1, episodes: 2, downloaded: 1, missing: [2], not_aired: 0 },
        { season: 2, episodes: 2, downloaded: 0, missing: [], not_aired: 2 },
    ] });
    assert.equal(L.format('sonarr_get_episodes', { series_id: 1, season_number: 1 }, body.slice(0, 2), NOW).episodes.length, 2);
});

test('the queue asks for downloads that match no title too', () => {
    assert.equal(new URL(u('radarr_get_queue')).searchParams.get('includeUnknownMovieItems'), 'true');
    assert.equal(new URL(u('sonarr_get_queue')).searchParams.get('includeUnknownSeriesItems'), 'true');
});

const fs = require('node:fs');
const path = require('node:path');
const { build } = require('./build.js');
for (const s of ['sonarr', 'radarr']) test(`${s} flow`, () => {
    const nodes = build(s);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(__dirname, `../../examples/${s}-mcp.json`), 'utf8')), nodes);
    const ins = nodes.filter((n) => n.type === 'ftb-mcp-in');
    assert.equal(ins.length, s === 'sonarr' ? 6 : 5);
    assert.ok(ins.every((n) => n.access === 'read' && n.world === 'closed'));
    for (const f of nodes.filter((n) => n.type === 'function')) new Function('msg', 'node', 'env', f.func);
    const c = nodes.find((n) => n.type === 'catch');
    assert.deepEqual([...c.scope].sort(), nodes.filter((n) => ['function', 'http request'].includes(n.type)).map((n) => n.id).sort());
    assert.ok(!/furtenbach|192\.168\./.test(JSON.stringify(nodes)));
});

test('the function nodes: a request, an answer, and an error for the Catch node', () => {
    const fn = (name) => new Function('msg', 'node', 'env', build('radarr').find((n) => n.type === 'function' && n.name === name && n.id.includes('recent')).func);
    const errors = [];
    const node = { error: (m) => errors.push(m) };
    const env = { get: (k) => ({ RADARR_URL: 'http://x', RADARR_API_KEY: 'k' })[k] };
    const msg = fn('Build request')({ payload: { limit: 1 }, _mcpCallId: 'c' }, node, env);
    assert.match(msg.url, /^http:\/\/x\/api\/v3\/history\?/);
    const out = fn('Format response')({ ...msg, statusCode: 200, payload: { records: [{ date: 'd', movieId: 1, movie: { title: 'M' } }, { date: 'd', movieId: 2, movie: { title: 'N' } }] } }, node, env);
    assert.deepEqual([JSON.parse(out.payload).total, JSON.parse(out.payload).shown, out._mcpCallId], [2, 1, 'c']);
    assert.ok(!out.headers, 'the key must not travel on with the answer');
    assert.equal(fn('Format response')({ statusCode: 401, payload: { message: 'Unauthorized' } }, node, env), null);
    assert.equal(fn('Build request')({ payload: {} }, node, { get: () => '' }), null);
    // senderr: an unreachable service comes here too, with the error's code as the status.
    assert.equal(fn('Format response')({ statusCode: 'ECONNREFUSED', payload: 'RequestError: connect ECONNREFUSED' }, node, env), null);
    assert.deepEqual(errors.slice(0, 2), ['Radarr answered HTTP 401: Unauthorized', 'RADARR_URL not set']);
});
