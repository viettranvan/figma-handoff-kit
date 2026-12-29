import { staleContext } from './sync-retry.js';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { select, text, isCancel } from '@clack/prompts';
import { readBridgeToken, registerProject, registryFile } from './projects.js';
const execute = promisify(execFile);
const FIGMA_LINUX_BIN = process.env.FIGMA_LINUX_BIN || '/opt/figma-linux-next/figma-linux-next';
const DEFAULT_CDP_PORT = Number(process.env.FIGMA_CDP_PORT || 9222);

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function detectLinuxGuiEnv() {
  const env = { ...process.env };
  if (!env.DISPLAY) env.DISPLAY = ':1';
  if (!env.XAUTHORITY) {
    const xauth = join(homedir(), '.Xauthority');
    if (existsSync(xauth)) env.XAUTHORITY = xauth;
  }
  if (!env.DBUS_SESSION_BUS_ADDRESS || env.DBUS_SESSION_BUS_ADDRESS.includes('/run/user/')) {
    try {
      const uid = typeof process.getuid === 'function' ? process.getuid() : '';
      if (uid !== '') env.DBUS_SESSION_BUS_ADDRESS ||= `unix:path=/run/user/${uid}/bus`;
    } catch {}
  }
  return env;
}

export async function listCdpTargets(port = DEFAULT_CDP_PORT) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function cdpSession(wsUrl, signal) {
  signal?.throwIfAborted();
  const ws = new WebSocket(wsUrl);
  signal?.addEventListener('abort', () => ws.close(), { once: true });
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = ws.onclose = () => rej(new Error('CDP WebSocket connection failed.'));
  });
  let id = 1;
  const send = (method, params = {}) => new Promise((res, rej) => {
    const reqId = id++;
    const onMsg = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id === reqId) {
        ws.removeEventListener('message', onMsg);
        ws.removeEventListener('close', onClose);
        msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
      }
    };
    const onClose = () => rej(new Error('CDP connection closed.'));
    ws.addEventListener('close', onClose, { once: true });
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify({ id: reqId, method, params }));
  });
  return { send, close: () => { try { ws.close(); } catch {} } };
}

function flattenFrames(node, out = []) {
  if (node?.frame) out.push(node.frame);
  for (const child of node?.childFrames || []) flattenFrames(child, out);
  return out;
}

async function findPluginAllowSyncFrame(send) {
  const tree = await send('Page.getFrameTree');
  const frames = flattenFrames(tree.frameTree);
  const hasPluginIframe = frames.some(f => f.name === 'Shim Plugin Iframe' || (f.url && f.url.includes('plugin-sandbox')));
  if (!hasPluginIframe) return null;
  for (const f of frames) {
    if (!f.url || !f.url.startsWith('data:')) continue;
    const ctx = await send('Page.createIsolatedWorld', { frameId: f.id, worldName: 'handoff-sync' }).catch(() => null);
    if (!ctx) continue;
    const probe = await send('Runtime.evaluate', {
      contextId: ctx.executionContextId,
      expression: '(() => { const el = document.getElementById("allow-sync"); return el ? { checked: el.checked, disabled: el.disabled, cliState: document.getElementById("cli-state")?.textContent || "" } : null; })()',
      returnByValue: true
    }).catch(() => null);
    if (probe?.result?.value) return { contextId: ctx.executionContextId, ...probe.result.value };
  }
  return null;
}

function figmaLinuxSettingsPath() {
  return join(homedir(), '.config', 'figma-linux-next', 'settings.json');
}

function accountsFilePath() {
  return join(dirname(process.env.FIGMA_EXPORT_REGISTRY || registryFile), 'accounts.json');
}

