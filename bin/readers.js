import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { confirm, intro, isCancel, log, outro, select, text } from '@clack/prompts';

export const ALLOWED_KEY_TYPES = new Set([
  'ssh-ed25519',
  'ecdsa-sha2-nistp256',
  'sk-ssh-ed25519@openssh.com',
  'sk-ecdsa-sha2-nistp256@openssh.com',
  'ssh-rsa'
]);

const MEMBER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const DEVICE_NAME_RE = /^[a-z0-9][a-z0-9_.-]{0,31}$/;
const SCOPE_TOKEN_RE = /^[a-z0-9-]+$/;
const SAFE_PATH_RE = /^\/[a-zA-Z0-9._\/-]+$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,3}$/;
const FROM_CIDR_RE = /^[0-9a-fA-F.:,/]+$/;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const INVITE_TOKEN_RE = /^fhk1_([A-Za-z0-9_-]{43})_([A-Za-z0-9_-]{22})$/;
const LINE_RE = /^restrict,(?:from="([0-9a-fA-F.:,/]+)",)?command="([^"]+)" (ssh-ed25519|ecdsa-sha2-nistp256|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com|ssh-rsa) ([A-Za-z0-9+/]+={0,3}) fhk:([a-z0-9][a-z0-9_-]{0,31}(?:\/[a-z0-9][a-z0-9_.-]{0,31})?):(all|[a-z0-9-]+(?:,[a-z0-9-]+)*)$/;
const ENROLL_LINE_RE = /^restrict,(?:from="([0-9a-fA-F.:,/]+)",)?command="([^"]+)" (ssh-ed25519|ecdsa-sha2-nistp256|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com|ssh-rsa) ([A-Za-z0-9+/]+={0,3}) fhk-enroll:([a-z0-9][a-z0-9_-]{0,31})$/;

export const DEFAULT_READERS_ADMIN_CONFIG = '/etc/figma-handoff/readers.json';
export const DEFAULT_READERS_FILE = '/etc/ssh/authorized_keys.d/figma-reader';
export const FALLBACK_READERS_FILE = '/home/figma-reader/.ssh/authorized_keys';
export const DEFAULT_INVITES_FILE = '/etc/figma-handoff/invites.json';
export const DEFAULT_ENROLL_KEY_FILE = '/etc/figma-handoff/enroll.key';
export const DEFAULT_SUDOERS_FILE = '/etc/sudoers.d/figma-handoff-enroll';
export const DEFAULT_MCP_BIN = '/usr/local/bin/figma-handoff';
export const DEFAULT_MCP_CONFIG = '/etc/figma-handoff/mcp.json';
export const DEFAULT_CACHE_DIR = '/var/cache/figma-handoff-mcp/figma-reader';

export function parseReaderIdentifier(raw) {
  if (typeof raw !== 'string' || !raw) {
    throw new Error('Reader name must match [a-z0-9][a-z0-9_-]{0,31} (or <member>/<device>).');
  }
  const slashIdx = raw.indexOf('/');
  if (slashIdx < 0) {
    if (!MEMBER_NAME_RE.test(raw)) {
      throw new Error('Reader name must match [a-z0-9][a-z0-9_-]{0,31}.');
    }
    return { id: raw, member: raw, device: null };
  }
  const member = raw.slice(0, slashIdx);
  const device = raw.slice(slashIdx + 1);
  if (!MEMBER_NAME_RE.test(member) || !DEVICE_NAME_RE.test(device)) {
    throw new Error('Reader name must match <member> or <member>/<device> (lowercase letters, digits, -, _, .).');
  }
  return { id: `${member}/${device}`, member, device };
}

export function validateReaderName(name) {
  return parseReaderIdentifier(name).id;
}

