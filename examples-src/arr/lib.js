'use strict';
// Sonarr and Radarr tools, pure logic, read only. Bundled verbatim into each function node by
// build.js and tested in lib.test.js. Every tool is one GET: request() says which, format() turns the
// answer into what the model reads. Failures are thrown; the flow's Catch node sends them on.

const DAY = 86400e3;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

const serviceOf = (tool) => (tool.startsWith('sonarr_') ? 'Sonarr' : 'Radarr');
const HISTORY = { page: 1, pageSize: 200, eventType: 3, sortKey: 'date', sortDirection: 'descending' };   // 3 = imported

const query = (path, params) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) q.set(k, String(v));
    return path + '?' + q;
};
// Both services take `end` as the very start of that day, so a last day asked for needs the day after.
// Without one: the default number of days from the start asked for, not from today.
const calendar = (a, now, days, extra) => {
    const start = a.start_date || isoDay(now.getTime());
    return query('calendar', { start, end: isoDay(a.end_date ? Date.parse(a.end_date) + DAY : Date.parse(start) + days * DAY), unmonitored: false, ...extra });
};

const PATHS = {
    radarr_list_movies: () => 'movie',
    radarr_get_movie: (a) => `movie/${encodeURIComponent(a.radarr_id)}`,
    radarr_recent: () => query('history', { ...HISTORY, includeMovie: true }),
    radarr_get_queue: () => query('queue', { pageSize: 100, includeMovie: true, includeUnknownMovieItems: true }),
    radarr_get_calendar: (a, now) => calendar(a, now, 90),
    sonarr_get_series: (a) => (a.series_id == null ? 'series' : `series/${encodeURIComponent(a.series_id)}`),
    sonarr_get_episodes: (a) => query('episode', { seriesId: a.series_id, seasonNumber: a.season_number }),
    sonarr_recent: () => query('history', { ...HISTORY, includeSeries: true, includeEpisode: true }),
    sonarr_get_queue: () => query('queue', { pageSize: 100, includeSeries: true, includeEpisode: true, includeUnknownSeriesItems: true }),
    sonarr_get_calendar: (a, now) => calendar(a, now, 7, { includeSeries: true }),
    sonarr_get_missing: () => query('wanted/missing', {
        page: 1, pageSize: 200, includeSeries: true, monitored: true, sortKey: 'airDateUtc', sortDirection: 'descending',
    }),
};

function request(tool, args, { base, key, now }) {
    const env = serviceOf(tool).toUpperCase();
    if (!base) throw new Error(`${env}_URL not set`);
    if (!key) throw new Error(`${env}_API_KEY not set`);
    return { url: `${base.replace(/\/+$/, '')}/api/v3/${PATHS[tool](args || {}, now)}`, headers: { 'X-Api-Key': key } };
}

// ── shaping ─────────────────────────────────────────────────────────────────

