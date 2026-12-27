'use strict';
// Skills over MCP (4.2.0): the Skills extension io.modelcontextprotocol/skills (SEP-2640), in
// 2026-07-28 only, where a server can declare an extension. A server offers one skill, written as a
// whole SKILL.md in its settings. The client checks the file it reads against the digest and the
// frontmatter of the entry, so both are made here, once, from the very text that is served.

const crypto = require('crypto');
const yaml   = require('js-yaml');
const { read } = require('../resources/skill-text');

const EXTENSION = 'io.modelcontextprotocol/skills';

// A SKILL.md's text → { uri, text, entry }: the entry skills/list and skills/get give, and the file
// resources/read gives. Throws with what is wrong when it cannot be served.
function parseSkill(source) {
    const { text, frontmatter } = read(source, yaml);
    const uri = 'skill://' + frontmatter.name + '/SKILL.md';
    const bytes = Buffer.from(text, 'utf8');
    return {
        uri, text,
        entry: { uri, frontmatter, resources: [{
            uri, digest: 'sha256:' + crypto.createHash('sha256').update(bytes).digest('hex'), size: bytes.length
        }] }
    };
}

module.exports = { EXTENSION, parseSkill };