export function sanitizeDeviceName(raw) {
  if (typeof raw !== 'string') return 'device';
  const cleaned = raw
    .trim()
    .replace(/\.local$/i, '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9_.-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[^a-z0-9]+|[-._]+$/g, '')
    .slice(0, 24)
    .replace(/[-._]+$/g, '');
  return DEVICE_NAME_RE.test(cleaned) ? cleaned : 'device';
}

export function parseMaxUses(value) {
  if (value === undefined || value === null || value === '') return 5;
  if (typeof value === 'string' && value.trim().toLowerCase() === 'unlimited') return null;
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1 || num > 1000) {
    throw new Error('Invalid --max-uses. Provide an integer between 1 and 1000, or "unlimited".');
  }
  return num;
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

function sshWireString(value) {
  const buf = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(buf.length, 0);
  return Buffer.concat([len, buf]);
}

export function deriveEd25519PublicKey(seed) {
  if (!Buffer.isBuffer(seed) || seed.length !== 32) {
    throw new Error('Ed25519 seed must be 32 bytes.');
  }
  const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
  const privKey = createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
  const pubKey = createPublicKey(privKey);
  const spki = pubKey.export({ format: 'der', type: 'spki' });
  const rawPub = spki.subarray(spki.length - 32);
  const keyType = 'ssh-ed25519';
  const pubBlob = Buffer.concat([sshWireString(keyType), sshWireString(rawPub)]);
  const keyData = pubBlob.toString('base64');
  return { rawPub, keyType, keyData, publicKey: `${keyType} ${keyData}` };
}

export function buildOpenSshEd25519PrivateKey(seed, comment = 'fhk-enroll') {
  const { rawPub, keyType, keyData } = deriveEd25519PublicKey(seed);
  const pubBlob = Buffer.from(keyData, 'base64');
  const check = randomBytes(4);
  const privSectionUnpadded = Buffer.concat([
    check,
    check,
    sshWireString(keyType),
    sshWireString(rawPub),
    sshWireString(Buffer.concat([seed, rawPub])),
    sshWireString(comment)
  ]);
  const padLen = (8 - (privSectionUnpadded.length % 8)) % 8;
  const pad = Buffer.from(Array.from({ length: padLen }, (_, i) => i + 1));
  const opensshBin = Buffer.concat([
    Buffer.from('openssh-key-v1\0', 'ascii'),
    sshWireString('none'),
    sshWireString('none'),
    sshWireString(Buffer.alloc(0)),
    Buffer.from([0, 0, 0, 1]),
    sshWireString(pubBlob),
    sshWireString(Buffer.concat([privSectionUnpadded, pad]))
  ]);
  const b64 = opensshBin.toString('base64').match(/.{1,70}/g).join('\n');
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${b64}\n-----END OPENSSH PRIVATE KEY-----\n`;
}

function sha256Hex(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function hashesMatch(expectedHex, actualHex) {
  if (typeof expectedHex !== 'string' || typeof actualHex !== 'string' || expectedHex.length !== actualHex.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(expectedHex, 'hex'), Buffer.from(actualHex, 'hex'));
}

export function formatInviteToken(seed, secret) {
  if (!Buffer.isBuffer(seed) || seed.length !== 32) throw new Error('Enroll seed must be 32 bytes.');
  const secretStr = Buffer.isBuffer(secret) ? secret.toString('base64url') : String(secret);
  return `fhk1_${seed.toString('base64url')}_${secretStr}`;
}

export function parseInviteToken(rawToken) {
  if (typeof rawToken !== 'string') throw new Error('Invite token must be a string.');
  const trimmed = rawToken.trim();
  const match = INVITE_TOKEN_RE.exec(trimmed);
  if (!match) {
    throw new Error('Invalid invite token format. Expected a token starting with "fhk1_".');
  }
  const seed = Buffer.from(match[1], 'base64url');
  if (seed.length !== 32) {
    throw new Error('Invalid invite token payload.');
  }
  const secret = match[2];
  return { version: 1, seed, secret, secretHash: sha256Hex(secret) };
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

export function buildEnrollCommand({ mcpBin = DEFAULT_MCP_BIN, useSudo = true } = {}) {
  if (typeof mcpBin !== 'string' || !SAFE_PATH_RE.test(mcpBin)) {
    throw new Error(`Invalid mcp-bin path "${mcpBin}". Must be an absolute path without spaces or shell characters.`);
  }
  return useSudo ? `sudo -n ${mcpBin} readers enroll-stdio` : `${mcpBin} readers enroll-stdio`;
}

export function buildEnrollLine({ id = 'default', keyType, keyData, mcpBin = DEFAULT_MCP_BIN, useSudo = true, from = null }) {
  if (!MEMBER_NAME_RE.test(id)) throw new Error('Enroll key id must match [a-z0-9][a-z0-9_-]{0,31}.');
  const cleanFrom = validateFromPattern(from);
  if (!ALLOWED_KEY_TYPES.has(keyType) || !BASE64_RE.test(keyData)) {
    throw new Error('Invalid key material.');
  }
  const cmd = buildEnrollCommand({ mcpBin, useSudo });
  const options = ['restrict', ...(cleanFrom ? [`from="${cleanFrom}"`] : []), `command="${cmd}"`];
  return `${options.join(',')} ${keyType} ${keyData} fhk-enroll:${id}`;
}

export function buildAuthorizedLine({ name, scopes, keyType, keyData, mcpBin = DEFAULT_MCP_BIN, configPath = DEFAULT_MCP_CONFIG, cacheDir = DEFAULT_CACHE_DIR, from = null }) {
  const { id } = parseReaderIdentifier(name);
  const cleanScopes = Array.isArray(scopes) ? scopes : parseScopes(scopes);
  const cleanFrom = validateFromPattern(from);
  if (!ALLOWED_KEY_TYPES.has(keyType) || !BASE64_RE.test(keyData)) {
    throw new Error('Invalid key material.');
  }
  const cmd = buildForcedCommand({ mcpBin, configPath, cacheDir, scopes: cleanScopes });
  const options = ['restrict', ...(cleanFrom ? [`from="${cleanFrom}"`] : []), `command="${cmd}"`];
  return `${options.join(',')} ${keyType} ${keyData} fhk:${id}:${cleanScopes.join(',')}`;
}

export function parseEnrollLine(line, { mcpBin = DEFAULT_MCP_BIN } = {}) {
  const match = ENROLL_LINE_RE.exec(line);
  if (!match) return null;
  const [, from, command, keyType, keyData, id] = match;
  const sudoCmd = buildEnrollCommand({ mcpBin, useSudo: true });
  const directCmd = buildEnrollCommand({ mcpBin, useSudo: false });
  if (command !== sudoCmd && command !== directCmd) return null;
  return {
    kind: 'enroll',
    id,
    name: id,
    from: from || null,
    command,
    keyType,
    keyData,
    rawLine: line
  };
}

export function parseAuthorizedLine(line, { mcpBin = DEFAULT_MCP_BIN, configPath = DEFAULT_MCP_CONFIG, cacheDir = DEFAULT_CACHE_DIR } = {}) {
  const match = LINE_RE.exec(line);
  if (!match) return null;
  const [, from, command, keyType, keyData, rawId, scopeStr] = match;
  const { id, member, device } = parseReaderIdentifier(rawId);
  const scopes = parseScopes(scopeStr);
  const expected = buildForcedCommand({ mcpBin, configPath, cacheDir, scopes });
  if (command !== expected) return null;
  return {
    kind: 'reader',
    id,
    name: id,
    member,
    device,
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
    return { ok: true, entries: [], enrollEntries: [], errors: [], warnings: [`File does not exist yet: ${filePath}`] };
  }
  const errors = [];
  const warnings = [];
  const entries = [];
  const enrollEntries = [];
  const st = statSync(filePath);
  if ((st.mode & 0o022) !== 0) {
    errors.push(`Unsafe file mode ${(st.mode & 0o777).toString(8)} on ${filePath} (must not be group/world writable).`);
  }
  const lines = readFileSync(filePath, 'utf8').split(/\r?\n/);
  const seenIds = new Set();
  const seenEnrollIds = new Set();
  const seenKeys = new Set();
  lines.forEach((raw, idx) => {
    const lineNo = idx + 1;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    if (raw !== trimmed) {
      errors.push(`Line ${lineNo}: unexpected leading/trailing whitespace.`);
      return;
    }
    const parsedReader = parseAuthorizedLine(trimmed, options);
    const parsedEnroll = parsedReader ? null : parseEnrollLine(trimmed, options);
    const parsed = parsedReader || parsedEnroll;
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
    if (seenKeys.has(parsed.keyData)) {
      errors.push(`Line ${lineNo} (${parsed.name}): duplicate SSH public key.`);
      return;
    }
    if (parsed.kind === 'enroll') {
      if (seenEnrollIds.has(parsed.id)) {
        errors.push(`Line ${lineNo}: duplicate enroll key id "${parsed.id}".`);
        return;
      }
      seenEnrollIds.add(parsed.id);
      seenKeys.add(parsed.keyData);
      enrollEntries.push(parsed);
      return;
    }
    if (seenIds.has(parsed.id)) {
      errors.push(`Line ${lineNo}: duplicate reader name "${parsed.id}".`);
      return;
    }
    seenIds.add(parsed.id);
    seenKeys.add(parsed.keyData);
    entries.push(parsed);
  });
  return { ok: errors.length === 0, entries, enrollEntries, errors, warnings };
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

function resolveDefaultInvitesFile(defaults) {
  if (process.env.FIGMA_INVITES_FILE) return process.env.FIGMA_INVITES_FILE;
  if (defaults.invitesFile) return defaults.invitesFile;
  return DEFAULT_INVITES_FILE;
}

function resolveDefaultEnrollKeyFile(defaults) {
  if (process.env.FIGMA_ENROLL_KEY_FILE) return process.env.FIGMA_ENROLL_KEY_FILE;
  if (defaults.enrollKeyFile) return defaults.enrollKeyFile;
  return DEFAULT_ENROLL_KEY_FILE;
}

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
}

function withFileLock(lockPath, fn, { timeoutMs = 4000, staleMs = 10000 } = {}) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      closeSync(fd);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          unlinkSync(lockPath);
          continue;
        }
      } catch { /* lock released concurrently */ }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for lock ${lockPath}.`);
      }
      sleepSync(25);
    }
  }
  try {
    return fn();
  } finally {
    try { unlinkSync(lockPath); } catch { /* ignore */ }
  }
}

