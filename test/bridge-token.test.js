import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('installation token keeps existing pairing across bridge shutdown and restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fhk-token-'));
  process.env.FIGMA_EXPORT_REGISTRY = join(dir, 'projects.json');
  delete process.env.FIGMA_BRIDGE_TOKEN;
  const { persistentBridgeToken, writeBridgeSession, removeBridgeSession } = await import('../bin/projects.js');
  try {
    writeBridgeSession({ port: 3055, projectId: 'sap', token: 'existing-pairing' });
    assert.equal(persistentBridgeToken(3055), 'existing-pairing');
    removeBridgeSession(3055);
    assert.equal(persistentBridgeToken(3055), 'existing-pairing');
    assert.equal(persistentBridgeToken(3056), 'existing-pairing');
    if (process.platform !== 'win32') assert.equal(statSync(join(dir, 'bridge-token')).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
