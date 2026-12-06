import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

test('frame snapshot ignores whole-frame translation and retains child moves', () => {
  const code = readFileSync(new URL('../figma-exporter-plugin/code.js', import.meta.url), 'utf8');
  const normalize = runInNewContext(code.slice(code.indexOf('function normalizeFramePosition('), code.indexOf('function checkScreen(')) + '\nnormalizeFramePosition');
  const snapshot = (x, y, childOffset) => ({ document: {
    absoluteBoundingBox: { x, y },
    relativeTransform: [[1, 0, x], [0, 1, y]],
    children: [{ absoluteBoundingBox: { x: x + childOffset, y: y + 5 } }]
  } });
  const before = snapshot(20, 30, 5);
  const moved = snapshot(-50, 80, 5);
  const edited = snapshot(-50, 80, 6);
  for (const entry of [before, moved, edited]) assert.equal(normalize(entry), true);
  assert.deepEqual(before, moved);
  assert.notDeepEqual(before, edited);
});