function writeJsonAtomic(filePath, data, mode = 0o600) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode });
  renameSync(tmp, filePath);
}

function loadInvitesData(invitesFile) {
  if (!existsSync(invitesFile)) return { version: 1, invites: [] };
  const raw = JSON.parse(readFileSync(invitesFile, 'utf8'));
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.invites)) {
    throw new Error(`Invalid invites store format in ${invitesFile}.`);
  }
  return { version: 1, invites: raw.invites };
}

function readOrCreateEnrollSeed(enrollKeyFile) {
  if (existsSync(enrollKeyFile)) {
    const raw = readFileSync(enrollKeyFile, 'utf8').trim();
    const seed = Buffer.from(raw, 'base64url');
    if (seed.length !== 32) {
      throw new Error(`Invalid enroll key seed in ${enrollKeyFile}.`);
    }
    return { seed, created: false };
  }
  mkdirSync(dirname(enrollKeyFile), { recursive: true });
  const seed = randomBytes(32);
  const tmp = `${enrollKeyFile}.${process.pid}.tmp`;
  writeFileSync(tmp, seed.toString('base64url') + '\n', { mode: 0o600 });
  renameSync(tmp, enrollKeyFile);
  return { seed, created: true };
}

function resolveReaderUserFromFile(filePath) {
  if (basename(filePath) === 'authorized_keys') {
    return basename(dirname(dirname(filePath)));
  }
  return basename(filePath);
}

