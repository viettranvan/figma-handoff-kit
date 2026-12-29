import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { expectedAccount, probeDesktop, recover } from '../bin/auth.js';

const probe = (...tabs) => (expected, click) => probeDesktop(expected, click,
  async () => tabs.map((tab, i) => ({ type: 'page', url: 'https://www.figma.com' + tab.path, webSocketDebuggerUrl: 'ws://127.0.0.1/' + i })),
  async url => ({
    close() {},
    async send(method, { expression }) {
      const tab = tabs[Number(url.split('/').pop())];
      const value = runInNewContext(expression, {
        location: { origin: 'https://www.figma.com', pathname: tab.path },
        document: { querySelectorAll: () => tab.buttons || [], querySelector: () => null },
        window: { INITIAL_OPTIONS: { user_data: { id: tab.id } } }
      });
      return { result: { value } };
    }
  }));

test('auth requires a unique configured account', () => {
  const projects = [{ figmaUserId: '42', figmaAccount: 'Maren' }, { figmaUserId: '7' }];
  assert.throws(() => expectedAccount(projects), /Specify/);
  assert.equal(expectedAccount(projects, 'maren'), '42');
});

test('recover requests official login once and waits for matching Desktop identity', async () => {
  let clicks = 0, waits = 0;
  const login = { path: '/login', buttons: [
    { innerText: 'Log in', getClientRects: () => [1], click: () => assert.fail() },
    { innerText: 'Log in with browser', getClientRects: () => [1], click: () => clicks++ }
  ] };
  const design = { path: '/design/file', id: '42' };
  assert.equal((await probe(design, login)('42', false)).status, 'logged_out');
  assert.equal(clicks, 0);
  const result = await recover('42', 2, {
    probe: (...args) => (waits < 2 ? probe(login) : probe(design))(...args),
    wait: async () => { waits++; }
  });
  assert.equal(result.status, 'signed_in');
  assert.equal(clicks, 1);
});

test('wrong account stops recovery and unknown identity cannot pass', async () => {
  const other = { path: '/files', id: '7' };
  assert.equal((await recover('42', 1, { probe: probe(other) })).status, 'wrong_account');
  assert.equal((await probe({ path: '/files' })('42', false)).status, 'unknown');
  assert.equal((await recover('42', 0, { probe: probe({ path: '/login' }) })).timedOut, true);
});

test('authenticated Files wins over a stale login tab, but never another account', async () => {
  const login = { path: '/login' };
  const files = { path: '/files/recent', id: '42' };
  assert.equal((await probe(login, files)('42', false)).status, 'signed_in');
  assert.equal((await probe(files, login)('7', false)).status, 'wrong_account');
  assert.equal((await probe({ path: '/' }, { path: '/design/a', id: '42' })('42', false)).status, 'logged_out');
});

test('browser assistance follows one Desktop request and stops after confirmation', async () => {
  const steps = [];
  const result = await recover('42', 3, {
    wait: async () => {},
    probe: async (_, click) => ({ status: steps.length === 2 ? 'signed_in' : 'logged_out', requested: click }),
    browser: async stage => { steps.push(stage); return true; }
  });
  assert.deepEqual(steps, ['account', 'confirm']);
  assert.equal(result.status, 'signed_in');
});
