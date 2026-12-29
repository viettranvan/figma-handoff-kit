import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { registryFile, readProjects } from './projects.js';
import { cdpSession, listCdpTargets, startFigmaDesktop } from './open-figma.js';

export function expectedAccount(projects, account) {
  if (account && /^\d+$/.test(account)) return account;
  const ids = new Set(projects.filter(p => p.figmaUserId && (!account ||
    p.figmaAccount?.toLowerCase().includes(account.toLowerCase()))).map(p => String(p.figmaUserId)));
  if (ids.size !== 1) throw new Error('Specify one Figma account with --account <id-or-label>.');
  return [...ids][0];
}

// Runs inside Desktop. Only the official browser sign-in control is actionable.
export function inspectPage(requestLogin) {
  if (location.origin !== 'https://www.figma.com') return null;
  if (location.pathname === '/' && !window.INITIAL_OPTIONS?.user_data?.id) {
    if (requestLogin) location.assign('/files/recent');
    return { loggedOut: true, requested: false };
  }
  const loginPage = /^\/(login|signin)(\/|$)/.test(location.pathname);
  const button = [...document.querySelectorAll('button,a,[role="button"]')].find(el =>
    /^(log in|login|sign in) (with|via|in)( your)? browser$/i.test(el.innerText?.trim()) &&
    el.getClientRects().length && !el.disabled);
  if (loginPage || button || document.querySelector('input[type=password]')) {
    if (requestLogin && button) button.click();
    return { loggedOut: true, requested: Boolean(requestLogin && button) };
  }
  const id = window.INITIAL_OPTIONS?.user_data?.id;
  return id ? { userId: String(id) } : null;
}

export async function probeDesktop(expected, requestLogin, targets = listCdpTargets, connect = cdpSession) {
  const pages = await targets();
  if (!pages) return { status: 'unavailable' };
  const ids = new Set();
  const files = new Set();
  const signal = AbortSignal.timeout(4000);
  let login;
  let landing = false;
  for (const page of pages) {
    if (page.type !== 'page' || !/^https:\/\/www\.figma\.com\/(login|signin|files|desktop_new_tab|design|file|)([/?#]|$)/.test(page.url)) continue;
    let session;
    try {
      const url = new URL(page.webSocketDebuggerUrl);
      if (url.protocol !== 'ws:' || !['127.0.0.1', 'localhost'].includes(url.hostname)) return { status: 'unknown' };
      session = await connect(page.webSocketDebuggerUrl, signal);
      const response = await session.send('Runtime.evaluate', {
        expression: '(' + inspectPage.toString() + ')(' + Boolean(requestLogin) + ')',
        returnByValue: true, userGesture: Boolean(requestLogin)
      });
      const result = response.result?.value;
      if (result?.loggedOut) {
        if (new URL(page.url).pathname === '/') landing = true;
        login = { status: 'logged_out', requested: result.requested };
        if (result.requested) return login;
      }
      if (result?.userId) {
        ids.add(result.userId);
        if (new URL(page.url).pathname.startsWith('/files')) files.add(result.userId);
      }
    } catch {
      return { status: 'unknown' };
    } finally {
      session?.close();
    }
  }
  if (ids.size > 1 || (ids.size && !ids.has(expected))) return { status: 'wrong_account' };
  // A background desktop_new_tab can stay on /login after a successful callback.
  if (!landing && files.has(expected)) return { status: 'signed_in' };
  if (login) return login;
  if (!ids.size) return { status: 'unknown' };
  return { status: 'signed_in' };
}

function firefoxHelper(expected, projects) {
  const path = join(dirname(registryFile), 'firefox-auth.json');
  if (!existsSync(path)) return;
  const { userId, email, addressBox, display } = JSON.parse(readFileSync(path, 'utf8'));
  if (userId !== expected || !projects.some(p => String(p.figmaUserId) === expected && p.figmaAccount === email)
      || !/^[^@\s]+@[^@\s]+$/.test(email) || !/^:\d+(\.\d+)?$/.test(display)
      || !Array.isArray(addressBox) || addressBox.length !== 4 || !addressBox.every(Number.isSafeInteger)) return;
  return async stage => {
    const script = fileURLToPath(new URL('./firefox-auth.py', import.meta.url));
    const { stdout } = await promisify(execFile)('python3', ['-I', script, stage, email, addressBox.join(',')],
      { timeout: 10000, env: { ...process.env, DISPLAY: display } });
    return stdout.trim() === stage;
  };
}

export async function recover(expected, timeout, { probe = probeDesktop, start = startFigmaDesktop, wait = sleep, browser } = {}) {
  const end = Date.now() + timeout * 1000;
  let requested = false;
  let stage = 'account';
  let result = await probe(expected, false);
  if (result.status === 'unavailable') await start();
  while (result.status !== 'signed_in' && result.status !== 'wrong_account') {
    if (Date.now() >= end) return { ...result, timedOut: true, requested };
    if (result.status !== 'logged_out' || requested) await wait(1500);
    if (requested && browser && stage && Date.now() < end) {
      result = await probe(expected, false);
      if (result.status !== 'logged_out') continue;
      try {
        if (await browser(stage)) {
          console.error('Firefox completed: ' + stage);
          stage = stage === 'account' ? 'confirm' : null;
        }
      } catch {
        console.error('Firefox helper unavailable. Complete login manually.');
        stage = null;
      }
    }
    const click = result.status === 'logged_out' && !requested;
    result = await probe(expected, click);
    if (result.requested) {
      requested = true;
      console.error('Browser login requested. Waiting for the Desktop callback.');
    } else if (click && result.status === 'logged_out') {
      // The sign-in screen may still be rendering or require manual interaction.
      await wait(1500);
    }
  }
  return { ...result, requested };
}

export function recoverAccount(expected, projects, timeout = 120) {
  return recover(expected, timeout, { browser: firefoxHelper(expected, projects) });
}

export async function runAuth(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    account: { type: 'string' }, timeout: { type: 'string' }, json: { type: 'boolean' }
  } });
  const [action] = positionals;
  const timeout = Number(values.timeout ?? 120);
  if (positionals.length !== 1 || !['status', 'recover'].includes(action) ||
      !Number.isInteger(timeout) || timeout < 1 || timeout > 900 ||
      (action === 'status' && values.timeout !== undefined)) throw new Error('Usage: figma-handoff auth --help');
  if (process.platform !== 'linux' || typeof WebSocket !== 'function') throw new Error('Auth requires Linux and Node.js 22+.');
  const projects = readProjects();
  const expected = expectedAccount(projects, values.account);
  const result = action === 'status' ? await probeDesktop(expected, false) : await recoverAccount(expected, projects, timeout);
  console.log(values.json ? JSON.stringify({ expectedUserId: expected, ...result }) :
    'Figma Desktop: ' + result.status + ' (expected account ' + expected + ')' +
    (result.timedOut ? '. Timed out. Complete sign-in in Desktop and retry.' : ''));
  if (result.status !== 'signed_in') process.exitCode = 1;
}