function readAccounts() {
  const map = new Map();
  const file = accountsFilePath();
  if (existsSync(file)) {
    try {
      const list = JSON.parse(readFileSync(file, 'utf8'));
      for (const item of Array.isArray(list) ? list : []) {
        if (item?.userId) map.set(String(item.userId), { userId: String(item.userId), label: String(item.label || item.userId) });
      }
    } catch {}
  }
  const settingsFile = figmaLinuxSettingsPath();
  if (existsSync(settingsFile)) {
    try {
      const settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
      if (settings?.userId && !map.has(String(settings.userId))) {
        map.set(String(settings.userId), { userId: String(settings.userId), label: `Active Figma user (${settings.userId})` });
      }
    } catch {}
  }
  return [...map.values()];
}

function saveAccount(userId, label) {
  const id = String(userId).trim();
  if (!id) return;
  const list = readAccounts().filter(a => a.userId !== id);
  list.push({ userId: id, label: String(label || id).trim() });
  const file = accountsFilePath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(list, null, 2) + '\n');
}

export function withFigmaUser(input, userId) {
  if (!userId) return input;
  const url = new URL(input);
  url.searchParams.set('fuid', String(userId));
  return url.toString();
}

function setFigmaLinuxUserId(userId) {
  if (!userId) return;
  const file = figmaLinuxSettingsPath();
  if (!existsSync(file)) return;
  try {
    const id = String(userId);
    const data = JSON.parse(readFileSync(file, 'utf8'));
    let changed = String(data.userId || '') !== id;
    data.userId = id;
    for (const win of Object.values(data.app?.windowsState || {})) {
      if (win && String(win.userId || '') !== id) {
        win.userId = id;
        changed = true;
      }
      for (const tab of win?.tabs || []) {
        if (tab?.url && tab.url.includes('fuid=')) {
          tab.url = withFigmaUser(tab.url, id);
          changed = true;
        }
      }
    }
    if (changed) writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
  } catch {}
}

export async function configureFigmaAccount(project, supplied, { forceSelect = false, persist = true } = {}) {
  const save = value => persist ? registerProject(value) : value;
  const accounts = readAccounts();
  if (supplied) {
    const query = String(supplied).trim().toLowerCase();
    const matched = accounts.find(a => a.userId === supplied.trim() || a.label.toLowerCase().includes(query));
    if (matched) {
      return save({ ...project, figmaUserId: matched.userId, figmaAccount: matched.label });
    }
    if (/^\d+$/.test(supplied.trim())) {
      saveAccount(supplied.trim(), supplied.trim());
      return save({ ...project, figmaUserId: supplied.trim(), figmaAccount: supplied.trim() });
    }
    throw new Error(`Unknown Figma account "${supplied}". Pass a numeric userId or configure it interactively.`);
  }
  if (!forceSelect && project.figmaUserId) return project;
  if (!process.stdin.isTTY || !process.stdout.isTTY) return project;
  if (!forceSelect && accounts.length <= 1 && !project.figmaUserId) return project;

  const choice = await select({
    message: 'Choose Figma account for this project',
    options: [
      ...accounts.map(a => ({ value: a.userId, label: a.label, hint: `userId: ${a.userId}` })),
      { value: '__other__', label: 'Enter another Figma userId' },
      { value: '__default__', label: 'Use currently active Figma account' }
    ]
  });
  if (isCancel(choice)) throw new Error('Cancelled.');
  if (choice === '__default__') {
    const { figmaUserId: _, figmaAccount: __, ...rest } = project;
    return save(rest);
  }
  if (choice === '__other__') {
    const id = await text({ message: 'Figma userId (fuid)', validate: v => /^\d+$/.test(String(v || '').trim()) ? undefined : 'Enter a numeric Figma userId.' });
    if (isCancel(id)) throw new Error('Cancelled.');
    const label = await text({ message: 'Account label / email', placeholder: id.trim() });
    if (isCancel(label)) throw new Error('Cancelled.');
    const cleanId = id.trim();
    const cleanLabel = (label || cleanId).trim();
    saveAccount(cleanId, cleanLabel);
    return save({ ...project, figmaUserId: cleanId, figmaAccount: cleanLabel });
  }
  const picked = accounts.find(a => a.userId === choice);
  return save({ ...project, figmaUserId: choice, figmaAccount: picked?.label || choice });
}

