import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { confirm, intro, isCancel, log, multiselect, outro, select, spinner, text } from '@clack/prompts';
import { buildOpenSshEd25519PrivateKey, parseInviteToken, sanitizeDeviceName } from './readers.js';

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

export function displayHomePath(fullPath, home = homedir(), platform = process.platform) {
  if (fullPath === home) return platform === 'win32' ? '%USERPROFILE%' : '~';
  if (fullPath.startsWith(home + '/') || fullPath.startsWith(home + '\\')) {
    const rest = fullPath.slice(home.length);
    return (platform === 'win32' ? '%USERPROFILE%' : '~') + rest;
  }
  return fullPath;
}

function copyToClipboard(value, { platform = process.platform, spawn = spawnSync } = {}) {
  const candidates = platform === 'darwin'
    ? [['pbcopy', []]]
    : platform === 'win32'
      ? [['clip', []]]
      : [['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]];
  for (const [cmd, args] of candidates) {
    try {
      const res = spawn(cmd, args, { input: value, encoding: 'utf8', stdio: ['pipe', 'ignore', 'ignore'], timeout: 2000 });
      if (!res.error && res.status === 0) return true;
    } catch { /* try next clipboard tool */ }
  }
  return false;
}

function missingSshError(tool, platform = process.platform) {
  if (platform === 'win32') {
    return `${tool} was not found. Enable "OpenSSH Client" in Windows Settings → System → Optional features, then reopen your terminal.`;
  }
  return `${tool} was not found in PATH. Install OpenSSH client and retry.`;
}

function ensurePrivateKey({ keyPath, run = execFileSync, platform = process.platform }) {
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
  try {
    run('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', keyPath, '-C', 'figma-handoff-mcp'], {
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(missingSshError('ssh-keygen', platform));
    throw error;
  }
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

function quoteSshValue(value, platform = process.platform) {
  const normalized = platform === 'win32' ? value.replace(/\\/g, '/') : value;
  return /\s/.test(normalized) ? `"${normalized.replace(/"/g, '\\"')}"` : normalized;
}

export function upsertSshConfigBlock(existing, { alias, host, user, port, keyPath, platform = process.platform }) {
  validateConnectTarget({ host, user, port, alias });
  const startMarker = `# >>> figma-handoff-kit (${alias}) >>>`;
  const endMarker = `# <<< figma-handoff-kit (${alias}) <<<`;
  const blockLines = [
    startMarker,
    `Host ${alias}`,
    `  HostName ${host}`,
    `  User ${user}`,
    ...(port !== 22 ? [`  Port ${port}`] : []),
    `  IdentityFile ${quoteSshValue(keyPath, platform)}`,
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
  if (res.error) {
    const msg = res.error.code === 'ENOENT' ? missingSshError('ssh') : res.error.message;
    return { ok: false, reason: 'spawn_error', error: msg };
  }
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

function parseJsonResponseLine(stdout) {
  const lines = String(stdout || '').trim().split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(lines[i]);
    } catch { /* ignore non-JSON banner lines */ }
  }
  return null;
}

export function enrollDeviceOverSsh({ host, user = 'figma-reader', port = 22, token, publicKey, device = hostname(), sshDir = join(homedir(), '.ssh'), spawn = spawnSync }) {
  const parsed = parseInviteToken(token);
  const deviceName = sanitizeDeviceName(device);
  const privPem = buildOpenSshEd25519PrivateKey(parsed.seed, 'fhk-enroll');
  mkdirSync(sshDir, { recursive: true, mode: 0o700 });
  const tempKeyPath = join(sshDir, `.fhk-enroll-${process.pid}-${Date.now()}`);
  writeFileSync(tempKeyPath, privPem, { mode: 0o600 });
  try {
    const args = [
      '-T',
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=8',
      '-o', 'StrictHostKeyChecking=accept-new',
      '-o', 'IdentitiesOnly=yes',
      '-i', tempKeyPath,
      ...(port !== 22 ? ['-p', String(port)] : []),
      `${user}@${host}`
    ];
    const res = spawn('ssh', args, {
      input: JSON.stringify({ secret: parsed.secret, publicKey, device: deviceName }) + '\n',
      encoding: 'utf8',
      timeout: 15000
    });
    if (res.error) {
      const msg = res.error.code === 'ENOENT' ? missingSshError('ssh') : res.error.message;
      throw new Error(msg);
    }
    const payload = parseJsonResponseLine(res.stdout);
    if (payload && payload.ok === true) {
      return payload;
    }
    if (payload && payload.error) {
      throw new Error(payload.error);
    }
    const stderr = (res.stderr || '').trim();
    if (/permission denied|publickey|authentication/i.test(stderr)) {
      throw new Error('Server rejected the enrollment key. Verify the invite token or ask your team admin to run "sudo figma-handoff readers setup-enroll" on the server.');
    }
    if (/sudo:/i.test(stderr)) {
      throw new Error(`Server enrollment lacks sudo permission (${stderr}). Ask your team admin to run "sudo figma-handoff readers setup-enroll" on the server.`);
    }
    throw new Error(stderr || (res.stdout || '').trim() || `Enrollment failed (ssh exited with status ${res.status}).`);
  } finally {
    rmSync(tempKeyPath, { force: true });
  }
}

function parseClientSelection(value) {
  const allowed = new Set(['claude', 'codex', 'cursor', 'antigravity', 'both', 'all', 'print']);
  const tokens = value.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (!tokens.length || tokens.some(t => !allowed.has(t))) {
    throw new Error('--client must be claude, codex, cursor, antigravity, both, all, print, or a comma-separated list.');
  }
  const expanded = new Set();
  for (const token of tokens) {
    if (token === 'both') { expanded.add('claude'); expanded.add('codex'); }
    else if (token === 'all') { expanded.add('claude'); expanded.add('codex'); expanded.add('cursor'); expanded.add('antigravity'); }
    else expanded.add(token);
  }
  return [...expanded];
}

function parseConnectArgs(args) {
  const opts = {
    host: undefined,
    user: 'figma-reader',
    port: 22,
    alias: 'figma-handoff-vps',
    key: undefined,
    token: undefined,
    device: undefined,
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
    else if (arg === '--token') opts.token = nextValue();
    else if (arg === '--device') opts.device = nextValue();
    else if (arg === '--write-ssh-config') opts.writeSshConfig = true;
    else if (arg === '--client') opts.client = parseClientSelection(nextValue());
    else if (arg === '--non-interactive') opts.nonInteractive = true;
    else throw new Error(`Unknown connect option: ${arg}`);
  }
  return opts;
}

export async function runConnect(args) {
  const opts = parseConnectArgs(args);
  if (opts.token) parseInviteToken(opts.token);
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY && !opts.nonInteractive);
  const home = homedir();
  const sshDir = join(home, '.ssh');
  const defaultKeyPath = join(sshDir, 'figma_handoff_ed25519');
  const sshConfigPath = join(sshDir, 'config');
  const claudePath = join(home, '.claude.json');
  const codexPath = join(home, '.codex', 'config.toml');

  if (interactive) intro('Figma Handoff Kit · Connect to Team Server');

  let host = opts.host;
  if (!host) {
    if (!interactive) {
      throw new Error('--host <hostname-or-ip> is required in non-interactive mode.');
    }
    host = answer(await text({
      message: 'Shared server hostname or IP (ask your team admin)',
      placeholder: 'figma.example.com',
      validate: value => {
        try { validateConnectTarget({ host: value }); } catch (e) { return e.message; }
      }
    }));
  }

  let user = opts.user;
  let port = opts.port;
  if (interactive && !opts.host) {
    const portAnswer = answer(await text({
      message: 'SSH port',
      defaultValue: String(opts.port),
      placeholder: '22',
      validate: value => {
        try { validateConnectTarget({ host, port: Number(value) }); } catch (e) { return e.message; }
      }
    }));
    port = Number(portAnswer);
  }

  const target = validateConnectTarget({ host, user, port, alias: opts.alias });

  let keyPath = opts.key || defaultKeyPath;
  if (!opts.key && interactive && !existsSync(defaultKeyPath)) {
    const existingKeys = listExistingPublicKeys(sshDir);
    if (existingKeys.length) {
      const choice = answer(await select({
        message: 'Choose an SSH key for read-only access',
        options: [
          { value: defaultKeyPath, label: `Create dedicated key ${displayHomePath(defaultKeyPath, home)} (recommended)` },
          ...existingKeys.map(k => ({ value: k.keyPath, label: `Use existing ${k.name.replace(/\.pub$/, '')}`, hint: displayHomePath(k.pubPath, home) }))
        ]
      }));
      keyPath = choice;
    }
  }

  const keyInfo = ensurePrivateKey({ keyPath });
  if (keyInfo.created) {
    const msg = `Created SSH key: ${displayHomePath(keyInfo.keyPath, home)}`;
    if (interactive) log.success(msg);
    else console.log(msg);
  }

  const existingSshConfig = existsSync(sshConfigPath) ? readFileSync(sshConfigPath, 'utf8') : '';
  const updatedSshConfig = upsertSshConfigBlock(existingSshConfig, { ...target, keyPath: keyInfo.keyPath });
  const hasAliasAlready = existingSshConfig.includes(`# >>> figma-handoff-kit (${target.alias}) >>>`);
  const sshConfigUpToDate = hasAliasAlready && updatedSshConfig === existingSshConfig;

  let useAlias = opts.writeSshConfig || sshConfigUpToDate;
  if (!useAlias && interactive) {
    useAlias = answer(await confirm({
      message: hasAliasAlready
        ? `Update SSH alias "${target.alias}" in ${displayHomePath(sshConfigPath, home)}?`
        : `Save SSH alias "${target.alias}" to ${displayHomePath(sshConfigPath, home)}?`,
      initialValue: true
    }));
  }
  if (useAlias && !sshConfigUpToDate) {
    mkdirSync(sshDir, { recursive: true, mode: 0o700 });
    writeAtomic(sshConfigPath, updatedSshConfig, 0o600);
    const msg = `Saved SSH alias "${target.alias}" in ${displayHomePath(sshConfigPath, home)}`;
    if (interactive) log.success(msg);
    else console.log(msg);
  }

function formatProjectSummary(projects) {
  return (projects || []).map(p => {
    const docCount = Array.isArray(p.documents) ? p.documents.length : (p.documentCount ?? 0);
    const nodeInfo = typeof p.totalNodes === 'number' ? `, ${p.totalNodes} nodes` : '';
    return `${p.name} (${docCount} docs${nodeInfo})`;
  }).join(', ') || 'none';
}

  const spin = interactive ? spinner() : null;
  const stopSpin = msg => {
    if (spin && !spinStopped) {
      spin.stop(msg);
      spinStopped = true;
    }
  };
  let spinStopped = false;
  if (spin) spin.start(`Testing connection to ${target.host}:${target.port}…`);
  else console.log(`Testing connection to ${target.user}@${target.host}:${target.port}…`);

  let probe = testSshMcpConnection({ ...target, keyPath: keyInfo.keyPath });
  let enrolledInThisRun = false;

  if (!probe.ok && probe.reason === 'unauthorized') {
    let enrollToken = opts.token;
    if (!enrollToken && interactive) {
      stopSpin('Access not approved on server yet');
      const entered = answer(await text({
        message: 'Paste invite token to auto-enroll this device (or press Enter to show your public key)',
        placeholder: 'fhk1_...',
        defaultValue: '',
        validate: value => {
          if (!value || !value.trim()) return;
          try { parseInviteToken(value); } catch (e) { return e.message; }
        }
      }));
      if (entered && entered.trim()) enrollToken = entered.trim();
    }

    if (enrollToken) {
      const deviceName = sanitizeDeviceName(opts.device || hostname());
      stopSpin('Device key not registered yet; enrolling with invite token…');
      const enrollSpin = interactive ? spinner() : null;
      if (enrollSpin) enrollSpin.start(`Enrolling device "${deviceName}" via ${target.host}:${target.port}…`);
      else console.log(`Enrolling device "${deviceName}" via ${target.host}:${target.port}…`);
      let enrolled;
      try {
        enrolled = enrollDeviceOverSsh({
          ...target,
          token: enrollToken,
          publicKey: keyInfo.publicKey,
          device: deviceName,
          sshDir
        });
      } catch (error) {
        if (enrollSpin) enrollSpin.stop('Enrollment failed');
        throw error;
      }
      const enrollMsg = enrolled.alreadyEnrolled
        ? `Device already registered as "${enrolled.id}"`
        : `Enrolled "${enrolled.id}" (scope: ${enrolled.scopes.join(',')})`;
      if (enrollSpin) enrollSpin.stop(enrollMsg);
      else console.log(enrollMsg);

      const verifySpin = interactive ? spinner() : null;
      if (verifySpin) verifySpin.start(`Verifying MCP connection for ${enrolled.id}…`);
      probe = testSshMcpConnection({ ...target, keyPath: keyInfo.keyPath });
      if (!probe.ok) {
        if (verifySpin) verifySpin.stop('Verification failed');
        throw new Error(`Enrolled "${enrolled.id}" but could not verify MCP connection: ${probe.error}`);
      }
      enrolledInThisRun = true;
      const projectNames = formatProjectSummary(probe.projects);
      if (verifySpin) verifySpin.stop(`Connected! Projects: ${projectNames}`);
      else console.log(`Connected! Accessible projects: ${projectNames}\n`);
    }
  }

  if (!probe.ok) {
    stopSpin(probe.reason === 'unauthorized' ? 'Access not approved on server yet' : 'Connection failed');
    if (probe.reason === 'unauthorized') {
      const copied = copyToClipboard(keyInfo.publicKey);
      const rerunParts = [
        'figma-handoff connect',
        `--host ${target.host}`,
        ...(target.port !== 22 ? [`--port ${target.port}`] : []),
        ...(target.user !== 'figma-reader' ? [`--user ${target.user}`] : []),
        ...(keyInfo.keyPath !== defaultKeyPath ? [`--key "${keyInfo.keyPath}"`] : [])
      ];
      const rerunCmd = rerunParts.join(' ');
      const rule = '─'.repeat(72);
      const keyDisplay = interactive ? `\x1b[1;36m${keyInfo.publicKey}\x1b[0m` : keyInfo.publicKey;
      const copyHint = copied
        ? 'Send this public key to your team admin (copied to clipboard):'
        : 'Copy and send this public key to your team admin:';
      if (interactive) {
        log.warn(copyHint);
        console.log(`\n${rule}\n${keyDisplay}\n${rule}\n`);
        outro(`Once approved, run:\n  ${rerunCmd}`);
      } else {
        console.log(`\n${copyHint}\n\n${rule}\n${keyInfo.publicKey}\n${rule}\n`);
        console.log(`Once approved, run:\n  ${rerunCmd}`);
      }
      return;
    }
    throw new Error(`Could not connect to ${target.user}@${target.host}:${target.port}: ${probe.error}`);
  }

  if (!enrolledInThisRun) {
    const projectNames = formatProjectSummary(probe.projects);
    if (spin) stopSpin(`Connected! Projects: ${projectNames}`);
    else console.log(`Connected! Accessible projects: ${projectNames}\n`);
  }

  const snippets = buildMcpClientSnippets({ ...target, keyPath: keyInfo.keyPath, useAlias });
  const cursorPath = join(home, '.cursor', 'mcp.json');
  const antigravityPath = join(home, '.gemini', 'antigravity', 'mcp_config.json');
  const clientSpecs = [
    { id: 'claude', name: 'Claude Code', path: claudePath, type: 'json', detected: existsSync(claudePath) },
    { id: 'codex', name: 'Codex CLI', path: codexPath, type: 'toml', detected: existsSync(codexPath) || existsSync(join(home, '.codex')) },
    { id: 'cursor', name: 'Cursor', path: cursorPath, type: 'json', detected: existsSync(join(home, '.cursor')) },
    { id: 'antigravity', name: 'Antigravity', path: antigravityPath, type: 'json', detected: existsSync(join(home, '.gemini', 'antigravity')) }
  ];

  let selectedClients = opts.client;
  if (!selectedClients && interactive) {
    const detectedIds = clientSpecs.filter(c => c.detected).map(c => c.id);
    selectedClients = answer(await multiselect({
      message: 'Select AI clients to configure (Space to toggle, Enter to confirm)',
      initialValues: detectedIds.length ? detectedIds : ['print'],
      options: [
        ...clientSpecs.map(c => ({
          value: c.id,
          label: `${c.name} (${displayHomePath(c.path, home)})`,
          hint: c.detected ? 'detected' : undefined
        })),
        { value: 'print', label: 'Print JSON / TOML snippets (VS Code, Windsurf, T3 Code, custom)' }
      ]
    }));
  }
  if (!selectedClients || !selectedClients.length) selectedClients = ['print'];

  const configuredNames = [];
  for (const spec of clientSpecs) {
    if (!selectedClients.includes(spec.id)) continue;
    const current = existsSync(spec.path) ? readFileSync(spec.path, 'utf8') : '';
    const nextContent = spec.type === 'toml'
      ? upsertCodexTomlBlock(current, snippets.tomlBlock)
      : mergeClaudeJsonConfig(current, snippets.jsonEntry);
    writeAtomic(spec.path, nextContent, 0o600);
    configuredNames.push(spec.name);
    const msg = `Updated ${spec.name}: ${displayHomePath(spec.path, home)}`;
    if (interactive) log.success(msg);
    else console.log(msg);
  }
  if (selectedClients.includes('print')) {
    const rule = '─'.repeat(72);
    const snippetText = [
      rule,
      'JSON ("mcpServers" — Claude Code, Cursor, Antigravity, Windsurf, etc.):',
      JSON.stringify({ 'figma-handoff': snippets.jsonEntry }, null, 2),
      '',
      `Codex CLI (${displayHomePath(codexPath, home)}):`,
      snippets.tomlBlock,
      rule
    ].join('\n');
    console.log('\n' + snippetText + '\n');
    if (interactive) outro(configuredNames.length ? `Updated ${configuredNames.join(', ')} and printed snippets.` : 'Paste the snippet above into your AI client config.');
  } else if (interactive) {
    outro(`All set! Restart ${configuredNames.join(', ')} to start using figma-handoff MCP.`);
  }
}
