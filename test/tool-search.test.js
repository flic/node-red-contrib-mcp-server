'use strict';

const assert = require('node:assert');
const { tokenize, createToolIndex } = require('../lib/tool-search');

// A slice of Arcane's tools, as they are named and described.
const ARCANE = [
    { name: 'list_containers', description: 'List containers in an environment, with status and image.',
        inputSchema: { properties: { id: { description: 'Environment' }, status: { description: 'running, exited, unhealthy' } } } },
    { name: 'get_container', description: 'Details of one container: state, health checks, restart count.',
        inputSchema: { properties: { id: {}, containerId: {} } } },
    { name: 'container_logs', description: 'The last lines of a container\'s log.', inputSchema: { properties: { tail: {} } } },
    { name: 'list_images', description: 'List images and their sizes.' },
    { name: 'get_image_vulnerabilities', description: 'Vulnerabilities found in an image.' },
    { name: 'list_events', description: 'Docker events: die, oom, restart.' },
    { name: 'listProjects', description: 'Compose projects.' }
];

describe('lib/tool-search', function () {
    it('splits names on _ - and camelCase, and stems plurals', function () {
        assert.deepStrictEqual(tokenize('listContainers_v2-logs'), ['list', 'container', 'v2', 'log']);
        assert.deepStrictEqual(tokenize('vulnerabilities images'), ['vulnerability', 'image']);
    });

    it('ranks a name match above a description match', function () {
        const idx = createToolIndex(ARCANE);
        const hits = idx.search('container logs', { limit: 3 });
        assert.strictEqual(hits[0], 'container_logs');
        assert.ok(hits.includes('list_containers') || hits.includes('get_container'));
        assert.strictEqual(idx.search('projects')[0], 'listProjects');
    });

    it('finds tools through their parameters and descriptions', function () {
        const idx = createToolIndex(ARCANE);
        assert.strictEqual(idx.search('unhealthy', { limit: 1 })[0], 'list_containers');
        assert.strictEqual(idx.search('oom restart', { limit: 1 })[0], 'list_events');
    });

    it('puts exact names first, answers all of them past the limit, and ignores unknown ones', function () {
        const idx = createToolIndex(ARCANE);
        assert.deepStrictEqual(idx.search('', { names: ['LIST_IMAGES', 'nope', 'list_events'], limit: 1 }),
            ['list_images', 'list_events']);
        const mixed = idx.search('logs', { names: ['list_images'], limit: 2 });
        assert.deepStrictEqual(mixed, ['list_images', 'container_logs']);
        assert.deepStrictEqual(idx.search('kubernetes'), []);
    });
});