export async function launchPluginViaCdp(send, {
  findPlugin = findPluginAllowSyncFrame,
  wait = sleep,
  initialDelayMs = 0,
  retryDelaysMs = [2500, 4000, 6000, 8000],
  escapeDelayMs = 300,
  actionDelayMs = 1500,
  detectTimeoutMs = 20000,
  pollIntervalMs = 500
} = {}) {
  let pluginFrame = await findPlugin(send);
  if (pluginFrame) return pluginFrame;
  if (initialDelayMs > 0) {
    await wait(initialDelayMs);
    pluginFrame = await findPlugin(send);
    if (pluginFrame) return pluginFrame;
  }
  for (let attempt = 0; attempt < retryDelaysMs.length && !pluginFrame; attempt++) {
    await send('Page.bringToFront').catch(() => {});
    await wait(retryDelaysMs[attempt]);
    // Re-check after waiting so a slow earlier launch is never double-launched.
    pluginFrame = await findPlugin(send);
    if (pluginFrame) return pluginFrame;

    await send('Runtime.evaluate', {
      expression: 'document.querySelector("input.focus-target")?.focus()',
      returnByValue: true
    }).catch(() => {});
    await send('Input.dispatchKeyEvent', { type: 'keyDown', windowsVirtualKeyCode: 27, code: 'Escape', key: 'Escape' }).catch(() => {});
    await send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 27, code: 'Escape', key: 'Escape' }).catch(() => {});
    await wait(escapeDelayMs);
    pluginFrame = await findPlugin(send);
    if (pluginFrame) return pluginFrame;

    await send('Input.dispatchKeyEvent', { type: 'keyDown', modifiers: 2, windowsVirtualKeyCode: 191, code: 'Slash', key: '/' });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: 2, windowsVirtualKeyCode: 191, code: 'Slash', key: '/' });
    await wait(actionDelayMs);
    await send('Input.insertText', { text: 'Figma Handoff Kit' });
    await wait(actionDelayMs);
    pluginFrame = await findPlugin(send);
    if (pluginFrame) {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', windowsVirtualKeyCode: 27, code: 'Escape', key: 'Escape' }).catch(() => {});
      await send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 27, code: 'Escape', key: 'Escape' }).catch(() => {});
      return pluginFrame;
    }

    await send('Input.dispatchKeyEvent', { type: 'keyDown', windowsVirtualKeyCode: 13, code: 'Enter', key: 'Enter' });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 13, code: 'Enter', key: 'Enter' });

    const pluginDeadline = Date.now() + detectTimeoutMs;
    while (Date.now() < pluginDeadline) {
      await wait(pollIntervalMs);
      pluginFrame = await findPlugin(send);
      if (pluginFrame) break;
    }
  }
  if (!pluginFrame) {
    throw new Error('Plugin "Figma Handoff Kit" did not open in Figma.');
  }
  return pluginFrame;
}

