import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  addReader,
  lintReadersFile,
  parseScopes,
  readConfiguredProjectNames,
  revokeReader,
  setReaderScope,
  verifyPublicKey
} from '../bin/readers.js';
import {
  buildMcpClientSnippets,
  displayHomePath,
  mergeClaudeJsonConfig,
  testSshMcpConnection,
  upsertCodexTomlBlock,
  upsertSshConfigBlock,
  validateConnectTarget
} from '../bin/connect.js';

const cli = fileURLToPath(new URL('../bin/figma-export.js', import.meta.url));

function generateTestPubKey(dir, name = 'id') {
  const keyPath = join(dir, name);
  execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', keyPath, '-C', 'user-comment'], {
    stdio: ['ignore', 'pipe', 'pipe']
  });
  return readFileSync(`${keyPath}.pub`, 'utf8').trim();
}

test('readers add, set-scope, revoke, lint and strict injection checks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fhk-readers-'));
  try {
    const authFile = join(dir, 'figma-reader');
    const pub1 = generateTestPubKey(dir, 'k1');
    const pub2 = generateTestPubKey(dir, 'k2');

    // Rejects newline injection, option injection, invalid scope, and bad reader names
    assert.throws(() => verifyPublicKey(`${pub1}\nssh-ed25519 AAAA`), /single line/);
    assert.throws(() => verifyPublicKey(`command="sh" ${pub1}`), /Unsupported or unsafe/);
    assert.throws(() => verifyPublicKey(`restrict,permitopen="127.0.0.1:6379" ${pub1}`), /Unsupported or unsafe/);
    assert.throws(() => parseScopes('web;rm -rf /'), /Invalid scope/);
    assert.throws(() => parseScopes('all,web'), /cannot be combined/);
    assert.throws(() => addReader({ name: '../bad', scope: 'all', key: pub1, file: authFile }), /Reader name/);

    // Add reader with single project scope; user-supplied comment is replaced with controlled tag
    const res1 = addReader({ name: 'alice', scope: 'web', key: `${pub1} weird-comment"with-quotes`, file: authFile });
    assert.equal(res1.scope, 'web');
    assert.match(res1.line, /^restrict,command="\/usr\/local\/bin\/figma-handoff mcp --config \/etc\/figma-handoff\/mcp\.json --project web --cache-dir \/var\/cache\/figma-handoff-mcp\/figma-reader" ssh-ed25519 [A-Za-z0-9+/=]+ fhk:alice:web$/);
    assert.ok(!res1.line.includes('weird-comment'));

    // Duplicate reader or duplicate key rejected
    assert.throws(() => addReader({ name: 'alice', scope: 'all', key: pub2, file: authFile }), /already exists/);
    assert.throws(() => addReader({ name: 'bob', scope: 'all', key: pub1, file: authFile }), /already assigned/);

    // Add second reader with all scope and source CIDR restriction
    const res2 = addReader({ name: 'bob', scope: 'all', key: pub2, file: authFile, from: '203.0.113.0/24' });
    assert.match(res2.line, /^restrict,from="203\.0\.113\.0\/24",command="\/usr\/local\/bin\/figma-handoff mcp --config \/etc\/figma-handoff\/mcp\.json --cache-dir \/var\/cache\/figma-handoff-mcp\/figma-reader" ssh-ed25519 /);

    // Update scope preserves from restriction
    const updated = setReaderScope({ name: 'bob', scope: 'mobile,web', file: authFile });
    assert.equal(updated.scope, 'mobile,web');
    assert.match(updated.line, /from="203\.0\.113\.0\/24"/);
    assert.match(updated.line, /--project mobile --project web/);

    // Lint passes on clean file
    const cleanLint = lintReadersFile(authFile);
    assert.equal(cleanLint.ok, true);
    assert.equal(cleanLint.entries.length, 2);

    // Revoke alice
    revokeReader({ name: 'alice', file: authFile });
    const afterRevoke = lintReadersFile(authFile);
    assert.equal(afterRevoke.ok, true);
    assert.deepEqual(afterRevoke.entries.map(e => e.name), ['bob']);

    // Lint rejects tampered line missing restrict or altered command
    writeFileSync(authFile, readFileSync(authFile, 'utf8') + `\n${pub1} rogue\n`);
    const badLineLint = lintReadersFile(authFile);
    assert.equal(badLineLint.ok, false);
    assert.match(badLineLint.errors[0], /invalid format/);

    // CLI lint exits non-zero on bad file
    const lintCli = spawnSync(process.execPath, [cli, 'readers', 'lint', '--file', authFile], { encoding: 'utf8' });
    assert.equal(lintCli.status, 1);

    // readConfiguredProjectNames extracts valid project names for interactive scope picker
    const mcpCfg = join(dir, 'mcp.json');
    writeFileSync(mcpCfg, JSON.stringify({ projects: [{ name: 'web', dir: '/a' }, { name: 'mobile', dir: '/b' }, { name: '../bad', dir: '/c' }] }));
    assert.deepEqual(readConfiguredProjectNames(mcpCfg), ['web', 'mobile']);

    // Fix file and verify unsafe permissions are flagged
    writeFileSync(authFile, res2.line + '\n');
    chmodSync(authFile, 0o666);
    const modeLint = lintReadersFile(authFile);
    assert.equal(modeLint.ok, false);
    assert.match(modeLint.errors[0], /Unsafe file mode/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('connect validates hosts, updates ssh/claude/codex configs idempotently, and classifies SSH probes', () => {
  // Host and option injection rejection
  assert.throws(() => validateConnectTarget({ host: '-oProxyCommand=id' }), /Invalid --host/);
  assert.throws(() => validateConnectTarget({ host: 'bad host' }), /Invalid --host/);
  assert.throws(() => validateConnectTarget({ host: 'figma.example.com', user: 'bad;user' }), /Invalid --user/);
  assert.throws(() => validateConnectTarget({ host: 'figma.example.com', port: 99999 }), /Invalid --port/);

  // SSH config upsert preserves unrelated hosts and updates idempotently
  const initialSsh = 'Host personal\n  HostName git.example.com\n';
  const once = upsertSshConfigBlock(initialSsh, {
    alias: 'figma-handoff-vps',
    host: 'figma.example.com',
    user: 'figma-reader',
    port: 22,
    keyPath: '/Users/alice/.ssh/figma_handoff_ed25519'
  });
  assert.match(once, /Host personal/);
  assert.match(once, /Host figma-handoff-vps/);
  assert.match(once, /IdentitiesOnly yes/);
  const twice = upsertSshConfigBlock(once, {
    alias: 'figma-handoff-vps',
    host: 'figma2.example.com',
    user: 'figma-reader',
    port: 2222,
    keyPath: '/Users/alice/.ssh/figma_handoff_ed25519'
  });
  assert.equal((twice.match(/Host figma-handoff-vps/g) || []).length, 1);
  assert.match(twice, /HostName figma2\.example\.com/);
  assert.match(twice, /Port 2222/);

  // Windows IdentityFile uses forward slashes and displayHomePath uses %USERPROFILE%
  const winBlock = upsertSshConfigBlock('', {
    alias: 'figma-handoff-vps',
    host: 'figma.example.com',
    user: 'figma-reader',
    port: 2222,
    keyPath: 'C:\\Users\\Alice Smith\\.ssh\\figma_handoff_ed25519',
    platform: 'win32'
  });
  assert.match(winBlock, /IdentityFile "C:\/Users\/Alice Smith\/\.ssh\/figma_handoff_ed25519"/);
  assert.equal(displayHomePath('C:\\Users\\Alice\\.ssh\\id', 'C:\\Users\\Alice', 'win32'), '%USERPROFILE%\\.ssh\\id');
  assert.equal(displayHomePath('/Users/alice/.ssh/id', '/Users/alice', 'darwin'), '~/.ssh/id');

  // Claude JSON merge preserves existing servers
  const snippets = buildMcpClientSnippets({
    alias: 'figma-handoff-vps',
    host: 'figma.example.com',
    user: 'figma-reader',
    port: 22,
    keyPath: '/Users/alice/.ssh/figma_handoff_ed25519',
    useAlias: true
  });
  const claudeOut = JSON.parse(mergeClaudeJsonConfig(JSON.stringify({
    mcpServers: { other: { command: 'npx', args: ['other'] } },
    theme: 'dark'
  }), snippets.jsonEntry));
  assert.equal(claudeOut.theme, 'dark');
  assert.deepEqual(claudeOut.mcpServers.other, { command: 'npx', args: ['other'] });
  assert.deepEqual(claudeOut.mcpServers['figma-handoff'], { command: 'ssh', args: ['-T', '-o', 'BatchMode=yes', 'figma-handoff-vps'] });

  // Codex TOML upsert replaces old block cleanly
  const initialToml = 'model = "gpt-5"\n\n[mcp_servers.figma-handoff]\ncommand = "ssh"\nargs = ["old"]\n\n[mcp_servers.other]\ncommand = "node"\n';
  const updatedToml = upsertCodexTomlBlock(initialToml, snippets.tomlBlock);
  assert.match(updatedToml, /model = "gpt-5"/);
  assert.match(updatedToml, /\[mcp_servers\.other\]/);
  assert.equal((updatedToml.match(/\[mcp_servers\.figma-handoff\]/g) || []).length, 1);
  assert.match(updatedToml, /"figma-handoff-vps"/);

  // SSH MCP probe classification
  const unauth = testSshMcpConnection({
    host: 'figma.example.com',
    user: 'figma-reader',
    port: 22,
    keyPath: '/tmp/key',
    spawn: () => ({ status: 255, stdout: '', stderr: 'figma-reader@figma.example.com: Permission denied (publickey).' })
  });
  assert.equal(unauth.ok, false);
  assert.equal(unauth.reason, 'unauthorized');

  const okProbe = testSshMcpConnection({
    host: 'figma.example.com',
    user: 'figma-reader',
    port: 22,
    keyPath: '/tmp/key',
    spawn: () => ({
      status: 0,
      stdout: [
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: JSON.stringify([{ name: 'web', documents: [{ id: 'd1' }, { id: 'd2' }], totalNodes: 10 }]) }] } })
      ].join('\n'),
      stderr: ''
    })
  });
  assert.equal(okProbe.ok, true);
  assert.equal(okProbe.projects[0].name, 'web');

  // Help check for connect & readers
  for (const args of [['connect', '--help'], ['readers', '--help'], ['help', 'connect'], ['help', 'readers']]) {
    const res = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 3000 });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /USAGE/);
  }
});
