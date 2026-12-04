import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { confirm, isCancel, select, text } from '@clack/prompts';

const HOST_RE = /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*|[0-9a-fA-F:]{2,39})$/;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function validateConnectTarget({ host, user = 'figma-reader', port = 22, alias = 'figma-handoff-vps' }) {
  if (typeof host !== 'string' || !host.trim() || host.trim().startsWith('-') || !HOST_RE.test(host.trim())) {
    throw new Error('Invalid --host. Provide a valid hostname or IP address.');
  }
  if (typeof user !== 'string' || !USER_RE.test(user)) {
    throw new Error('Invalid --user. Provide a valid Unix username.');
  }
  const portNum = Number(port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error('Invalid --port. Must be an integer between 1 and 65535.');
  }
  if (typeof alias !== 'string' || !ALIAS_RE.test(alias)) {
    throw new Error('Invalid --alias. Use letters, digits, dots, underscores, or hyphens.');
  }
  return { host: host.trim(), user, port: portNum, alias };
}

function answer(value) {
  if (isCancel(value)) throw new Error('Cancelled.');
  return value;
}

function ensurePrivateKey({ keyPath, run = execFileSync }) {
  const pubPath = `${keyPath}.pub`;
  if (existsSync(keyPath) && existsSync(pubPath)) {
    const pub = readFileSync(pubPath, 'utf8').trim();
    if (!pub || /[\r\n]/.test(pub)) throw new Error(`Invalid public key file: ${pubPath}`);
    return { keyPath, pubPath, publicKey: pub, created: false };
  }
  if (existsSync(keyPath) && !existsSync(pubPath)) {
    throw new Error(`Private key exists without ${pubPath}. Specify another --key path.`);
  }
  const sshDir = dirname(keyPath);
  mkdirSync(sshDir, { recursive: true, mode: 0o700 });
  run('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', keyPath, '-C', 'figma-handoff-mcp'], {
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const pub = readFileSync(pubPath, 'utf8').trim();
  return { keyPath, pubPath, publicKey: pub, created: true };
}

function listExistingPublicKeys(sshDir) {
  if (!existsSync(sshDir)) return [];
  return readdirSync(sshDir)
    .filter(name => name.endsWith('.pub'))
    .map(name => ({ pubPath: join(sshDir, name), keyPath: join(sshDir, name.slice(0, -4)), name }))
    .filter(item => existsSync(item.keyPath));
}

function quoteSshValue(value) {
  return /\s/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

export function upsertSshConfigBlock(existing, { alias, host, user, port, keyPath }) {
  validateConnectTarget({ host, user, port, alias });
  const startMarker = `# >>> figma-handoff-kit (${alias}) >>>`;
  const endMarker = `# <<< figma-handoff-kit (${alias}) <<<`;
  const blockLines = [
    startMarker,
    `Host ${alias}`,
    `  HostName ${host}`,
    `  User ${user}`,
    ...(port !== 22 ? [`  Port ${port}`] : []),
    `  IdentityFile ${quoteSshValue(keyPath)}`,
    '  IdentitiesOnly yes',
    endMarker
  ];
  const block = blockLines.join('\n');
  const startIdx = existing.indexOf(startMarker);
  const endIdx = existing.indexOf(endMarker);
  if (startIdx >= 0 && endIdx > startIdx) {
    const before = existing.slice(0, startIdx).replace(/\n*$/, '');
    const after = existing.slice(endIdx + endMarker.length).replace(/^\n*/, '');
    return [before, block, after].filter(Boolean).join('\n\n') + '\n';
  }
  const trimmed = existing.replace(/\s+$/, '');
  return (trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`);
}

export function buildMcpClientSnippets({ alias, host, user, port, keyPath, useAlias }) {
  const sshArgs = useAlias
    ? ['-T', '-o', 'BatchMode=yes', alias]
    : [
        '-T',
        '-o',
        'BatchMode=yes',
        '-o',
        'IdentitiesOnly=yes',
        '-i',
        keyPath,
        ...(port !== 22 ? ['-p', String(port)] : []),
        `${user}@${host}`
      ];
  const jsonEntry = { command: 'ssh', args: sshArgs };
  const tomlBlock = [
    '[mcp_servers.figma-handoff]',
    'command = "ssh"',
    `args = [${sshArgs.map(a => JSON.stringify(a)).join(', ')}]`
  ].join('\n');
  return { sshArgs, jsonEntry, tomlBlock };
}

export function mergeClaudeJsonConfig(existingText, serverEntry) {
  const parsed = existingText.trim() ? JSON.parse(existingText) : {};
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Existing ~/.claude.json must be a JSON object.');
  }
  const mcpServers = parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)
    ? { ...parsed.mcpServers }
    : {};
  mcpServers['figma-handoff'] = serverEntry;
  return JSON.stringify({ ...parsed, mcpServers }, null, 2) + '\n';
}

export function upsertCodexTomlBlock(existingText, tomlBlock) {
  const startMarker = '# >>> figma-handoff-kit >>>';
  const endMarker = '# <<< figma-handoff-kit <<<';
  const wrapped = `${startMarker}\n${tomlBlock}\n${endMarker}`;
  const startIdx = existingText.indexOf(startMarker);
  const endIdx = existingText.indexOf(endMarker);
  if (startIdx >= 0 && endIdx > startIdx) {
    const before = existingText.slice(0, startIdx).replace(/\n*$/, '');
    const after = existingText.slice(endIdx + endMarker.length).replace(/^\n*/, '');
    return [before, wrapped, after].filter(Boolean).join('\n\n') + '\n';
  }
  const sectionMatch = /^\[mcp_servers\.(?:figma-handoff|"figma-handoff")\]\s*$/m.exec(existingText);
  if (sectionMatch) {
    const idx = sectionMatch.index;
    const rest = existingText.slice(idx + sectionMatch[0].length);
    const nextSection = rest.search(/^\[/m);
    const endPos = nextSection >= 0 ? idx + sectionMatch[0].length + nextSection : existingText.length;
    const before = existingText.slice(0, idx).replace(/\n*$/, '');
    const after = existingText.slice(endPos).replace(/^\n*/, '');
    return [before, wrapped, after].filter(Boolean).join('\n\n') + '\n';
  }
  const trimmed = existingText.replace(/\s+$/, '');
  return (trimmed ? `${trimmed}\n\n${wrapped}\n` : `${wrapped}\n`);
}

function writeAtomic(filePath, content, mode = 0o600) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode });
  renameSync(tmp, filePath);
}

export function testSshMcpConnection({ host, user, port, keyPath, spawn = spawnSync }) {
  const msgs = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', clientInfo: { name: 'figma-handoff-connect' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_projects', arguments: {} } }
  ];
  const args = [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=8',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'IdentitiesOnly=yes',
    '-i', keyPath,
    ...(port !== 22 ? ['-p', String(port)] : []),
    `${user}@${host}`
  ];
  const res = spawn('ssh', args, {
    input: msgs.map(m => JSON.stringify(m)).join('\n') + '\n',
    encoding: 'utf8',
    timeout: 15000
  });
  if (res.error) return { ok: false, reason: 'spawn_error', error: res.error.message };
  const stderr = (res.stderr || '').trim();
  if (res.status !== 0) {
    const unauthorized = /permission denied|publickey|authentication/i.test(stderr);
    return {
      ok: false,
      reason: unauthorized ? 'unauthorized' : 'ssh_error',
      error: stderr || `ssh exited with status ${res.status}`
    };
  }
  try {
    const lines = (res.stdout || '').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    const listResp = lines.find(m => m.id === 2);
    const projectsText = listResp?.result?.content?.[0]?.text;
    const projects = projectsText ? JSON.parse(projectsText) : [];
    return { ok: true, projects };
  } catch (error) {
    return { ok: false, reason: 'invalid_mcp_response', error: error.message };
  }
}

function parseConnectArgs(args) {
  const opts = {
    host: undefined,
    user: 'figma-reader',
    port: 22,
    alias: 'figma-handoff-vps',
    key: undefined,
    writeSshConfig: false,
    client: undefined,
    nonInteractive: false
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const nextValue = () => {
      if (i + 1 >= args.length || args[i + 1].startsWith('--')) throw new Error(`${arg} requires a value`);
      return args[++i];
    };
    if (arg === '--host') opts.host = nextValue();
    else if (arg === '--user') opts.user = nextValue();
    else if (arg === '--port') opts.port = Number(nextValue());
    else if (arg === '--alias') opts.alias = nextValue();
    else if (arg === '--key') opts.key = resolve(nextValue());
    else if (arg === '--write-ssh-config') opts.writeSshConfig = true;
    else if (arg === '--client') opts.client = nextValue();
    else if (arg === '--non-interactive') opts.nonInteractive = true;
    else throw new Error(`Unknown connect option: ${arg}`);
  }
  if (opts.client && !['claude', 'codex', 'both', 'print'].includes(opts.client)) {
    throw new Error('--client must be claude, codex, both, or print.');
  }
  return opts;
}

export async function runConnect(args) {
  const opts = parseConnectArgs(args);
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY && !opts.nonInteractive);
  const home = homedir();
  const sshDir = join(home, '.ssh');
  const defaultKeyPath = join(sshDir, 'figma_handoff_ed25519');

  let host = opts.host;
  if (!host) {
    if (!interactive) {
      throw new Error('--host <hostname-or-ip> is required in non-interactive mode.');
    }
    host = answer(await text({
      message: 'Shared Figma export server hostname or IP (ask your team admin)',
      placeholder: 'figma.example.com',
      validate: value => {
        try { validateConnectTarget({ host: value }); } catch (e) { return e.message; }
      }
    }));
  }

  let user = opts.user;
  let port = opts.port;
  if (interactive && !opts.host) {
    user = answer(await text({
      message: 'SSH read-only username',
      defaultValue: opts.user,
      validate: value => {
        try { validateConnectTarget({ host, user: value }); } catch (e) { return e.message; }
      }
    }));
  }

  const target = validateConnectTarget({ host, user, port, alias: opts.alias });

  let keyPath = opts.key || defaultKeyPath;
  if (!opts.key && interactive && !existsSync(defaultKeyPath)) {
    const existingKeys = listExistingPublicKeys(sshDir);
    if (existingKeys.length) {
      const choice = answer(await select({
        message: 'Choose an SSH key for read-only Figma MCP access',
        options: [
          { value: defaultKeyPath, label: 'Create dedicated key ~/.ssh/figma_handoff_ed25519 (recommended)' },
          ...existingKeys.map(k => ({ value: k.keyPath, label: `Use existing ${k.name.replace(/\.pub$/, '')}`, hint: k.pubPath }))
        ]
      }));
      keyPath = choice;
    }
  }

  const keyInfo = ensurePrivateKey({ keyPath });
  if (keyInfo.created) {
    console.log(`Created dedicated SSH keypair at ${keyInfo.keyPath} (public: ${keyInfo.pubPath}).`);
  }

  let useAlias = opts.writeSshConfig;
  if (!opts.writeSshConfig && interactive) {
    useAlias = answer(await confirm({
      message: `Add SSH alias "${target.alias}" to ~/.ssh/config?`,
      initialValue: true
    }));
  }
  if (useAlias) {
    const sshConfigPath = join(sshDir, 'config');
    mkdirSync(sshDir, { recursive: true, mode: 0o700 });
    const existing = existsSync(sshConfigPath) ? readFileSync(sshConfigPath, 'utf8') : '';
    const updated = upsertSshConfigBlock(existing, { ...target, keyPath: keyInfo.keyPath });
    writeAtomic(sshConfigPath, updated, 0o600);
    console.log(`Updated ${sshConfigPath} with Host ${target.alias}.`);
  }

  console.log(`\nTesting read-only MCP connection to ${target.user}@${target.host}:${target.port}…`);
  const probe = testSshMcpConnection({ ...target, keyPath: keyInfo.keyPath });

  if (!probe.ok) {
    if (probe.reason === 'unauthorized') {
      console.log('\nAccess not granted on the server yet (SSH public key rejected).');
      console.log('\n1. Send this public key to your team admin (safe to share over Slack/chat):');
      console.log(`\n  ${keyInfo.publicKey}\n`);
      console.log('2. Admin can authorize you on the server with:');
      console.log(`  figma-handoff readers add <your-name> --scope all --key "${keyInfo.publicKey}"\n`);
      console.log('3. After the admin confirms, re-run this command to verify and configure your AI client:');
      console.log(`  figma-handoff connect --host ${target.host} --user ${target.user}${target.port !== 22 ? ` --port ${target.port}` : ''} --key "${keyInfo.keyPath}"`);
      return;
    }
    throw new Error(`Could not connect to ${target.user}@${target.host}:${target.port}: ${probe.error}`);
  }

  const projectNames = (probe.projects || []).map(p => {
    const docCount = Array.isArray(p.documents) ? p.documents.length : (p.documentCount ?? 0);
    const nodeInfo = typeof p.totalNodes === 'number' ? `, ${p.totalNodes} nodes` : '';
    return `${p.name} (${docCount} docs${nodeInfo})`;
  }).join(', ') || 'none';
  console.log(`Connected! Accessible projects: ${projectNames}\n`);

  const snippets = buildMcpClientSnippets({ ...target, keyPath: keyInfo.keyPath, useAlias });
  let clientChoice = opts.client;
  if (!clientChoice && interactive) {
    clientChoice = answer(await select({
      message: 'Configure an AI client automatically, or print MCP snippets?',
      options: [
        { value: 'both', label: 'Configure both Claude Code (~/.claude.json) and Codex (~/.codex/config.toml)' },
        { value: 'claude', label: 'Configure Claude Code (~/.claude.json)' },
        { value: 'codex', label: 'Configure Codex CLI (~/.codex/config.toml)' },
        { value: 'print', label: 'Print snippets only (do not edit client config files)' }
      ]
    }));
  }
  if (!clientChoice) clientChoice = 'print';

  if (clientChoice === 'claude' || clientChoice === 'both') {
    const claudePath = join(home, '.claude.json');
    const current = existsSync(claudePath) ? readFileSync(claudePath, 'utf8') : '';
    writeAtomic(claudePath, mergeClaudeJsonConfig(current, snippets.jsonEntry), 0o600);
    console.log(`Updated ${claudePath} (mcpServers["figma-handoff"]).`);
  }
  if (clientChoice === 'codex' || clientChoice === 'both') {
    const codexPath = join(home, '.codex', 'config.toml');
    const current = existsSync(codexPath) ? readFileSync(codexPath, 'utf8') : '';
    writeAtomic(codexPath, upsertCodexTomlBlock(current, snippets.tomlBlock), 0o600);
    console.log(`Updated ${codexPath} ([mcp_servers.figma-handoff]).`);
  }
  if (clientChoice === 'print') {
    console.log('Claude Code / Cursor / generic MCP JSON ("mcpServers"):');
    console.log(JSON.stringify({ 'figma-handoff': snippets.jsonEntry }, null, 2));
    console.log('\nCodex CLI (~/.codex/config.toml):');
    console.log(snippets.tomlBlock);
  }
}