export function isFigmaLoginUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  return /^https:\/\/(?:www\.)?figma\.com\/login(?:[/?#]|$)/i.test(rawUrl.trim());
}

export function inspectCdpTargetsForAuth(targets, fileKey) {
  const list = Array.isArray(targets) ? targets : [];
  const pages = list.filter(t => t?.type === 'page' && typeof t.url === 'string');
  const fileMatch = pages.find(t => t.url.includes(fileKey));
  if (fileMatch) {
    if (isFigmaLoginUrl(fileMatch.url)) return { status: 'logged_out', reason: 'login-url' };
    return { status: 'tab_found', target: fileMatch };
  }
  if (pages.some(t => isFigmaLoginUrl(t.url))) {
    return { status: 'login_tab_visible', reason: 'login-page-open' };
  }
  return { status: 'waiting' };
}

export function buildCdpPageReadinessExpression(expectedUserId = '') {
  const expectedJson = JSON.stringify(String(expectedUserId || ''));
  return `(() => {
    const href = location.href || '';
    if (/^https:\\/\\/(?:www\\.)?figma\\.com\\/login(?:[/?#]|$)/i.test(href)) {
      return { loggedOut: true, reason: 'login-url' };
    }
    if (document.querySelector('form input[name="email"], form input[type="password"]')) {
      return { loggedOut: true, reason: 'login-form' };
    }
    const actualUserId = String(window.INITIAL_OPTIONS?.user_data?.id || '');
    const actualEmail = String(window.INITIAL_OPTIONS?.user_data?.email || '');
    const expected = ${expectedJson};
    if (document.readyState === 'complete' && !actualUserId && document.querySelector('[data-testid="login-button"], a[href^="/login"]')) {
      return { loggedOut: true, reason: 'login-cta' };
    }
    if (expected && actualUserId && actualUserId !== expected) {
      return { wrongAccount: true, expectedUserId: expected, actualUserId, actualEmail };
    }
    if (document.readyState === 'complete' && Boolean(document.querySelector('canvas'))) {
      return { ready: true, userId: actualUserId };
    }
    return { loading: true };
  })()`;
}

export async function assertFigmaTabReadyViaCdp(send, {
  expectedUserId = '',
  timeoutMs = 45000,
  pollIntervalMs = 500,
  wait = sleep
} = {}) {
  const readyDeadline = Date.now() + timeoutMs;
  while (Date.now() < readyDeadline) {
    const ready = await send('Runtime.evaluate', {
      expression: buildCdpPageReadinessExpression(expectedUserId),
      returnByValue: true
    }).catch(() => null);
    const v = ready?.result?.value;
    if (v?.loggedOut) {
      throw new Error(`Figma account is logged out (${v.reason}). Sign in to Figma Desktop before running sync.`);
    }
    if (v?.wrongAccount) {
      const who = v.actualEmail ? `${v.actualEmail} (${v.actualUserId})` : v.actualUserId;
      throw new Error(`Figma is signed in as ${who} instead of configured account ${v.expectedUserId}; the target account may be logged out. Sign in again in Figma Desktop before running sync.`);
    }
    if (v?.ready) return v;
    await wait(pollIntervalMs);
  }
  return { loading: true };
}

export async function startFigmaDesktop() {
  const child = spawn(FIGMA_LINUX_BIN, [], { env: detectLinuxGuiEnv(), detached: true, stdio: 'ignore' });
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', resolve);
  });
  child.unref();
}

