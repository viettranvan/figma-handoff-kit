import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/figma-export.js', import.meta.url));
function run(...args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
}

test('srs help documents the dry run', () => {
  assert.match(run('help', 'srs').stdout, /srs sync[\s\S]*--dry-run/);
});

test('srs reads existing state and waits for complete uploads', {
  skip: process.platform === 'win32' || spawnSync('python3', ['--version']).status !== 0
}, t => {
  const root = mkdtempSync(join(tmpdir(), 'srs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['incoming', 'srs']) mkdirSync(join(root, dir));
  writeFileSync(join(root, 'srs/manifest.json'), JSON.stringify({
    project: 'fixture', sections: [{}], sourceFiles: ['SIT_SRS_UC_MEM_01_v1.md']
  }));
  assert.equal(JSON.parse(run('srs', 'status', '--root', root).stdout).sections, 1);
  const upload = name => {
    const path = join(root, 'incoming', 'run1_2_Shared Documents~SRS~Phase_2~' + name);
    writeFileSync(path, 'test');
    utimesSync(path, 1, 1);
  };
  upload('07_Members~SIT_SRS_UC_MEM_01_v1.md');
  const check = () => run('srs', 'sync', '--root', root, '--dry-run');
  const waiting = check();
  assert.equal(waiting.status, 0, waiting.stderr);
  assert.equal(JSON.parse(waiting.stdout).waiting, '1/2');
  upload('07_Members~..~SIT_SRS_UC_MEM_02_v1.md');
  assert.notEqual(check().status, 0);
  assert.equal(existsSync(join(root, 'sync')), false);
});
