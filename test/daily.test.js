import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncBatch } from '../bin/daily.js';

const projects = ['a', 'b'].map(root => ({ root, figmaUserId: '42' }));
const ready = async () => ({ status: 'signed_in' });

test('daily authenticates before each export and retries login failures once', async () => {
  const events = [];
  await syncBatch(projects, async (p, options) => {
    assert.equal(options.daily, true);
    events.push(p.root);
    if (events.length === 2) throw new Error('Figma account is logged out');
    await new Promise(resolve => setImmediate(resolve));
    events.push('done');
  }, async id => { events.push(id); return ready(); });
  assert.deepEqual(events, ['42','a','42','a','done','42','b','done']);
});

test('daily stops on auth failure but reports independent export failures after the batch', async () => {
  await assert.rejects(syncBatch(projects, assert.fail, async () => ({ status: 'wrong_account' })), /wrong_account/);
  const seen = [];
  await assert.rejects(syncBatch(projects, async p => {
    seen.push(p.root);
    if (p.root === 'a') throw new Error('export error');
  }, ready), /a: export error/);
  assert.deepEqual(seen, ['a','b']);
});

test('daily dry run selects only explicitly enabled projects and rejects incompatible options', t => {
  const root = mkdtempSync(join(tmpdir(), 'daily-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const registry = join(root, 'projects.json');
  const run = (...args) => spawnSync(process.execPath, [
    fileURLToPath(new URL('../bin/figma-export.js', import.meta.url)), 'sync', '--daily', ...args
  ], { encoding: 'utf8', env: { ...process.env, FIGMA_EXPORT_REGISTRY: registry } });
  const p = { root, projectId: 'test', outputDir: 'exports', figmaUserId: '42', figmaUrl: 'https://www.figma.com/design/test' };
  writeFileSync(registry, JSON.stringify({ version: 1, projects: [p] }));
  assert.match(run().stdout, /No daily/);
  writeFileSync(registry, JSON.stringify({ version: 1, projects: [
    { ...p, figmaDailySync: true }, { root: 'ignored', figmaDailySync: false }
  ] }));
  const preview = run('--dry-run');
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(preview.stdout.trim(), root + ' (account 42)');
  assert.notEqual(run('--select').status, 0);
});
