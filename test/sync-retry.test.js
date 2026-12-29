import test from 'node:test';
import assert from 'node:assert/strict';
import { enablePluginSync } from '../bin/open-figma.js';
import { retrySync, pollJob } from '../bin/sync-retry.js';

const instant = { wait: async () => {}, log: () => {} };

test('reacquires a stale plugin context without restarting an export', async () => {
  const contexts = [];
  await enablePluginSync(async (_, { contextId }) => {
    contexts.push(contextId);
    if (contextId === 1) throw new Error('Cannot find context with specified id');
    return { result: { value: { checked: true } } };
  }, { contextId: 1 }, async () => ({ contextId: 2 }));
  assert.deepEqual(contexts, [1, 2]);
});

test('transient sync failures use three bounded delays', async () => {
  const delays = [];
  let calls = 0;
  await assert.rejects(retrySync(async () => {
    calls++;
    throw new Error('Cannot find context with specified id');
  }, { ...instant, wait: async ms => delays.push(ms) }), /Cannot find context/);
  assert.equal(calls, 4);
  assert.deepEqual(delays, [5000, 15000, 30000]);
});

test('permission errors and ambiguous start responses never restart', async () => {
  for (const [canRestart, message] of [[true, 'Permission denied'], [false, 'fetch failed']]) {
    let calls = 0;
    await assert.rejects(retrySync(async attempt => {
      calls++;
      attempt.canRestart = canRestart;
      throw new Error(message);
    }, instant));
    assert.equal(calls, 1);
  }
});

test('poll retries the same job and rejects session replacement', async () => {
  let calls = 0;
  const done = { job: { id: 'a', state: 'done' } };
  assert.equal(await pollJob(async () => {
    if (++calls === 1) throw new Error('fetch failed');
    if (calls === 2) return { connected: false, job: { id: 'a', state: 'queued' } };
    return done;
  }, 'a', Infinity, instant.wait), done);
  await assert.rejects(pollJob(async () => done, 'b', Infinity), /session changed/);
});

test('manual CLI resumes polling after a dropped socket without another start', async t => {
  const { createServer } = await import('node:http');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { realpathSync, mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'retry-sync-')));
  const registry = join(root, 'projects.json');
  writeFileSync(registry, JSON.stringify({ version: 1, projects: [
    { root, projectId: 'test', outputDir: 'out', figmaUserId: '42' }
  ] }));
  let starts = 0, polls = 0;
  const server = createServer((req, res) => {
    if (req.url === '/health') return res.end(JSON.stringify({ project_id: 'test' }));
    if (req.url === '/sync/start') {
      starts++;
      return res.end(JSON.stringify({ id: 'abc' }));
    }
    if (++polls === 1) return res.destroy();
    res.end(JSON.stringify({ job: { id: 'abc', state: 'done' } }));
  });
  t.after(() => { server.close(); rmSync(root, { recursive: true, force: true }); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { stdout } = await promisify(execFile)(process.execPath, [
    fileURLToPath(new URL('../bin/figma-export.js', import.meta.url)), 'sync', '--no-auto'
  ], { cwd: root, timeout: 20000, env: { ...process.env, FIGMA_EXPORT_REGISTRY: registry,
    FIGMA_EXPORT_PORT: String(server.address().port) } });
  assert.match(stdout, /Export complete/);
  assert.equal(starts, 1);
  assert.equal(polls, 2);
});