const or = (v) => (v === undefined || v === '' ? null : v);
const plain = (s) => String(s || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const byTitle = (a, b) => plain(a.title).localeCompare(plain(b.title));
// The library's own title, the original one and the translated ones: "Den gode, den onde" finds the film too.
// Letters and digits only: "Avengers Infinity War", "Ant Man" and "SG1" are how people ask.
const letters = (s) => plain(s).replace(/&/g, 'and').replace(/[^\p{L}\p{N}]/gu, '');
const titleMatches = (item, wanted) => !wanted || (letters(wanted) !== '' && [item.title, item.originalTitle, ...(item.alternateTitles || []).map((t) => t.title)]
    .some((t) => letters(t).includes(letters(wanted))));
const qualityOf = (r) => or(r.quality && r.quality.quality && r.quality.quality.name);

const capped = (name, items, limit, total = items.length) => {
    const shown = limit ? items.slice(0, limit) : items;
    return { total, shown: shown.length, [name]: shown };
};

const queueFields = (r) => ({
    quality: qualityOf(r),
    status: or(r.status),
    state: or(r.trackedDownloadState),
    timeleft: or(r.timeleft),
    percent: r.size ? Math.round((1 - (r.sizeleft || 0) / r.size) * 100) : 0,
    problem: r.errorMessage || (r.statusMessages || []).flatMap((m) => m.messages || []).join('; ') || null,
});

// Sonarr's episodeCount leaves out episodes that are neither monitored nor downloaded, so equal counts do
// not prove a series complete; the per-season summary of sonarr_get_episodes does.
function seriesOf(s) {
    const c = s.statistics || {};
    return {
        id: s.id, title: s.title, year: or(s.year), status: or(s.status), monitored: s.monitored === true,
        seasons: or(c.seasonCount), episodes: or(c.episodeCount), episodes_downloaded: or(c.episodeFileCount), episodes_in_all: or(c.totalEpisodeCount),
    };
}

const episodeOf = (e) => ({
    series: or(e.series && e.series.title), season: or(e.seasonNumber), episode: or(e.episodeNumber),
    title: or(e.title), air_date_utc: or(e.airDateUtc),
});

// ── answers, by tool ────────────────────────────────────────────────────────

const isList = (b) => Array.isArray(b);
const isPage = (b) => !!b && Array.isArray(b.records);
const isOne = (b) => !!b && typeof b === 'object' && b.id !== undefined;

const FORMATS = {
    radarr_list_movies: [isList, (a, body) => capped('movies', body
        .filter((m) => titleMatches(m, a.title) && (a.has_file == null || (m.hasFile === true) === a.has_file))
        .sort(byTitle)
        .map((m) => ({ id: m.id, title: m.title, year: or(m.year), has_file: m.hasFile === true, monitored: m.monitored === true })), a.limit || 200)],

    radarr_get_movie: [isOne, (a, m) => ({
        id: m.id, title: m.title, year: or(m.year), tmdbId: or(m.tmdbId), has_file: m.hasFile === true,
        monitored: m.monitored === true, status: or(m.status), overview: (m.overview || '').slice(0, 300) || null,
        path: or(m.path), size_gb: Math.round((m.sizeOnDisk || 0) / 1e8) / 10,
        quality: m.movieFile ? qualityOf(m.movieFile) : null, added: or(m.movieFile && m.movieFile.dateAdded),
    })],

    radarr_recent: [isPage, (a, body) => {
        const seen = new Set();
        const downloads = [];
        for (const r of body.records) {                          // newest first, so the first one of a film stands
            if (seen.has(r.movieId)) continue;
            seen.add(r.movieId);
            const m = r.movie || {};                             // the history's film has no hasFile, only the file's id
            downloads.push({ date: r.date, movie_id: or(r.movieId), title: m.title || or(r.sourceTitle), year: or(m.year), quality: qualityOf(r), has_file: m.movieFileId > 0 });
        }
        return capped('downloads', downloads, a.limit || 10);
    }],

    radarr_get_queue: [isPage, (a, body) => capped('queue', body.records
        .map((r) => ({ title: (r.movie && r.movie.title) || or(r.title), ...queueFields(r) })), 0, body.totalRecords)],

    radarr_get_calendar: [isList, (a, body) => capped('movies', body.map((m) => ({
        id: m.id, title: m.title, in_cinemas: or(m.inCinemas), digital: or(m.digitalRelease), physical: or(m.physicalRelease), has_file: m.hasFile === true,
    })))],

    sonarr_get_series: [(b, a) => (a.series_id == null ? isList(b) : isOne(b)), (a, body) => capped('series', [].concat(body)
        .filter((s) => titleMatches(s, a.title))
        .map(seriesOf)
        .filter((s) => a.incomplete == null || (s.episodes > 0 && (s.episodes_downloaded < s.episodes) === a.incomplete))
        .sort(byTitle))],

    // All episodes of a long series are more than a model's tool result holds: a summary, unless one season is asked for.
    sonarr_get_episodes: [isList, (a, body, now) => {
        if (a.season_number != null) {
            return capped('episodes', body.map((e) => ({
                season: e.seasonNumber, episode: e.episodeNumber, title: or(e.title), air_date: or(e.airDate), has_file: e.hasFile === true, monitored: e.monitored === true,
            })));
        }
        const seasons = new Map();
        for (const e of body) {
            if (!seasons.has(e.seasonNumber)) seasons.set(e.seasonNumber, { season: e.seasonNumber, episodes: 0, downloaded: 0, missing: [], not_aired: 0 });
            const s = seasons.get(e.seasonNumber);
            s.episodes++;
            if (e.hasFile) s.downloaded++;
            else if (e.airDateUtc && Date.parse(e.airDateUtc) <= now.getTime()) s.missing.push(e.episodeNumber);
            else s.not_aired++;
        }
        for (const s of seasons.values()) s.missing.sort((x, y) => x - y);
        return capped('seasons', [...seasons.values()].sort((x, y) => x.season - y.season));
    }],

    // One line per season of a series: a season downloaded at once would otherwise fill the list.
    sonarr_recent: [isPage, (a, body) => {
        const groups = new Map();
        for (const r of body.records) {
            const e = r.episode || {};
            const id = `${r.seriesId}/${or(e.seasonNumber)}`;
            let g = groups.get(id);
            if (!g) {
                g = { date: r.date, series_id: or(r.seriesId), series: (r.series && r.series.title) || or(r.sourceTitle), season: or(e.seasonNumber), episodes: [], latest_title: or(e.title), quality: qualityOf(r) };
                groups.set(id, g);
            }
            if (e.episodeNumber !== undefined && !g.episodes.includes(e.episodeNumber)) g.episodes.push(e.episodeNumber);
        }
        for (const g of groups.values()) g.episodes.sort((x, y) => x - y);
        return capped('downloads', [...groups.values()], a.limit || 10);
    }],

    sonarr_get_queue: [isPage, (a, body) => capped('queue', body.records.map((r) => ({
        series: (r.series && r.series.title) || or(r.title), season: or(r.episode && r.episode.seasonNumber),
        episode: or(r.episode && r.episode.episodeNumber), title: or(r.episode && r.episode.title), ...queueFields(r),
    })), 0, body.totalRecords)],

    sonarr_get_calendar: [isList, (a, body) => capped('episodes', body.map((e) => ({ ...episodeOf(e), has_file: e.hasFile === true })))],

    sonarr_get_missing: [isPage, (a, body) => capped('episodes', body.records.map(episodeOf), a.limit || 50, body.totalRecords)],
};

// A login page or a wrong address answers 200 too: anything but the expected shape is an error, since
// an empty list would read as "nothing there".
function format(tool, args, body, now) {
    const [fits, shape] = FORMATS[tool];
    if (!fits(body, args || {})) throw new Error(`${serviceOf(tool)} returned something other than JSON data`);
    return shape(args || {}, body, now);
}

function httpError(service, statusCode, body) {
    const why = body && typeof body === 'object' && body.message;
    return `${service} answered HTTP ${statusCode}${why ? ': ' + why : ''}`;
}

module.exports = { request, format, httpError, serviceOf, TOOLS: Object.keys(PATHS) };
