'use strict';
// Keyword search over tool definitions, for server-side tool search (lib/mcp-rpc.js): with it on,
// tools/list offers the tools marked "always listed" plus search_tools and call_tool.
//
// BM25 over three fields — the name (weighted 3: tool names are the densest description there
// is), the description, and the parameters' names and descriptions. Names are split on _ - and
// camelCase, so "containers" finds list_containers and "logs" container_logs. Exact names asked
// for come first, whatever the query says. No dependencies and no model call.
//
// The same file is in node-red-contrib-agents (lib/tool-search.js) for an agent's own tool
// search; keep the two alike.

const K1 = 1.2;
const B = 0.75;
const WEIGHTS = { name: 3, description: 1, params: 1 };

// "listContainers_v2-logs" → ["list", "container", "v2", "log"]
function tokenize(text) {
    return String(text || '')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .split(/[^a-z0-9åäöæøü]+/)
        .filter(t => t.length > 1)
        .map(stem);
}

// Just enough stemming for tool vocabularies: plurals and a few verb endings.
function stem(t) {
    if (t.length > 4 && t.endsWith('ies')) return t.slice(0, -3) + 'y';
    if (t.length > 4 && /(ches|shes|sses|xes)$/.test(t)) return t.slice(0, -2);
    if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss') && !t.endsWith('us')) return t.slice(0, -1);
    return t;
}

function paramText(schema) {
    const parts = [];
    const props = schema && typeof schema === 'object' && schema.properties;
    if (props && typeof props === 'object') {
        for (const [k, v] of Object.entries(props)) {
            parts.push(k);
            if (v && typeof v.description === 'string') parts.push(v.description);
        }
    }
    return parts.join(' ');
}

function counts(tokens) {
    const m = new Map();
    for (const t of tokens) m.set(t, (m.get(t) || 0) + 1);
    return m;
}

// tools: [{ name, description, inputSchema }]. search(query, { names, limit }) → names, best first.
function createToolIndex(tools) {
    const docs = (tools || []).filter(t => t && t.name).map(t => {
        const fields = {
            name: tokenize(t.name),
            description: tokenize(t.description),
            params: tokenize(paramText(t.inputSchema))
        };
        const tf = new Map();
        let length = 0;
        for (const [field, toks] of Object.entries(fields)) {
            const w = WEIGHTS[field];
            length += toks.length * w;
            for (const [term, n] of counts(toks)) tf.set(term, (tf.get(term) || 0) + n * w);
        }
        return { name: t.name, tf, length };
    });
    const avgLength = docs.reduce((s, d) => s + d.length, 0) / (docs.length || 1) || 1;
    const df = new Map();
    for (const d of docs) for (const term of d.tf.keys()) df.set(term, (df.get(term) || 0) + 1);
    const idf = term => {
        const n = df.get(term) || 0;
        return Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
    };

    function search(query, opts) {
        const o = opts || {};
        const limit = Math.max(1, Math.min(Number(o.limit) || 5, 20));
        const names = Array.isArray(o.names) ? o.names : [];
        // Every exact name asked for is answered, even past the limit; the query fills up to it.
        const cap = Math.max(limit, names.length);
        const byName = new Map(docs.map(d => [d.name.toLowerCase(), d.name]));
        const out = [];
        for (const n of names) {
            const hit = byName.get(String(n).toLowerCase());
            if (hit && !out.includes(hit)) out.push(hit);
        }
        const terms = [...new Set(tokenize(query))];
        if (terms.length) {
            const scored = [];
            for (const d of docs) {
                let score = 0;
                for (const term of terms) {
                    const f = d.tf.get(term);
                    if (!f) continue;
                    score += idf(term) * (f * (K1 + 1)) / (f + K1 * (1 - B + B * d.length / avgLength));
                }
                if (score > 0) scored.push({ name: d.name, score });
            }
            scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
            for (const s of scored) {
                if (out.length >= cap) break;
                if (!out.includes(s.name)) out.push(s.name);
            }
        }
        return out;
    }

    return { search, size: docs.length };
}

module.exports = { tokenize, stem, createToolIndex };
