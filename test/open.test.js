import { test } from 'node:test';
import assert from 'node:assert/strict';
import { figmaLink } from '../bin/open-figma.js';
test('Figma URL accepts sections and rejects other hosts/protocols', () => {
 assert.equal(new URL(figmaLink('https://www.figma.com/design/abc/Copy?node-id=1-2')).searchParams.get('node-id'),'1-2');
 for (const input of ['file:///tmp/file','https://evil.com/design/abc/Copy','https://figma.com.evil.com/design/abc','https://www.figma.com/community/plugin/abc']) assert.throws(()=>figmaLink(input));
});

test('Desktop deep link uses file scheme and preserves section selection', async () => {
 const { desktopLink } = await import('../bin/open-figma.js');
 assert.equal(desktopLink('https://www.figma.com/design/abc/Copy?node-id=1-2'), 'figma://file/abc?node-id=1-2');
});

test('Desktop launch passes URL as an argument and prioritizes the exact native development plugin', { skip: process.platform !== 'darwin' }, async () => {
 const {openFigma}=await import('../bin/open-figma.js');
 const calls=[];
 await openFigma({figmaUrl:'https://www.figma.com/design/abc/Copy?node-id=1-2'},{foreground:true,run:async(...args)=>{calls.push(args);return {stdout:'launched\n'};}});
 assert.deepEqual(calls[0].slice(0,2),['/usr/bin/open',['-a','Figma','figma://file/abc?node-id=1-2']]);
 const script=calls[1][1][1];assert.equal(script.includes('figma://'),false);
 assert.ok(script.indexOf('menu item "Figma Handoff Kit"') < script.indexOf('keystroke "/"'));
 assert.equal(calls[1][2].timeout,20000);

});

test('foreground launch is explicit and enables Quick Actions fallback', { skip: process.platform !== 'darwin' }, async () => {
 const {openFigma}=await import('../bin/open-figma.js');const calls=[];
 await openFigma({figmaUrl:'https://www.figma.com/design/abc/Copy?node-id=1-2'},{foreground:true,run:async(...args)=>{calls.push(args);return {stdout:'launched'};}});
 assert.equal(calls[0][1].includes('-g'),false);
 assert.ok(calls[1][1][1].includes('to activate'));
 assert.equal(calls[1][1][1].includes('return "background-unavailable"'),false);
});

test('background mode issues no open command, AppleScript, menu action or keystroke', async () => {
 const {openFigma}=await import('../bin/open-figma.js');let commands=0;
 await openFigma({figmaUrl:'https://www.figma.com/design/abc/Copy?node-id=1-2'},{run:async()=>{commands++;return {stdout:''};}});
 assert.equal(commands,0);
});

test('launchPluginViaCdp retries Quick Actions with Escape and bringToFront across cold-start attempts', async () => {
 const { launchPluginViaCdp } = await import('../bin/open-figma.js');
 const events = [];
 let probes = 0;
 const send = async (method, params) => { events.push({ method, params }); };
 const frame = await launchPluginViaCdp(send, {
   initialDelayMs: 1,
   retryDelaysMs: [1, 1, 1, 1],
   escapeDelayMs: 1,
   actionDelayMs: 1,
   detectTimeoutMs: 5,
   pollIntervalMs: 6,
   wait: ms => new Promise(r => setTimeout(r, ms)),
   findPlugin: async () => (++probes >= 10 ? { contextId: 42 } : null)
 });
 assert.deepEqual(frame, { contextId: 42 });
 const bringCount = events.filter(e => e.method === 'Page.bringToFront').length;
 const escCount = events.filter(e => e.method === 'Input.dispatchKeyEvent' && e.params?.code === 'Escape' && e.params?.type === 'keyDown').length;
 const slashCount = events.filter(e => e.method === 'Input.dispatchKeyEvent' && e.params?.code === 'Slash' && e.params?.type === 'keyDown').length;
 assert.ok(bringCount >= 2 && escCount >= bringCount && slashCount === bringCount);

 // If the plugin finishes opening during retry delay, return immediately without re-pressing Enter.
 const delayEvents = [];
 let delayProbes = 0;
 const lateFrame = await launchPluginViaCdp(async (method, params) => { delayEvents.push({ method, params }); }, {
   retryDelaysMs: [1, 1],
   escapeDelayMs: 1,
   actionDelayMs: 1,
   detectTimeoutMs: 5,
   pollIntervalMs: 6,
   wait: ms => new Promise(r => setTimeout(r, ms)),
   findPlugin: async () => (++delayProbes === 6 ? { contextId: 99 } : null)
 });
 assert.deepEqual(lateFrame, { contextId: 99 });
 assert.equal(delayEvents.filter(e => e.params?.code === 'Enter' && e.params?.type === 'keyDown').length, 1);

 await assert.rejects(
   () => launchPluginViaCdp(send, {
     retryDelaysMs: [1, 1, 1, 1],
     escapeDelayMs: 1,
     actionDelayMs: 1,
     detectTimeoutMs: 1,
     pollIntervalMs: 1,
     wait: async () => {},
     findPlugin: async () => null
   }),
   /Plugin "Figma Handoff Kit" did not open in Figma\./
 );
});

test('inspectCdpTargetsForAuth and assertFigmaTabReadyViaCdp fail fast when logged out or on wrong account', async () => {
 const { inspectCdpTargetsForAuth, assertFigmaTabReadyViaCdp, isFigmaLoginUrl } = await import('../bin/open-figma.js');

 assert.equal(isFigmaLoginUrl('https://www.figma.com/login?redirect_to=%2Fdesign%2Fabc'), true);
 assert.equal(isFigmaLoginUrl('https://www.figma.com/design/abc/File'), false);

 assert.equal(
   inspectCdpTargetsForAuth([{ type: 'page', url: 'https://www.figma.com/login?redirect_to=%2Fdesign%2Fabc' }], 'abc').status,
   'logged_out'
 );
 assert.equal(
   inspectCdpTargetsForAuth([{ type: 'page', url: 'https://www.figma.com/login' }], 'abc').status,
   'login_tab_visible'
 );
 assert.equal(
   inspectCdpTargetsForAuth([{ type: 'page', url: 'https://www.figma.com/design/abc/File', webSocketDebuggerUrl: 'ws://1' }], 'abc').status,
   'tab_found'
 );

 await assert.rejects(
   () => assertFigmaTabReadyViaCdp(async () => ({ result: { value: { loggedOut: true, reason: 'login-form' } } }), {
     wait: async () => {}
   }),
   /Figma account is logged out \(login-form\)/
 );

 await assert.rejects(
   () => assertFigmaTabReadyViaCdp(async () => ({
     result: {
       value: {
         wrongAccount: true,
         expectedUserId: '1656152034974956560',
         actualUserId: '1171076688263493527',
         actualEmail: 'viettranvan2000@gmail.com'
       }
     }
   }), { wait: async () => {} }),
   /signed in as viettranvan2000@gmail\.com \(1171076688263493527\) instead of configured account 1656152034974956560/
 );

 const ready = await assertFigmaTabReadyViaCdp(async () => ({
   result: { value: { ready: true, userId: '1656152034974956560' } }
 }), { expectedUserId: '1656152034974956560', wait: async () => {} });
 assert.deepEqual(ready, { ready: true, userId: '1656152034974956560' });
});