async function openFigmaLinux(figmaUrl, { cdpPort = DEFAULT_CDP_PORT, userId = '' } = {}) {
  if (!existsSync(FIGMA_LINUX_BIN)) {
    throw new Error(`Figma Linux binary not found at ${FIGMA_LINUX_BIN}.`);
  }
  const launchUrl = withFigmaUser(figmaUrl, userId);
  const fileKey = new URL(launchUrl).pathname.split('/')[2];
  const env = detectLinuxGuiEnv();
  const wasRunning = Boolean(await listCdpTargets(cdpPort));
  if (!wasRunning && userId) setFigmaLinuxUserId(userId);
  const child = spawn(FIGMA_LINUX_BIN, [launchUrl], { env, detached: true, stdio: 'ignore' });
  child.unref();

  const deadline = Date.now() + 45000;
  let loginSeenAt = null;
  let targetPage = null;
  while (Date.now() < deadline) {
    const targets = await listCdpTargets(cdpPort);
    const probe = inspectCdpTargetsForAuth(targets, fileKey);
    if (probe.status === 'logged_out') {
      throw new Error(`Figma account is logged out (${probe.reason}). Sign in to Figma Desktop before running sync.`);
    }
    if (probe.status === 'tab_found' && probe.target?.webSocketDebuggerUrl) {
      targetPage = probe.target;
      break;
    }
    if (probe.status === 'login_tab_visible') {
      loginSeenAt ??= Date.now();
      if (Date.now() - loginSeenAt >= 4000) {
        throw new Error('Figma account is logged out (login page detected). Sign in to Figma Desktop before running sync.');
      }
    } else {
      loginSeenAt = null;
    }
    await sleep(500);
  }
  if (!targetPage?.webSocketDebuggerUrl) {
    throw new Error(`Timed out waiting for Figma tab (${fileKey}) on CDP port ${cdpPort}. Ensure cdpEnabled is true in ~/.config/figma-linux-next/settings.json.`);
  }

  const cdp = await cdpSession(targetPage.webSocketDebuggerUrl);
  try {
    await assertFigmaTabReadyViaCdp(cdp.send, { expectedUserId: userId });
    const pluginFrame = await launchPluginViaCdp(cdp.send, { initialDelayMs: wasRunning ? 0 : 3000 });

    await enablePluginSync(cdp.send, pluginFrame);
  } finally {
    cdp.close();
  }
  return { launchedApp: !wasRunning };
}

export async function closeFigma({ run = execute } = {}) {
  if (process.platform !== 'linux') return;
  try {
    const { stdout } = await run('ps', ['-eo', 'pid,args']);
    const line = stdout.split('\n').find(l => l.includes(FIGMA_LINUX_BIN) && !l.includes('--type='));
    if (!line) return;
    const pid = Number(line.trim().split(/\s+/)[0]);
    if (!Number.isInteger(pid) || pid <= 0) return;
    process.kill(pid, 'SIGTERM');
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try { process.kill(pid, 0); await sleep(200); } catch { break; }
    }
  } catch {}
}
export function figmaLink(input) {
  const url = new URL(input);
  if (url.protocol !== 'https:' || !['figma.com','www.figma.com'].includes(url.hostname) || !/^\/(design|file)\/[a-zA-Z0-9]+(?:\/|$)/.test(url.pathname)) throw new Error('Enter a Figma design/file HTTPS URL, optionally including node-id.');
  return url.toString();
}
export function desktopLink(input) {
  const url = new URL(figmaLink(input));
  return `figma://file/${url.pathname.split('/')[2]}${url.search}`;
}
export async function configureFigma(project, supplied, { optional = false, persist = true } = {}) {
  let value = supplied || project.figmaUrl;
  if (!value) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      if (optional) return project;
      throw new Error('Use open --url <Figma URL> to configure this project.');
    }
    value = await text({
      message: optional ? 'Figma file URL (optional, Enter to skip)' : 'Figma file or section URL',
      validate: input => {
        if (optional && !input?.trim()) return;
        try { figmaLink(input); } catch { return 'Enter a valid Figma design/file URL.'; }
      }
    });
    if (isCancel(value)) throw new Error('Cancelled.');
    if (optional && !value?.trim()) return project;
  }
  const configured = { ...project, figmaUrl: figmaLink(value.trim()) };
  return persist ? registerProject(configured) : configured;
}
export async function openFigma(project, { run = execute, foreground = false } = {}) {
  if (!foreground) {
    console.log('Background mode does not open Figma. Use an already-connected plugin, or explicitly pass --foreground.');
    return;
  }
  if (process.platform === 'linux') {
    return await openFigmaLinux(project.figmaUrl, { userId: project.figmaUserId || '' });
  }
  if (process.platform !== 'darwin') {
    console.log('Automatic plugin launch currently supports macOS and Linux. Open the target file and run Figma Handoff Kit; waiting for handshake.');
    return;
  }
  // Pass URL as an argument, never interpolate it into AppleScript or a shell.
  const deepLink = desktopLink(project.figmaUrl);
  await run('/usr/bin/open', [...(foreground ? [] : ['-g']), '-a', 'Figma', deepLink]);
  try {
    const result = await run('/usr/bin/osascript', ['-e', `
      ${foreground ? 'tell application "Figma" to activate' : ''}
      tell application "System Events"
        repeat 40 times
          if exists process "Figma" then exit repeat
          delay 0.25
        end repeat
        tell process "Figma"
          ${foreground ? 'set frontmost to true' : ''}
          delay 3
          -- Development plugins have a native menu entry, avoiding canvas AX inspection.
          try
            click menu item "Figma Handoff Kit" of menu 1 of menu item "Development" of menu 1 of menu bar item "Plugins" of menu bar 1
            return "launched"
          end try
          ${foreground ? '' : 'return "background-unavailable"'}
          key code 53
          keystroke "/" using {command down}
          delay 1
          keystroke "Figma Handoff Kit"
          delay 1
          repeat with uiItem in (entire contents)
            try
              if name of uiItem is "Figma Handoff Kit" then
                if role of uiItem is "AXButton" or role of uiItem is "AXMenuItem" then
                  perform action "AXPress" of uiItem
                  return "launched"
                end if
              end if
            end try
          end repeat
          return "manual"
        end tell
      end tell
    `], { timeout: 20000 });
    if (result.stdout.trim() === 'launched') { console.log('Plugin launch requested. Waiting for plugin handshake.'); return; }
    if (result.stdout.trim() === 'background-unavailable') {
      console.log('Background plugin launch unavailable. Run the plugin manually or retry with --foreground.');
      return;
    }
    console.log('Figma Quick Actions is open with “Figma Handoff Kit”. Confirm the matching plugin with Enter. No export has started.');
  } catch (error) {
    console.error(`Plugin launch failed: ${(error.stderr || error.message).trim()}`);
    console.error('System Settings → Privacy & Security → Accessibility: allow the terminal hosting this CLI. Also approve Automation → System Events when prompted.');
    console.error('In Figma, use Quick Actions (⌘/) and run Figma Handoff Kit. Import the plugin first if missing.');
  }
}