export function ensureEnrollSudoers({
  file = DEFAULT_READERS_FILE,
  mcpBin = DEFAULT_MCP_BIN,
  sudoersFile = DEFAULT_SUDOERS_FILE
} = {}) {
  if (typeof mcpBin !== 'string' || !SAFE_PATH_RE.test(mcpBin)) {
    throw new Error(`Invalid mcp-bin path "${mcpBin}".`);
  }
  const readerUser = resolveReaderUserFromFile(file);
  if (!USER_RE.test(readerUser)) {
    throw new Error(`Cannot derive valid Unix username from ${file}.`);
  }
  const content = [
    '# Managed by figma-handoff-kit: allow read-only SSH user to enroll devices with invite tokens',
    `${readerUser} ALL=(root) NOPASSWD: ${mcpBin} readers enroll-stdio`
  ].join('\n') + '\n';

  if (existsSync(sudoersFile) && readFileSync(sudoersFile, 'utf8') === content) {
    return { configured: true, changed: false, sudoersFile, readerUser };
  }

  mkdirSync(dirname(sudoersFile), { recursive: true });
  const tmp = `${sudoersFile}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode: 0o440 });
  try {
    try {
      execFileSync('visudo', ['-cf', tmp], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw new Error(`visudo rejected sudoers rule: ${(error.stderr || error.message).toString().trim()}`);
      }
    }
    renameSync(tmp, sudoersFile);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
  return { configured: true, changed: true, sudoersFile, readerUser };
}

export function ensureEnrollSetup({
  file = DEFAULT_READERS_FILE,
  enrollKeyFile = DEFAULT_ENROLL_KEY_FILE,
  mcpBin = DEFAULT_MCP_BIN,
  configPath = DEFAULT_MCP_CONFIG,
  cacheDir = DEFAULT_CACHE_DIR,
  sudoersFile = DEFAULT_SUDOERS_FILE,
  useSudo,
  configureSudoers = false,
  runKeygen = true
} = {}) {
  const effectiveUseSudo = useSudo !== undefined ? useSudo : file === DEFAULT_READERS_FILE;
  const { seed, created: createdKey } = readOrCreateEnrollSeed(enrollKeyFile);
  const { keyType, keyData, publicKey } = deriveEd25519PublicKey(seed);
  const enrollLine = buildEnrollLine({ id: 'default', keyType, keyData, mcpBin, useSudo: effectiveUseSudo });

  const lint = lintReadersFile(file, { mcpBin, configPath, cacheDir, runKeygen });
  if (!lint.ok) {
    throw new Error(`Existing file failed lint checks:\n${lint.errors.join('\n')}`);
  }
  const existingDefault = lint.enrollEntries.find(e => e.id === 'default');
  let addedAuthLine = false;
  if (!existingDefault || existingDefault.rawLine !== enrollLine) {
    const { lines, mode } = loadRawLines(file);
    const updated = [];
    let replaced = false;
    for (const line of lines) {
      const trimmed = line.trim();
      const parsedEnroll = trimmed && !trimmed.startsWith('#') ? parseEnrollLine(trimmed, { mcpBin }) : null;
      if (parsedEnroll && parsedEnroll.id === 'default') {
        updated.push(enrollLine);
        replaced = true;
      } else {
        updated.push(line);
      }
    }
    if (!replaced) updated.push(enrollLine);
    writeAuthorizedFileAtomic(file, updated, mode);
    addedAuthLine = true;
  }

  let sudoersResult = null;
  if (configureSudoers && effectiveUseSudo && existsSync(dirname(sudoersFile))) {
    sudoersResult = ensureEnrollSudoers({ file, mcpBin, sudoersFile });
  }

  return {
    seed,
    publicKey,
    enrollKeyFile,
    createdKey,
    addedAuthLine,
    useSudo: effectiveUseSudo,
    sudoers: sudoersResult
  };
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

export function addReader({ name, device, scope, key, file, mcpBin, configPath, cacheDir, from = null, replace = false, runKeygen = true }) {
  const combined = device && typeof name === 'string' && !name.includes('/') ? `${name}/${device}` : name;
  const parsedId = parseReaderIdentifier(combined);
  const scopes = parseScopes(scope);
  const verified = verifyPublicKey(key, { runKeygen });
  const newLine = buildAuthorizedLine({
    name: parsedId.id,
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
  const existingByName = lint.entries.find(e => e.id === parsedId.id);
  if (existingByName && !replace) {
    const hint = parsedId.device ? 'Use set-scope or --replace.' : 'Use set-scope, --device <name>, or --replace.';
    throw new Error(`Reader "${parsedId.id}" already exists (scope: ${existingByName.scope}). ${hint}`);
  }
  const existingByKey = [...lint.entries, ...lint.enrollEntries].find(e => e.keyData === verified.keyData && e.id !== parsedId.id);
  if (existingByKey) {
    throw new Error(`This SSH key is already assigned to reader "${existingByKey.id}".`);
  }

  const { lines, mode } = loadRawLines(file);
  const updated = [];
  let replaced = false;
  for (const line of lines) {
    const trimmed = line.trim();
    const parsed = trimmed && !trimmed.startsWith('#') ? parseAuthorizedLine(trimmed, { mcpBin, configPath, cacheDir }) : null;
    if (parsed && parsed.id === parsedId.id) {
      updated.push(newLine);
      replaced = true;
    } else {
      updated.push(line);
    }
  }
  if (!replaced) updated.push(newLine);
  writeAuthorizedFileAtomic(file, updated, mode);
  return { name: parsedId.id, id: parsedId.id, member: parsedId.member, device: parsedId.device, scopes, scope: scopes.join(','), fingerprint: verified.fingerprint, line: newLine, replaced };
}

export function setReaderScope({ name, scope, file, invitesFile, mcpBin, configPath, cacheDir, from, runKeygen = true }) {
  const target = parseReaderIdentifier(name);
  const scopes = parseScopes(scope);
  const lint = lintReadersFile(file, { mcpBin, configPath, cacheDir, runKeygen });
  if (!lint.ok) {
    throw new Error(`Existing file failed lint checks:\n${lint.errors.join('\n')}`);
  }
  const matchesTarget = entry => (target.device ? entry.id === target.id : entry.member === target.member);
  const matching = lint.entries.filter(matchesTarget);
  if (!matching.length) throw new Error(`Reader "${target.id}" not found in ${file}.`);

  const updatedLinesById = new Map();
  for (const existing of matching) {
    const effectiveFrom = from !== undefined ? from : existing.from;
    updatedLinesById.set(existing.id, buildAuthorizedLine({
      name: existing.id,
      scopes,
      keyType: existing.keyType,
      keyData: existing.keyData,
      mcpBin,
      configPath,
      cacheDir,
      from: effectiveFrom
    }));
  }

  const { lines, mode } = loadRawLines(file);
  const updated = lines.map(line => {
    const trimmed = line.trim();
    const parsed = trimmed && !trimmed.startsWith('#') ? parseAuthorizedLine(trimmed, { mcpBin, configPath, cacheDir }) : null;
    return parsed && updatedLinesById.has(parsed.id) ? updatedLinesById.get(parsed.id) : line;
  });
  writeAuthorizedFileAtomic(file, updated, mode);

  if (!target.device && invitesFile && existsSync(invitesFile)) {
    withFileLock(`${invitesFile}.lock`, () => {
      const store = loadInvitesData(invitesFile);
      let changed = false;
      for (const inv of store.invites) {
        if (inv.member === target.member && !inv.revokedAt) {
          inv.scopes = scopes;
          changed = true;
        }
      }
      if (changed) writeJsonAtomic(invitesFile, store, 0o600);
    });
  }

  const firstLine = updatedLinesById.get(matching[0].id);
  return { name: target.id, scopes, scope: scopes.join(','), updatedCount: matching.length, line: firstLine };
}

export function revokeReader({ name, file, invitesFile, mcpBin, configPath, cacheDir, runKeygen = true }) {
  const target = parseReaderIdentifier(name);
  const lint = lintReadersFile(file, { mcpBin, configPath, cacheDir, runKeygen });
  if (!lint.ok) {
    throw new Error(`Existing file failed lint checks:\n${lint.errors.join('\n')}`);
  }
  const matchesTarget = entry => (target.device ? entry.id === target.id : entry.member === target.member);
  const matching = lint.entries.filter(matchesTarget);
  if (!matching.length) throw new Error(`Reader "${target.id}" not found in ${file}.`);

  const removeIds = new Set(matching.map(e => e.id));
  const { lines, mode } = loadRawLines(file);
  const updated = lines.filter(line => {
    const trimmed = line.trim();
    const parsed = trimmed && !trimmed.startsWith('#') ? parseAuthorizedLine(trimmed, { mcpBin, configPath, cacheDir }) : null;
    return !(parsed && removeIds.has(parsed.id));
  });
  writeAuthorizedFileAtomic(file, updated, mode);

  if (!target.device && invitesFile && existsSync(invitesFile)) {
    withFileLock(`${invitesFile}.lock`, () => {
      const store = loadInvitesData(invitesFile);
      const now = new Date().toISOString();
      let changed = false;
      for (const inv of store.invites) {
        if (inv.member === target.member && !inv.revokedAt) {
          inv.revokedAt = now;
          changed = true;
        }
      }
      if (changed) writeJsonAtomic(invitesFile, store, 0o600);
    });
  }

  return { name: target.id, removed: true, removedCount: matching.length };
}

export function createInvite({
  member,
  scope = 'all',
  maxUses = 5,
  from = null,
  file = DEFAULT_READERS_FILE,
  invitesFile = DEFAULT_INVITES_FILE,
  enrollKeyFile = DEFAULT_ENROLL_KEY_FILE,
  mcpBin = DEFAULT_MCP_BIN,
  configPath = DEFAULT_MCP_CONFIG,
  cacheDir = DEFAULT_CACHE_DIR,
  sudoersFile = DEFAULT_SUDOERS_FILE,
  useSudo,
  configureSudoers = false,
  runKeygen = true
}) {
  const parsedMember = parseReaderIdentifier(member);
  if (parsedMember.device) {
    throw new Error('Invite must target a member name (without "/device").');
  }
  const scopes = parseScopes(scope);
  const cleanMaxUses = parseMaxUses(maxUses);
  const cleanFrom = validateFromPattern(from);

  const setup = ensureEnrollSetup({
    file,
    enrollKeyFile,
    mcpBin,
    configPath,
    cacheDir,
    sudoersFile,
    useSudo,
    configureSudoers,
    runKeygen
  });

  const secret = randomBytes(16).toString('base64url');
  const id = `inv_${randomBytes(4).toString('hex')}`;
  const record = {
    id,
    member: parsedMember.member,
    scopes,
    from: cleanFrom,
    secretHash: sha256Hex(secret),
    maxUses: cleanMaxUses,
    uses: 0,
    createdAt: new Date().toISOString(),
    revokedAt: null,
    devices: []
  };

  withFileLock(`${invitesFile}.lock`, () => {
    const store = loadInvitesData(invitesFile);
    store.invites.push(record);
    writeJsonAtomic(invitesFile, store, 0o600);
  });

  return {
    id,
    member: parsedMember.member,
    scopes,
    scope: scopes.join(','),
    from: cleanFrom,
    maxUses: cleanMaxUses,
    token: formatInviteToken(setup.seed, secret),
    invitesFile,
    setup
  };
}

export function listInvites({ invitesFile = DEFAULT_INVITES_FILE } = {}) {
  return loadInvitesData(invitesFile).invites.map(inv => ({
    id: inv.id,
    member: inv.member,
    scopes: inv.scopes,
    scope: Array.isArray(inv.scopes) ? inv.scopes.join(',') : '',
    from: inv.from || null,
    maxUses: inv.maxUses ?? null,
    uses: inv.uses || 0,
    createdAt: inv.createdAt,
    revokedAt: inv.revokedAt || null,
    devices: Array.isArray(inv.devices) ? inv.devices : []
  }));
}

export function revokeInvite({ target, invitesFile = DEFAULT_INVITES_FILE } = {}) {
  if (typeof target !== 'string' || !target.trim()) {
    throw new Error('Specify an invite ID (e.g. inv_1234abcd) or member name.');
  }
  const clean = target.trim();
  return withFileLock(`${invitesFile}.lock`, () => {
    const store = loadInvitesData(invitesFile);
    const now = new Date().toISOString();
    const matched = store.invites.filter(inv => !inv.revokedAt && (inv.id === clean || inv.member === clean));
    if (!matched.length) {
      throw new Error(`No active invite matching "${clean}" found in ${invitesFile}.`);
    }
    for (const inv of matched) inv.revokedAt = now;
    writeJsonAtomic(invitesFile, store, 0o600);
    return { target: clean, revokedCount: matched.length, ids: matched.map(i => i.id) };
  });
}

function pickUniqueDeviceName(existingEntries, member, desiredDevice) {
  const base = sanitizeDeviceName(desiredDevice || 'device');
  const existingIds = new Set(existingEntries.map(e => e.id));
  if (!existingIds.has(`${member}/${base}`)) return base;
  for (let n = 2; n <= 999; n++) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, 32 - suffix.length)}${suffix}`;
    if (!existingIds.has(`${member}/${candidate}`)) return candidate;
  }
  throw new Error(`Too many devices registered for member "${member}".`);
}

