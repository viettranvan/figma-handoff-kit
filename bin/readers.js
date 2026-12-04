import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

export const ALLOWED_KEY_TYPES = new Set([
  'ssh-ed25519',
  'ecdsa-sha2-nistp256',
  'sk-ssh-ed25519@openssh.com',
  'sk-ecdsa-sha2-nistp256@openssh.com',
  'ssh-rsa'
]);

const READER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SCOPE_TOKEN_RE = /^[a-z0-9-]+$/;
const SAFE_PATH_RE = /^\/[a-zA-Z0-9._\/-]+$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,3}$/;
const FROM_CIDR_RE = /^[0-9a-fA-F.:,/]+$/;
const LINE_RE = /^restrict,(?:from="([0-9a-fA-F.:,/]+)",)?command="([^"]+)" (ssh-ed25519|ecdsa-sha2-nistp256|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com|ssh-rsa) ([A-Za-z0-9+/]+={0,3}) fhk:([a-z0-9][a-z0-9_-]{0,31}):(all|[a-z0-9-]+(?:,[a-z0-9-]+)*)$/;

export const DEFAULT_READERS_ADMIN_CONFIG = '/etc/figma-handoff/readers.json';
export const DEFAULT_READERS_FILE = '/etc/ssh/authorized_keys.d/figma-reader';
export const FALLBACK_READERS_FILE = '/home/figma-reader/.ssh/authorized_keys';
export const DEFAULT_MCP_BIN = '/usr/local/bin/figma-handoff';
export const DEFAULT_MCP_CONFIG = '/etc/figma-handoff/mcp.json';
export const DEFAULT_CACHE_DIR = '/var/cache/figma-handoff-mcp/figma-reader';

export function validateReaderName(name) {
  if (typeof name !== 'string' || !READER_NAME_RE.test(name)) {
    throw new Error('Reader name must match [a-z0-9][a-z0-9_-]{0,31}.');
  }
  return name;
}

export function parseScopes(scopeInput) {
  if (typeof scopeInput !== 'string' || !scopeInput.trim()) {
    throw new Error('Scope is required (e.g. "all" or "project-a" or "project-a,project-b").');
  }
  const parts = [...new Set(scopeInput.split(',').map(s => s.trim()).filter(Boolean))];
  if (!parts.length) throw new Error('Scope cannot be empty.');
  if (parts.includes('all')) {
    if (parts.length > 1) throw new Error('"all" cannot be combined with specific project scopes.');
    return ['all'];
  }
  for (const token of parts) {
    if (!SCOPE_TOKEN_RE.test(token)) {
      throw new Error(`Invalid scope "${token}". Scopes must match [a-z0-9-]+.`);
    }
  }
  return parts.sort();
}

export function validateFromPattern(from) {
  if (from === undefined || from === null || from === '') return null;
  if (typeof from !== 'string' || !FROM_CIDR_RE.test(from)) {
    throw new Error('Invalid --from IP/CIDR list. Only [0-9a-fA-F.:,/] characters are allowed.');
  }
  return from;
}