export async function enablePluginSync(send, pluginFrame, findPlugin = findPluginAllowSyncFrame) {
  const bridgePort = Number(process.env.FIGMA_EXPORT_PORT || 3055);
  const bridgeToken = readBridgeToken(bridgePort);
  const waitEnableDeadline = Date.now() + 12000;
  while (Date.now() < waitEnableDeadline) {
    if (!pluginFrame) {
      pluginFrame = await findPlugin(send);
      if (!pluginFrame) { await sleep(400); continue; }
    }
    const res = await send('Runtime.evaluate', {
      contextId: pluginFrame.contextId,
      expression: `(() => {
        const authBox = document.getElementById("bridge-auth");
        const tokenInput = document.getElementById("bridge-token");
        const connectBtn = document.getElementById("connect-bridge");
        const tok = ${JSON.stringify(bridgeToken || '')};
        if (authBox && !authBox.hidden && tok && tokenInput && connectBtn && tokenInput.value !== tok) {
          tokenInput.value = tok;
          tokenInput.dispatchEvent(new Event("input", { bubbles: true }));
          connectBtn.click();
          return { connecting: true };
        }
        const el = document.getElementById("allow-sync");
        if (!el) return { missing: true };
        if (el.disabled) return { disabled: true };
        if (!el.checked) el.click();
        return { checked: el.checked, cliState: document.getElementById("cli-state")?.textContent || "" };
      })()`,
      returnByValue: true
    }).catch(error => {
      if (!staleContext.test(error.message)) throw error;
      pluginFrame = null;
      return null;
    });
    const v = res?.result?.value;
    if (v?.missing) pluginFrame = null;
    if (v?.checked) return;
    await sleep(400);
  }
  throw new Error('Plugin handshake timed out while enabling CLI sync.');
}