export function enrollWithToken({
  secret,
  publicKey,
  device = 'device',
  file = DEFAULT_READERS_FILE,
  invitesFile = DEFAULT_INVITES_FILE,
  mcpBin = DEFAULT_MCP_BIN,
  configPath = DEFAULT_MCP_CONFIG,
  cacheDir = DEFAULT_CACHE_DIR,
  runKeygen = true
}) {
  if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(secret.trim())) {
    throw new Error('Invalid invite secret.');
  }
  const secretHash = sha256Hex(secret.trim());
  const verified = verifyPublicKey(publicKey, { runKeygen });

  return withFileLock(`${invitesFile}.lock`, () => {
    const store = loadInvitesData(invitesFile);
    const inv = store.invites.find(item => hashesMatch(item.secretHash, secretHash));
    if (!inv) {
      throw new Error('Invalid invite token.');
    }
    if (inv.revokedAt) {
      throw new Error('Invite token has been revoked. Ask your team admin for a new token.');
    }

    const lint = lintReadersFile(file, { mcpBin, configPath, cacheDir, runKeygen });
    if (!lint.ok) {
      throw new Error(`Server authorized_keys file failed lint checks:\n${lint.errors.join('\n')}`);
    }

    if (lint.enrollEntries.some(e => e.keyData === verified.keyData)) {
      throw new Error('Cannot enroll the server bootstrap key as a reader key.');
    }

    const existingByKey = lint.entries.find(e => e.keyData === verified.keyData);
    if (existingByKey) {
      if (existingByKey.member !== inv.member) {
        throw new Error(`This SSH key is already assigned to another member ("${existingByKey.member}").`);
      }
      return {
        ok: true,
        alreadyEnrolled: true,
        id: existingByKey.id,
        member: existingByKey.member,
        device: existingByKey.device,
        scopes: existingByKey.scopes,
        uses: inv.uses || 0,
        maxUses: inv.maxUses ?? null,
        fingerprint: existingByKey.fingerprint || verified.fingerprint
      };
    }

    if (inv.maxUses !== null && inv.maxUses !== undefined && (inv.uses || 0) >= inv.maxUses) {
      throw new Error(`Invite token has reached its maximum uses (${inv.uses}/${inv.maxUses}). Ask your team admin for a new token.`);
    }

    const chosenDevice = pickUniqueDeviceName(lint.entries, inv.member, device);
    const readerId = `${inv.member}/${chosenDevice}`;
    const newLine = buildAuthorizedLine({
      name: readerId,
      scopes: inv.scopes,
      keyType: verified.keyType,
      keyData: verified.keyData,
      mcpBin,
      configPath,
      cacheDir,
      from: inv.from || null
    });

    const { lines, mode } = loadRawLines(file);
    lines.push(newLine);
    writeAuthorizedFileAtomic(file, lines, mode);

    inv.uses = (inv.uses || 0) + 1;
    if (!Array.isArray(inv.devices)) inv.devices = [];
    inv.devices.push({
      id: readerId,
      device: chosenDevice,
      fingerprint: verified.fingerprint,
      enrolledAt: new Date().toISOString()
    });
    writeJsonAtomic(invitesFile, store, 0o600);

    return {
      ok: true,
      alreadyEnrolled: false,
      id: readerId,
      member: inv.member,
      device: chosenDevice,
      scopes: inv.scopes,
      uses: inv.uses,
      maxUses: inv.maxUses ?? null,
      fingerprint: verified.fingerprint
    };
  });
}