export function verifyPublicKey(rawKey, { runKeygen = true } = {}) {
  if (typeof rawKey !== 'string') throw new Error('Public key must be a string.');
  if (/[\r\n\0]/.test(rawKey)) {
    throw new Error('Public key must be a single line with no CR/LF or null bytes.');
  }
  const trimmed = rawKey.trim();
  if (!trimmed) throw new Error('Public key cannot be empty.');
  const parts = trimmed.split(/\s+/);
  const keyType = parts[0];
  const keyData = parts[1];
  if (!ALLOWED_KEY_TYPES.has(keyType)) {
    throw new Error(`Unsupported or unsafe public key prefix "${keyType}". Must start with a valid SSH key type (e.g. ssh-ed25519).`);
  }
  if (!keyData || keyData.length < 32 || !BASE64_RE.test(keyData)) {
    throw new Error('Invalid SSH public key base64 payload.');
  }
  const normalized = `${keyType} ${keyData}`;
  let fingerprint = null;
  if (runKeygen) {
    const tmp = mkdtempSync(join(tmpdir(), 'fhk-key-'));
    try {
      const keyFile = join(tmp, 'key.pub');
      writeFileSync(keyFile, normalized + '\n', { mode: 0o600 });
      const out = execFileSync('ssh-keygen', ['-l', '-f', keyFile], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      fingerprint = out.split(/\s+/)[1] || out;
    } catch (error) {
      throw new Error(`ssh-keygen rejected public key: ${(error.stderr || error.message).toString().trim()}`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  return { keyType, keyData, normalized, fingerprint };
}

export function buildForcedCommand({ mcpBin = DEFAULT_MCP_BIN, configPath = DEFAULT_MCP_CONFIG, cacheDir = DEFAULT_CACHE_DIR, scopes }) {
  for (const [label, p] of [['mcp-bin', mcpBin], ['config', configPath], ['cache-dir', cacheDir]]) {
    if (typeof p !== 'string' || !SAFE_PATH_RE.test(p)) {
      throw new Error(`Invalid ${label} path "${p}". Must be an absolute path without spaces or shell characters.`);
    }
  }
  const projectFlags = scopes[0] === 'all' ? [] : scopes.flatMap(s => ['--project', s]);
  return [mcpBin, 'mcp', '--config', configPath, ...projectFlags, '--cache-dir', cacheDir].join(' ');
}

export function buildAuthorizedLine({ name, scopes, keyType, keyData, mcpBin = DEFAULT_MCP_BIN, configPath = DEFAULT_MCP_CONFIG, cacheDir = DEFAULT_CACHE_DIR, from = null }) {
  validateReaderName(name);
  const cleanScopes = Array.isArray(scopes) ? scopes : parseScopes(scopes);
  const cleanFrom = validateFromPattern(from);
  if (!ALLOWED_KEY_TYPES.has(keyType) || !BASE64_RE.test(keyData)) {
    throw new Error('Invalid key material.');
  }
  const cmd = buildForcedCommand({ mcpBin, configPath, cacheDir, scopes: cleanScopes });
  const options = ['restrict', ...(cleanFrom ? [`from="${cleanFrom}"`] : []), `command="${cmd}"`];
  return `${options.join(',')} ${keyType} ${keyData} fhk:${name}:${cleanScopes.join(',')}`;
}

export function parseAuthorizedLine(line, { mcpBin = DEFAULT_MCP_BIN, configPath = DEFAULT_MCP_CONFIG, cacheDir = DEFAULT_CACHE_DIR } = {}) {
  const match = LINE_RE.exec(line);
  if (!match) return null;
  const [, from, command, keyType, keyData, name, scopeStr] = match;
  const scopes = parseScopes(scopeStr);
  const expected = buildForcedCommand({ mcpBin, configPath, cacheDir, scopes });
  if (command !== expected) return null;
  return {
    name,
    scopes,
    scope: scopes.join(','),
    from: from || null,
    command,
    keyType,
    keyData,
    rawLine: line
  };
}

export function lintReadersFile(filePath, options = {}) {
  if (!existsSync(filePath)) {
    return { ok: true, entries: [], errors: [], warnings: [`File does not exist yet: ${filePath}`] };
  }
  const errors = [];
  const warnings = [];
  const entries = [];
  const st = statSync(filePath);
  if ((st.mode & 0o022) !== 0) {
    errors.push(`Unsafe file mode ${(st.mode & 0o777).toString(8)} on ${filePath} (must not be group/world writable).`);
  }
  const lines = readFileSync(filePath, 'utf8').split(/\r?\n/);
  const seenNames = new Set();
  const seenKeys = new Set();
  lines.forEach((raw, idx) => {
    const lineNo = idx + 1;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    if (raw !== trimmed) {
      errors.push(`Line ${lineNo}: unexpected leading/trailing whitespace.`);
      return;
    }
    const parsed = parseAuthorizedLine(trimmed, options);
    if (!parsed) {
      errors.push(`Line ${lineNo}: invalid format or forced command mismatch.`);
      return;
    }
    try {
      const verified = verifyPublicKey(`${parsed.keyType} ${parsed.keyData}`, { runKeygen: options.runKeygen !== false });
      parsed.fingerprint = verified.fingerprint;
    } catch (error) {
      errors.push(`Line ${lineNo} (${parsed.name}): ${error.message}`);
      return;
    }
    if (seenNames.has(parsed.name)) {
      errors.push(`Line ${lineNo}: duplicate reader name "${parsed.name}".`);
      return;
    }
    if (seenKeys.has(parsed.keyData)) {
      errors.push(`Line ${lineNo} (${parsed.name}): duplicate SSH public key.`);
      return;
    }
    seenNames.add(parsed.name);
    seenKeys.add(parsed.keyData);
    entries.push(parsed);
  });
  return { ok: errors.length === 0, entries, errors, warnings };
}

function readAdminDefaults() {
  const cfgPath = process.env.FIGMA_READERS_CONFIG || DEFAULT_READERS_ADMIN_CONFIG;
  if (!existsSync(cfgPath)) return {};
  try {
    return JSON.parse(readFileSync(cfgPath, 'utf8')) || {};
  } catch {
    return {};
  }
}

function resolveDefaultFile(defaults) {
  if (process.env.FIGMA_READERS_FILE) return process.env.FIGMA_READERS_FILE;
  if (defaults.file) return defaults.file;
  if (existsSync(dirname(DEFAULT_READERS_FILE))) return DEFAULT_READERS_FILE;
  return FALLBACK_READERS_FILE;
}

function writeAuthorizedFileAtomic(filePath, lines, existingMode = null) {
  mkdirSync(dirname(filePath), { recursive: true });
  const defaultMode = filePath.startsWith('/etc/ssh/authorized_keys.d') ? 0o644 : 0o600;
  const mode = existingMode !== null ? (existingMode & 0o644) : defaultMode;
  const tmp = `${filePath}.${process.pid}.tmp`;
  const content = lines.length ? lines.join('\n') + '\n' : '';
  writeFileSync(tmp, content, { mode });
  renameSync(tmp, filePath);
}

function loadRawLines(filePath) {
  if (!existsSync(filePath)) return { lines: [], mode: null };
  const st = statSync(filePath);
  const raw = readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/);
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return { lines, mode: st.mode };
}

export function addReader({ name, scope, key, file, mcpBin, configPath, cacheDir, from = null, replace = false, runKeygen = true }) {
  validateReaderName(name);
  const scopes = parseScopes(scope);
  const verified = verifyPublicKey(key, { runKeygen });
  const newLine = buildAuthorizedLine({
    name,
    scopes,
    keyType: verified.keyType,
    keyData: verified.keyData,
    mcpBin,
    configPath,
    cacheDir,
    from
  });

  const lint = lintReadersFile(file, { mcpBin, configPath, cacheDir, runKeygen });
  if (!lint.ok) {
    throw new Error(`Existing file failed lint checks:\n${lint.errors.join('\n')}`);
  }
  const existingByName = lint.entries.find(e => e.name === name);
  if (existingByName && !replace) {
    throw new Error(`Reader "${name}" already exists (scope: ${existingByName.scope}). Use set-scope or --replace.`);
  }
  const existingByKey = lint.entries.find(e => e.keyData === verified.keyData && e.name !== name);
  if (existingByKey) {
    throw new Error(`This SSH key is already assigned to reader "${existingByKey.name}".`);
  }

  const { lines, mode } = loadRawLines(file);
  const updated = [];
  let replaced = false;
  for (const line of lines) {
    const trimmed = line.trim();
    const parsed = trimmed && !trimmed.startsWith('#') ? parseAuthorizedLine(trimmed, { mcpBin, configPath, cacheDir }) : null;
    if (parsed && parsed.name === name) {
      updated.push(newLine);
      replaced = true;
    } else {
      updated.push(line);
    }
  }
  if (!replaced) updated.push(newLine);
  writeAuthorizedFileAtomic(file, updated, mode);
  return { name, scopes, scope: scopes.join(','), fingerprint: verified.fingerprint, line: newLine, replaced };
}

export function setReaderScope({ name, scope, file, mcpBin, configPath, cacheDir, from, runKeygen = true }) {
  validateReaderName(name);
  const scopes = parseScopes(scope);
  const lint = lintReadersFile(file, { mcpBin, configPath, cacheDir, runKeygen });
  if (!lint.ok) {
    throw new Error(`Existing file failed lint checks:\n${lint.errors.join('\n')}`);
  }
  const existing = lint.entries.find(e => e.name === name);
  if (!existing) throw new Error(`Reader "${name}" not found in ${file}.`);
  const effectiveFrom = from !== undefined ? from : existing.from;
  const newLine = buildAuthorizedLine({
    name,
    scopes,
    keyType: existing.keyType,
    keyData: existing.keyData,
    mcpBin,
    configPath,
    cacheDir,
    from: effectiveFrom
  });
  const { lines, mode } = loadRawLines(file);
  const updated = lines.map(line => {
    const trimmed = line.trim();
    const parsed = trimmed && !trimmed.startsWith('#') ? parseAuthorizedLine(trimmed, { mcpBin, configPath, cacheDir }) : null;
    return parsed && parsed.name === name ? newLine : line;
  });
  writeAuthorizedFileAtomic(file, updated, mode);
  return { name, scopes, scope: scopes.join(','), line: newLine };
}

export function revokeReader({ name, file, mcpBin, configPath, cacheDir, runKeygen = true }) {
  validateReaderName(name);
  const lint = lintReadersFile(file, { mcpBin, configPath, cacheDir, runKeygen });
  if (!lint.ok) {
    throw new Error(`Existing file failed lint checks:\n${lint.errors.join('\n')}`);
  }
  const existing = lint.entries.find(e => e.name === name);
  if (!existing) throw new Error(`Reader "${name}" not found in ${file}.`);
  const { lines, mode } = loadRawLines(file);
  const updated = lines.filter(line => {
    const trimmed = line.trim();
    const parsed = trimmed && !trimmed.startsWith('#') ? parseAuthorizedLine(trimmed, { mcpBin, configPath, cacheDir }) : null;
    return !(parsed && parsed.name === name);
  });
  writeAuthorizedFileAtomic(file, updated, mode);
  return { name, removed: true };
}

function parseReadersArgs(args) {
  const defaults = readAdminDefaults();
  const opts = {
    file: resolveDefaultFile(defaults),
    mcpBin: defaults.mcpBin || DEFAULT_MCP_BIN,
    configPath: defaults.configPath || DEFAULT_MCP_CONFIG,
    cacheDir: defaults.cacheDir || DEFAULT_CACHE_DIR,
    from: undefined,
    replace: false,
    scope: undefined,
    key: undefined,
    keyFile: undefined
  };
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const nextValue = () => {
      if (i + 1 >= args.length || args[i + 1].startsWith('--')) throw new Error(`${arg} requires a value`);
      return args[++i];
    };
    if (arg === '--file') opts.file = nextValue();
    else if (arg === '--mcp-bin') opts.mcpBin = nextValue();
    else if (arg === '--config') opts.configPath = nextValue();
    else if (arg === '--cache-dir') opts.cacheDir = nextValue();
    else if (arg === '--scope') opts.scope = nextValue();
    else if (arg === '--key') opts.key = nextValue();
    else if (arg === '--key-file') opts.keyFile = nextValue();
    else if (arg === '--from') opts.from = nextValue();
    else if (arg === '--replace') opts.replace = true;
    else if (arg.startsWith('-')) throw new Error(`Unknown readers option: ${arg}`);
    else positional.push(arg);
  }
  return { subcommand: positional[0], target: positional[1], positional, opts };
}

export async function runReaders(args) {
  const { subcommand, target, positional, opts } = parseReadersArgs(args);
  if (!subcommand || positional.length > 2) {
    throw new Error('Usage: figma-handoff readers <list|add|set-scope|revoke|lint> ...');
  }
  if (subcommand === 'list') {
    if (target) throw new Error('Usage: figma-handoff readers list [--file <path>]');
    const result = lintReadersFile(opts.file, opts);
    if (!result.entries.length) {
      console.log(`No readers configured in ${opts.file}.`);
    } else {
      for (const entry of result.entries) {
        const fromText = entry.from ? `  from=${entry.from}` : '';
        console.log(`${entry.name}  scope=${entry.scope}  ${entry.keyType}  ${entry.fingerprint || ''}${fromText}`);
      }
    }
    if (!result.ok) {
      for (const err of result.errors) console.error(`ERROR: ${err}`);
      process.exitCode = 1;
    }
    return;
  }
  if (subcommand === 'lint') {
    if (target) throw new Error('Usage: figma-handoff readers lint [--file <path>]');
    const result = lintReadersFile(opts.file, opts);
    if (!result.ok) {
      for (const err of result.errors) console.error(`ERROR: ${err}`);
      throw new Error(`Lint failed with ${result.errors.length} error(s) in ${opts.file}.`);
    }
    console.log(`OK: ${result.entries.length} reader key(s) verified in ${opts.file}.`);
    return;
  }
  if (subcommand === 'add') {
    if (!target || !opts.scope || (!opts.key && !opts.keyFile)) {
      throw new Error('Usage: figma-handoff readers add <name> --scope <all|project,...> (--key "<pubkey>" | --key-file <path>)');
    }
    const key = opts.keyFile ? readFileSync(opts.keyFile, 'utf8') : opts.key;
    const res = addReader({ ...opts, name: target, scope: opts.scope, key });
    console.log(`${res.replaced ? 'Updated' : 'Added'} reader "${res.name}" (scope: ${res.scope}, ${res.fingerprint}) in ${opts.file}.`);
    const readerUser = basename(opts.file) === 'authorized_keys' ? basename(dirname(dirname(opts.file))) : basename(opts.file);
    console.log(`\nTeammate can now verify and configure their client with:\n  figma-handoff connect --host <SERVER_HOST> --user ${readerUser}`);
    return;
  }
  if (subcommand === 'set-scope') {
    if (!target || !opts.scope) {
      throw new Error('Usage: figma-handoff readers set-scope <name> --scope <all|project,...>');
    }
    const res = setReaderScope({ ...opts, name: target, scope: opts.scope });
    console.log(`Updated scope for "${res.name}" to ${res.scope} in ${opts.file}.`);
    return;
  }
  if (subcommand === 'revoke') {
    if (!target) throw new Error('Usage: figma-handoff readers revoke <name>');
    revokeReader({ ...opts, name: target });
    console.log(`Revoked reader "${target}" from ${opts.file}.`);
    return;
  }
  throw new Error(`Unknown readers subcommand: ${subcommand}`);
}
