// What a SKILL.md must hold to be served. One source for the server and the editor, so that a text the
// editor accepts is one the server serves:
//   - editor: <script src="resources/@frtnbach/node-red-contrib-mcp-server/skill-text.js"> → window.ftbMcpSkillText
//   - runtime/tests: require('../resources/skill-text')
// The YAML parser (js-yaml) is handed in: the editor gets it from the MCP Server node's admin route.

(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) { module.exports = factory(); }
    else { root.ftbMcpSkillText = factory(); }
}(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const MAX_DESCRIPTION = 1024;     // the Agent Skills specification
    const MAX_BYTES = 1000 * 1000;    // SKILL.md in Claude

    // The text as it is served, and its frontmatter. Throws with what is wrong.
    function read(source, yaml) {
        const text = String(source || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim() + '\n';
        const parts = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*\n([\s\S]*)$/.exec(text);
        if (!parts) throw new Error('it must start with frontmatter: a line ---, name and description, and a line --- again');

        let frontmatter;
        // JSON_SCHEMA: no dates or other types that JSON, which the entry is sent as, cannot hold.
        try { frontmatter = yaml.load(parts[1], { schema: yaml.JSON_SCHEMA }); }
        catch (e) { throw new Error('the frontmatter is not valid YAML: ' + (e.reason || e.message), { cause: e }); }
        if (!frontmatter || typeof frontmatter !== 'object' || Array.isArray(frontmatter)) {
            throw new Error('the frontmatter must have name and description');
        }

        const name = frontmatter.name, description = frontmatter.description;
        if (typeof name !== 'string' || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) || name.length > 64) {
            throw new Error('name must be text of 1-64 lowercase letters, digits and single hyphens between them');
        }
        if (name === 'anthropic-skills') throw new Error('the name anthropic-skills is reserved');
        if (typeof description !== 'string' || !description.trim()) {
            throw new Error('description is needed, as text: it is what the model chooses the skill by');
        }
        if (description.length > MAX_DESCRIPTION) throw new Error('description is longer than ' + MAX_DESCRIPTION + ' characters');
        if (!parts[2].trim()) throw new Error('there is no text after the frontmatter');
        if (new TextEncoder().encode(text).length > MAX_BYTES) throw new Error('it is larger than 1 MB');
        return { text, frontmatter };
    }

    // What is wrong with it, or ''.
    function problem(source, yaml) {
        try { read(source, yaml); return ''; } catch (e) { return e.message; }
    }

    return { read, problem };
}));