function readStdinLimited(maxBytes = 16384) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    process.stdin.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Enrollment request payload too large.'));
        process.stdin.destroy();
        return;
      }
      chunks.push(chunk);
    });
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

function parseReadersArgs(args) {
  const defaults = readAdminDefaults();
  const opts = {
    file: resolveDefaultFile(defaults),
    invitesFile: resolveDefaultInvitesFile(defaults),
    enrollKeyFile: resolveDefaultEnrollKeyFile(defaults),
    mcpBin: defaults.mcpBin || DEFAULT_MCP_BIN,
    configPath: defaults.configPath || DEFAULT_MCP_CONFIG,
    cacheDir: defaults.cacheDir || DEFAULT_CACHE_DIR,
    host: defaults.host || undefined,
    port: defaults.port || undefined,
    from: undefined,
    replace: false,
    scope: undefined,
    key: undefined,
    keyFile: undefined,
    device: undefined,
    maxUses: undefined,
    useSudo: defaults.useSudo
  };
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const nextValue = () => {
      if (i + 1 >= args.length || args[i + 1].startsWith('--')) throw new Error(`${arg} requires a value`);
      return args[++i];
    };
    if (arg === '--file') opts.file = nextValue();
    else if (arg === '--invites' || arg === '--invites-file') opts.invitesFile = nextValue();
    else if (arg === '--enroll-key') opts.enrollKeyFile = nextValue();
    else if (arg === '--mcp-bin') opts.mcpBin = nextValue();
    else if (arg === '--config') opts.configPath = nextValue();
    else if (arg === '--cache-dir') opts.cacheDir = nextValue();
    else if (arg === '--scope') opts.scope = nextValue();
    else if (arg === '--key') opts.key = nextValue();
    else if (arg === '--key-file') opts.keyFile = nextValue();
    else if (arg === '--device') opts.device = nextValue();
    else if (arg === '--max-uses') opts.maxUses = nextValue();
    else if (arg === '--from') opts.from = nextValue();
    else if (arg === '--replace') opts.replace = true;
    else if (arg === '--no-sudo') opts.useSudo = false;
    else if (arg.startsWith('-')) throw new Error(`Unknown readers option: ${arg}`);
    else positional.push(arg);
  }
  return { subcommand: positional[0], target: positional[1], positional, opts };
}

export function readConfiguredProjectNames(configPath) {
  if (!configPath || !existsSync(configPath)) return [];
  try {
    const raw = JSON.parse(readFileSync(configPath, 'utf8'));
    if (Array.isArray(raw?.projects)) {
      return raw.projects.map(p => p?.name).filter(n => typeof n === 'string' && SCOPE_TOKEN_RE.test(n));
    }
    if (raw?.projects && typeof raw.projects === 'object') {
      return Object.keys(raw.projects).filter(n => SCOPE_TOKEN_RE.test(n));
    }
  } catch { /* ignore unreadable config when building prompt choices */ }
  return [];
}

function answer(value) {
  if (isCancel(value)) throw new Error('Cancelled.');
  return value;
}

async function promptScope(configPath) {
  const projects = readConfiguredProjectNames(configPath);
  const choice = answer(await select({
    message: 'Project access scope',
    options: [
      { value: 'all', label: 'all (all current & future projects)', hint: 'recommended' },
      ...projects.map(name => ({ value: name, label: `${name} only` })),
      { value: '__custom__', label: 'Custom (comma-separated projects)' }
    ]
  }));
  if (choice !== '__custom__') return choice;
  return answer(await text({
    message: 'Project scopes (comma-separated, e.g. web,mobile)',
    placeholder: projects.join(',') || 'web,mobile',
    validate: value => {
      try { parseScopes(value); } catch (e) { return e.message; }
    }
  }));
}

async function promptExistingReader(opts, message) {
  const lint = lintReadersFile(opts.file, opts);
  if (!lint.ok) throw new Error(`Existing file failed lint checks:\n${lint.errors.join('\n')}`);
  if (!lint.entries.length) throw new Error(`No readers configured in ${opts.file}.`);
  const byMember = new Map();
  for (const entry of lint.entries) {
    if (!byMember.has(entry.member)) byMember.set(entry.member, []);
    byMember.get(entry.member).push(entry);
  }
  const options = [];
  for (const [member, entries] of byMember.entries()) {
    if (entries.length > 1) {
      const scopes = [...new Set(entries.map(e => e.scope))].join(' | ');
      options.push({
        value: member,
        label: `${member} (all ${entries.length} devices)`,
        hint: `scope=${scopes}`
      });
    }
    for (const entry of entries) {
      options.push({
        value: entry.id,
        label: entry.id,
        hint: `scope=${entry.scope}  ${entry.fingerprint || ''}`
      });
    }
  }
  return answer(await select({ message, options }));
}

function checkNodeInSudoPath(mcpBin) {
  try {
    const firstLine = existsSync(mcpBin) ? readFileSync(mcpBin, 'utf8').split('\n')[0] : '';
    if (firstLine.includes('env node') && !existsSync('/usr/bin/node') && !existsSync('/usr/local/bin/node')) {
      return `Note: ${mcpBin} uses "#!/usr/bin/env node", and neither /usr/bin/node nor /usr/local/bin/node exists. sudo resets PATH via secure_path — link node into /usr/local/bin/node if enroll-stdio fails under sudo.`;
    }
  } catch { /* ignore */ }
  return null;
}

