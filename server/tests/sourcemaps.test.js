'use strict';

process.env.STORAGE = 'memory';

const { SourceMapGenerator } = require('source-map');
const { setStore } = require('../src/storage');
const { createMemoryStore } = require('../src/storage/memoryStore');
const { saveSourceMap, resolveFrames, normalizeMapKey } = require('../src/services/sourcemap.service');
const { parseStack, computeFingerprint } = require('../src/services/fingerprint');

const store = createMemoryStore();
setStore(store);
const project = store._addProject({ userId: 'u', publicKey: 'pk' });

/** A tiny "minified bundle" map: line 1 col 100 of index-abc.js ← src/cart.ts line 42 col 7 (function computeTotal). */
function buildMap() {
  const g = new SourceMapGenerator({ file: 'index-abc.js' });
  g.addMapping({ generated: { line: 1, column: 99 }, original: { line: 42, column: 6 }, source: 'src/cart.ts', name: 'computeTotal' });
  g.addMapping({ generated: { line: 1, column: 300 }, original: { line: 3, column: 0 }, source: 'node_modules/lodash/get.js', name: 'get' });
  const lines = Array.from({ length: 50 }, (_, i) => `// line ${i + 1}`);
  lines[41] = '  return order.items.reduce((s, i) => s + i.price, 0).total;';
  g.setSourceContent('src/cart.ts', lines.join('\n'));
  return g.toJSON();
}

describe('source maps', () => {
  it('normalizes the stored key from URLs and .map names', () => {
    expect(normalizeMapKey('https://cdn.x.com/assets/index-abc.js.map?v=1')).toBe('assets/index-abc.js');
    expect(normalizeMapKey('/assets/index-abc.js')).toBe('assets/index-abc.js');
  });

  it('rejects files that are not v3 source maps', async () => {
    await expect(saveSourceMap({ projectId: project._id, release: '1.0.0', file: 'a.js', map: '{"hello":1}' })).rejects.toMatchObject({ status: 400 });
    await expect(saveSourceMap({ projectId: project._id, release: '1.0.0', file: 'a.js', map: 'not json' })).rejects.toMatchObject({ status: 400 });
  });

  it('resolves a minified frame to the original file, line, function and code context', async () => {
    await saveSourceMap({ projectId: project._id, release: '2.0.0', file: 'assets/index-abc.js.map', map: buildMap() });

    const frames = parseStack(
      'TypeError: x\n' +
      '    at a (https://shop.example.com/assets/index-abc.js:1:100)\n' +
      '    at b (https://shop.example.com/assets/index-abc.js:1:301)'
    );
    await resolveFrames(project._id, '2.0.0', frames);

    expect(frames[0].original).toMatchObject({ source: 'src/cart.ts', line: 42, column: 7, name: 'computeTotal' });
    expect(frames[0].original.lines).toContain('  return order.items.reduce((s, i) => s + i.price, 0).total;');
    expect(frames[0].original.firstLine).toBe(39);
    // A bundled library is not the app's own code
    expect(frames[1].inApp).toBe(false);

    // Grouping now uses the ORIGINAL function, so it survives re-minification
    expect(computeFingerprint({ type: 'TypeError', message: 'x', frames }).culprit).toBe('computeTotal (src/cart.ts)');
  });

  it('leaves frames untouched when no map exists for the release', async () => {
    const frames = parseStack('E\n    at a (https://x.com/assets/index-abc.js:1:100)');
    await resolveFrames(project._id, '9.9.9', frames);
    expect(frames[0].original).toBeUndefined();
  });
});