export async function runReaders(args) {
  const { subcommand: initialSub, target: initialTarget, positional, opts } = parseReadersArgs(args);
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (positional.length > 2 || (!initialSub && !interactive)) {
    throw new Error('Usage: figma-handoff readers <list|add|invite|invites|revoke-invite|set-scope|revoke|lint|setup-enroll> ...');
  }

  let subcommand = initialSub;
  let target = initialTarget;
  let startedUi = false;
  if (!subcommand) {
    startedUi = true;
    intro('Figma Handoff Kit · Reader Key Manager');
    subcommand = answer(await select({
      message: 'What would you like to do?',
      options: [
        { value: 'invite', label: 'Create multi-device invite token for teammate (recommended)' },
        { value: 'invites', label: 'List invite tokens' },
        { value: 'add', label: 'Add / approve teammate SSH key manually' },
        { value: 'list', label: 'List configured readers' },
        { value: 'set-scope', label: 'Change reader project scope' },
        { value: 'revoke', label: 'Revoke teammate or device access' },
        { value: 'revoke-invite', label: 'Revoke an invite token' },
        { value: 'lint', label: 'Verify authorized keys file (lint)' }
      ]
    }));
  }

  if (subcommand === 'enroll-stdio') {
    if (target) throw new Error('Usage: figma-handoff readers enroll-stdio');
    try {
      const raw = await readStdinLimited(16384);
      const payload = JSON.parse(raw || '{}');
      const res = enrollWithToken({
        secret: payload?.secret,
        publicKey: payload?.publicKey,
        device: payload?.device,
        file: opts.file,
        invitesFile: opts.invitesFile,
        mcpBin: opts.mcpBin,
        configPath: opts.configPath,
        cacheDir: opts.cacheDir
      });
      console.log(JSON.stringify(res));
    } catch (error) {
      console.log(JSON.stringify({ ok: false, error: error.message }));
      process.exitCode = 1;
    }
    return;
  }

  if (subcommand === 'setup-enroll') {
    if (target) throw new Error('Usage: figma-handoff readers setup-enroll');
    const configureSudoers = process.getuid?.() === 0;
    const res = ensureEnrollSetup({
      file: opts.file,
      enrollKeyFile: opts.enrollKeyFile,
      mcpBin: opts.mcpBin,
      configPath: opts.configPath,
      cacheDir: opts.cacheDir,
      useSudo: opts.useSudo,
      configureSudoers
    });
    const parts = [
      `Enroll key: ${res.enrollKeyFile}${res.createdKey ? ' (created)' : ''}`,
      `Authorized file: ${opts.file}${res.addedAuthLine ? ' (updated)' : ''}`
    ];
    if (res.sudoers) {
      parts.push(`Sudoers: ${res.sudoers.sudoersFile}${res.sudoers.changed ? ' (updated)' : ''}`);
    } else if (res.useSudo && !configureSudoers) {
      parts.push(`Note: run with sudo as root to configure ${DEFAULT_SUDOERS_FILE} automatically.`);
    }
    const nodeWarn = res.useSudo ? checkNodeInSudoPath(opts.mcpBin) : null;
    if (nodeWarn) parts.push(nodeWarn);
    const msg = parts.join('\n');
    if (startedUi) outro(msg);
    else console.log(msg);
    return;
  }

  if (subcommand === 'list') {
    if (target) throw new Error('Usage: figma-handoff readers list [--file <path>]');
    const result = lintReadersFile(opts.file, opts);
    if (!result.entries.length) {
      if (startedUi) log.info(`No readers configured in ${opts.file}.`);
      else console.log(`No readers configured in ${opts.file}.`);
    } else {
      for (const entry of result.entries) {
        const fromText = entry.from ? `  from=${entry.from}` : '';
        const line = `${entry.id}  scope=${entry.scope}  ${entry.keyType}  ${entry.fingerprint || ''}${fromText}`;
        if (startedUi) log.info(line);
        else console.log(line);
      }
    }
    if (result.enrollEntries.length && !startedUi) {
      console.log(`(${result.enrollEntries.length} enroll key enabled in ${opts.file})`);
    }
    if (!result.ok) {
      for (const err of result.errors) console.error(`ERROR: ${err}`);
      process.exitCode = 1;
    } else if (startedUi) {
      outro(`${result.entries.length} reader key(s) in ${opts.file}`);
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
    const enrollNote = result.enrollEntries.length ? ` (+${result.enrollEntries.length} enroll key)` : '';
    const msg = `OK: ${result.entries.length} reader key(s)${enrollNote} verified in ${opts.file}.`;
    if (startedUi) outro(msg);
    else console.log(msg);
    return;
  }
  if (subcommand === 'invite') {
    let member = target;
    let scope = opts.scope;
    let maxUses = opts.maxUses;
    if (!member || !scope) {
      if (!interactive) {
        throw new Error('Usage: figma-handoff readers invite <member> --scope <all|project,...> [--max-uses <N|unlimited>]');
      }
      if (!startedUi) {
        startedUi = true;
        intro('Figma Handoff Kit · Create Multi-Device Invite');
      }
      if (!member) {
        member = answer(await text({
          message: 'Member name (lowercase, e.g. alice)',
          placeholder: 'alice',
          validate: value => {
            try {
              const p = parseReaderIdentifier(value);
              if (p.device) return 'Enter member name only (without "/device").';
            } catch (e) { return e.message; }
          }
        }));
      }
      if (!scope) scope = await promptScope(opts.configPath);
      if (maxUses === undefined) {
        maxUses = answer(await text({
          message: 'Max devices for this invite token (integer or "unlimited")',
          defaultValue: '5',
          placeholder: '5',
          validate: value => {
            try { parseMaxUses(value); } catch (e) { return e.message; }
          }
        }));
      }
    }

    const configureSudoers = process.getuid?.() === 0;
    const res = createInvite({
      member,
      scope,
      maxUses,
      from: opts.from,
      file: opts.file,
      invitesFile: opts.invitesFile,
      enrollKeyFile: opts.enrollKeyFile,
      mcpBin: opts.mcpBin,
      configPath: opts.configPath,
      cacheDir: opts.cacheDir,
      useSudo: opts.useSudo,
      configureSudoers
    });
    const readerUser = resolveReaderUserFromFile(opts.file);
    const hostArg = opts.host || '<SERVER_HOST>';
    const portPart = opts.port ? ` --port ${opts.port}` : ' --port <PORT>';
    const userPart = readerUser !== 'figma-reader' ? ` --user ${readerUser}` : '';
    const connectCmd = `npx --yes --package=figma-handoff-kit@latest figma-handoff connect --host ${hostArg}${portPart}${userPart} --token ${res.token}`;
    const usesText = res.maxUses === null ? 'unlimited' : String(res.maxUses);
    const nodeWarn = res.setup.useSudo ? checkNodeInSudoPath(opts.mcpBin) : null;

    if (startedUi) {
      log.success(`Invite ${res.id} created for "${res.member}" (scope: ${res.scope}, max-uses: ${usesText})`);
      if (nodeWarn) log.warn(nodeWarn);
      console.log(`\nToken:\n${res.token}\n\nSend this command to ${res.member} (works on any device/VPS up to ${usesText} devices):\n  ${connectCmd}\n`);
      outro('Invite saved.');
    } else {
      console.log(`Created invite ${res.id} for "${res.member}" (scope: ${res.scope}, max-uses: ${usesText}).`);
      if (nodeWarn) console.warn(`WARNING: ${nodeWarn}`);
      console.log(`\nToken:\n${res.token}`);
      console.log(`\nTeammate can connect on any device/VPS with:\n  ${connectCmd}`);
    }
    return;
  }
  if (subcommand === 'invites') {
    if (target) throw new Error('Usage: figma-handoff readers invites [--invites <path>]');
    const invites = listInvites({ invitesFile: opts.invitesFile });
    if (!invites.length) {
      const msg = `No invites found in ${opts.invitesFile}.`;
      if (startedUi) outro(msg);
      else console.log(msg);
      return;
    }
    for (const inv of invites) {
      const maxStr = inv.maxUses === null ? 'unlimited' : String(inv.maxUses);
      const status = inv.revokedAt ? 'revoked' : (inv.maxUses !== null && inv.uses >= inv.maxUses ? 'exhausted' : 'active');
      const devList = inv.devices.length ? `  devices=[${inv.devices.map(d => d.id).join(', ')}]` : '';
      const line = `${inv.id}  member=${inv.member}  scope=${inv.scope}  uses=${inv.uses}/${maxStr}  status=${status}${devList}`;
      if (startedUi) log.info(line);
      else console.log(line);
    }
    if (startedUi) outro(`${invites.length} invite(s) in ${opts.invitesFile}`);
    return;
  }
  if (subcommand === 'revoke-invite') {
    let inviteTarget = target;
    if (!inviteTarget) {
      if (!interactive) throw new Error('Usage: figma-handoff readers revoke-invite <invite-id|member>');
      const active = listInvites({ invitesFile: opts.invitesFile }).filter(i => !i.revokedAt);
      if (!active.length) throw new Error(`No active invites found in ${opts.invitesFile}.`);
      if (!startedUi) {
        startedUi = true;
        intro('Figma Handoff Kit · Revoke Invite');
      }
      inviteTarget = answer(await select({
        message: 'Select invite to revoke',
        options: active.map(i => ({
          value: i.id,
          label: `${i.id} (${i.member})`,
          hint: `scope=${i.scope}  uses=${i.uses}/${i.maxUses ?? 'unlimited'}`
        }))
      }));
    }
    const res = revokeInvite({ target: inviteTarget, invitesFile: opts.invitesFile });
    const msg = `Revoked ${res.revokedCount} invite(s): ${res.ids.join(', ')}.`;
    if (startedUi) outro(msg);
    else console.log(msg);
    return;
  }
  if (subcommand === 'add') {
    let name = target;
    let scope = opts.scope;
    let replace = opts.replace;
    let key = opts.keyFile ? readFileSync(opts.keyFile, 'utf8') : opts.key;

    if (!name || !scope || !key) {
      if (!interactive) {
        throw new Error('Usage: figma-handoff readers add <name> --scope <all|project,...> (--key "<pubkey>" | --key-file <path>)');
      }
      if (!startedUi) {
        startedUi = true;
        intro('Figma Handoff Kit · Approve Teammate Key');
      }
      if (!name) {
        name = answer(await text({
          message: 'Teammate or device name (e.g. alice or alice/laptop)',
          placeholder: 'alice',
          validate: value => {
            try { validateReaderName(value); } catch (e) { return e.message; }
          }
        }));
      } else {
        validateReaderName(name);
      }
      const combined = opts.device && !name.includes('/') ? `${name}/${opts.device}` : name;
      const existing = lintReadersFile(opts.file, opts).entries.find(e => e.id === combined);
      if (existing && !replace) {
        replace = answer(await confirm({
          message: `Reader "${combined}" already exists (scope: ${existing.scope}). Replace their SSH key?`,
          initialValue: false
        }));
        if (!replace) throw new Error(`Reader "${combined}" was left unchanged.`);
      }
      if (!scope) scope = await promptScope(opts.configPath);
      if (!key) {
        key = answer(await text({
          message: 'Paste teammate SSH public key (ssh-ed25519 ...)',
          placeholder: 'ssh-ed25519 AAAA...',
          validate: value => {
            try { verifyPublicKey(value, { runKeygen: false }); } catch (e) { return e.message; }
          }
        }));
      }
    }

    const res = addReader({ ...opts, name, scope, key, replace });
    const summary = `${res.replaced ? 'Updated' : 'Added'} reader "${res.name}" (scope: ${res.scope}, ${res.fingerprint})`;
    if (startedUi) {
      log.success(summary);
      outro(`Tell ${res.name} to re-run their figma-handoff connect command.`);
    } else {
      console.log(`${summary} in ${opts.file}.`);
      const readerUser = resolveReaderUserFromFile(opts.file);
      console.log(`\nTeammate can now verify and configure their client with:\n  figma-handoff connect --host <SERVER_HOST> --user ${readerUser}`);
    }
    return;
  }
  if (subcommand === 'set-scope') {
    let name = target;
    let scope = opts.scope;
    if (!name || !scope) {
      if (!interactive) throw new Error('Usage: figma-handoff readers set-scope <name> --scope <all|project,...>');
      if (!startedUi) {
        startedUi = true;
        intro('Figma Handoff Kit · Update Reader Scope');
      }
      if (!name) name = await promptExistingReader(opts, 'Select teammate or device to update');
      if (!scope) scope = await promptScope(opts.configPath);
    }
    const res = setReaderScope({ ...opts, name, scope });
    const countNote = res.updatedCount > 1 ? ` (${res.updatedCount} devices)` : '';
    const msg = `Updated scope for "${res.name}"${countNote} to ${res.scope} in ${opts.file}.`;
    if (startedUi) outro(msg);
    else console.log(msg);
    return;
  }
  if (subcommand === 'revoke') {
    let name = target;
    if (!name) {
      if (!interactive) throw new Error('Usage: figma-handoff readers revoke <name>');
      if (!startedUi) {
        startedUi = true;
        intro('Figma Handoff Kit · Revoke Reader');
      }
      name = await promptExistingReader(opts, 'Select teammate or device to revoke');
      const ok = answer(await confirm({
        message: `Revoke read-only access for "${name}"?`,
        initialValue: false
      }));
      if (!ok) throw new Error('Cancelled; no key was removed.');
    }
    const res = revokeReader({ ...opts, name });
    const countNote = res.removedCount > 1 ? ` (${res.removedCount} devices)` : '';
    const msg = `Revoked reader "${name}"${countNote} from ${opts.file}.`;
    if (startedUi) outro(msg);
    else console.log(msg);
    return;
  }
  throw new Error(`Unknown readers subcommand: ${subcommand}`);
}
