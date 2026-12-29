#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execFile, spawnSync } from 'node:child_process';
import { resolve, dirname, relative, join } from 'node:path';
import { retrySync, pollJob } from './sync-retry.js';
import { ensurePortAvailable } from './port.js';
import { addProject, bridgeAuthHeaders, chooseProject, registerProject, persistentBridgeToken, registryFile, removeBridgeSession, showProjects, writeBridgeSession } from './projects.js';
import { createBridge } from './bridge.js';
import { closeFigma, configureFigma, configureFigmaAccount, openFigma, withFigmaUser } from './open-figma.js';
import { help } from './help.js';
import { showPlugin } from './plugin.js';
import { parseExportUrl } from './export-url.js';
import { prepareExport, pairedFileAccess } from './export-session.js';
import { setupUser } from './user-install.js';
import { runMcp } from './mcp.js';
import { runConnect } from './connect.js';
import { runReaders } from './readers.js';
import { runBrowse } from './browse.js';

const configName = 'figma-export.config.json';
const args = process.argv.slice(2);
function option(name) {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  if (!args[index + 1] || args[index + 1].startsWith('--')) throw new Error(`${name} requires a value`);
  return args[index + 1];
}
let addedProject = false;
async function configureNewProject(project) {
  const url = args[0] === 'export' ? undefined : option('--url');
  const account = option('--account');
  project = await configureFigma(project, url, { optional: true, persist: false });
  if (account || args.includes('--select-account') || !project.figmaUserId) {
    project = await configureFigmaAccount(project, account, { forceSelect: true, persist: false });
  }
  addedProject = true;
  return project;
}
function findConfig() {
  let dir = process.cwd();
  while (true) {
    const candidate = resolve(dir, configName);
    if (existsSync(candidate)) return candidate;
    if (dirname(dir) === dir) return null;
    dir = dirname(dir);
  }
}
try {
  const command = args[0];
  const commands = ['start', 'serve', 'plugin', 'sync', 'init', 'open', 'setup', 'projects', 'export', 'mcp', 'connect', 'readers', 'browse', 'srs', 'auth'];
  if (command === '--version') {
    if (args.length !== 1) throw new Error('Usage: figma-handoff --version');
    console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  } else if (command === 'help') {
    if (args.length > 2 || (args[1] && !commands.includes(args[1]))) throw new Error('Usage: figma-handoff help [start|serve|plugin|sync|init|open|setup|projects|export|mcp|connect|readers|browse|srs|auth]');
    console.log(help(args[1]));
  } else if (!command || args.includes('--help') || args.includes('-h')) {
    console.log(help(command));
  } else if (command === 'auth') {
    const { runAuth } = await import('./auth.js');
    await runAuth(args.slice(1));
  } else if (command === 'srs') {
    const script = fileURLToPath(new URL('./srs/publish.py', import.meta.url));
    const result = spawnSync('python3', ['-I', '-u', script, ...args.slice(1)], { stdio: 'inherit' });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } else if (command === 'mcp') {
    await runMcp(args.slice(1));
  } else if (command === 'connect') {
    await runConnect(args.slice(1));
  } else if (command === 'readers') {
    await runReaders(args.slice(1));
  } else if (command === 'browse') {
    await runBrowse(args.slice(1));
  } else if (command === 'projects') {
    await showProjects(args.slice(1));
  } else if (command === 'setup') {
    setupUser(args.slice(1));
  } else if (command === 'plugin') {
    await showPlugin(args.slice(1));
  } else if (command === 'init') {
    const root = process.cwd();
    const legacy = resolve(root, configName);
    if (existsSync(legacy)) {
      const config = JSON.parse(readFileSync(legacy, 'utf8'));
      await addProject(root, config.outputDir, { projectId: config.projectId, configure: configureNewProject });
      console.log('Existing configuration registered globally; legacy file was left unchanged.');
    } else {
      const project = await addProject(root, option('--output-dir') ?? (process.stdin.isTTY && process.stdout.isTTY ? undefined : 'figma/exports'), { configure: configureNewProject });
      console.log(`Project registered globally.\nExports: ${resolve(root, project.outputDir)}\nRun figma-handoff start to launch the bridge.`);
    }
  } else if (command === 'sync' && args.includes('--daily')) {
    const { runDaily } = await import('./daily.js');
    await runDaily(args.slice(1), syncProject);
  } else if (command === 'sync' && args.includes('--dry-run')) {
    throw new Error('--dry-run requires sync --daily.');
  } else if (command === 'sync' || command === 'export') {
    const target = command === 'export' ? parseExportUrl(args[1]) : null;
    const profilePath = option('--profile');
    const cssWarmup = args.includes('--css-warmup');
    const platform = option('--platform') ?? 'web';
    if (!['web', 'android', 'ios', 'mobile', 'all'].includes(platform)) throw new Error('Platform must be web, android, ios, mobile or all.');
    const scale = Number(option('--scale') || 2);
    if (![1, 2, 3].includes(scale)) throw new Error('Scale must be 1, 2 or 3.');
    let project = await chooseProject(args.includes('--select'), configureNewProject);
    const suppliedUrl = option('--url');
    if (command === 'sync' && !addedProject && (suppliedUrl || (!project.figmaUrl && process.stdin.isTTY && process.stdout.isTTY))) {
      project = await configureFigma(project, suppliedUrl);
    }
    if (command === 'sync' && !addedProject) {
      project = await configureFigmaAccount(project, option('--account'), { forceSelect: args.includes('--select-account') });
    }
    const options = { command, target, profilePath, cssWarmup, platform, scale };
    if (command === 'export') {
      await syncProject(project, options);
    } else {
      const authenticate = process.platform === 'linux' && project.figmaUserId && !args.includes('--background') && !args.includes('--no-auto')
        ? async () => {
            const { recoverAccount } = await import('./auth.js');
            const result = await recoverAccount(String(project.figmaUserId), [project]);
            if (result.status !== 'signed_in') throw new Error('Figma recovery failed: ' + result.status);
          } : undefined;
      await retrySync(attempt => syncProject(project, { ...options, attempt }), { authenticate });
    }
  } else if (command === 'start' || command === 'serve' || command === 'open') {
    const configPath = findConfig();
    let project;
    if (configPath && !args.includes('--select')) {
      const config = JSON.parse(readFileSync(configPath, 'utf8'));
      project = registerProject({ root: dirname(configPath), projectId: config.projectId, outputDir: config.outputDir }, { automatic: true });
    } else {
      project = await chooseProject(args.includes('--select'), configureNewProject);
    }
    if (command === 'open') {
      if (!['darwin', 'linux'].includes(process.platform)) throw new Error('open currently supports macOS and Linux only.');
      if (!addedProject || !project.figmaUrl) project = await configureFigma(project, option('--url'));
      if (!addedProject) project = await configureFigmaAccount(project, option('--account'), { forceSelect: args.includes('--select-account') });
    }
    const root = project.root;
    const config = project;
    const output = resolve(root, project.outputDir);
    const port = Number(process.env.FIGMA_EXPORT_PORT || 3055);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid bridge port.');
    await ensurePortAvailable(port);
    const server = createBridge({ output, projectId: config.projectId, root, bridgeToken: persistentBridgeToken(port) });
    server.on('error', error => {
      console.error(error.code === 'EADDRINUSE' ? `Port ${port} became busy. Run figma-handoff start again.` : error.message);
      process.exitCode = 1;
    });
    server.listen(port, '127.0.0.1', async () => {
      writeBridgeSession({ port, token: server.bridgeToken, projectId: config.projectId });
      console.log(`\n  Figma Handoff Kit  ● Ready\n\n  Project   ${root.split(/[\\/]/).pop()}\n  Output    ./${relative(root, output)}\n  Bridge    http://localhost:${port}\n  Token     ${server.bridgeToken}\n\n  Keep this terminal running on the same computer as Figma.\n  Exports are saved locally in the selected project.\n  Ctrl+C to stop\n`);
      if (command === 'open') {
        try { await openFigma(project,{foreground:true}); } catch (error) { console.error(`Cannot open Figma Desktop: ${error.message}`); removeBridgeSession(port); server.close(); process.exitCode = 1; }
      }
    });
    const shutdown = () => { removeBridgeSession(port); server.close(); };
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, shutdown);
  } else {
    console.error(`Unknown command: ${command}\nRun figma-handoff --help for usage.`);
    process.exitCode = 1;
  }
} catch (err) {
  const msg = args[0] === 'sync' && /fetch failed/.test(err.message)
    ? 'Cannot reach the bridge. Run figma-handoff start for this project, then enable CLI sync in the plugin.'
    : err.message;
  console.error(msg);
  if (args[0] === 'sync' || args[0] === 'export') {
    const errorLog = join(dirname(registryFile), 'last-sync-error.log');
    try {
      mkdirSync(dirname(errorLog), { recursive: true });
      writeFileSync(errorLog, `[${new Date().toISOString()}] ${args[0]} failed: ${msg}\n`, { flag: 'a' });
    } catch {}
    if (process.platform === 'linux') {
      try { execFile('notify-send', ['Figma Handoff Sync Failed', msg], { env: { ...process.env, DISPLAY: process.env.DISPLAY || ':1' } }, () => {}); } catch {}
    }
    const hook = process.env.FIGMA_SYNC_ERROR_HOOK;
    if (hook) {
      try { await fetch(hook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ command: args[0], error: msg, timestamp: new Date().toISOString() }), signal: AbortSignal.timeout(3000) }); } catch {}
    }
  }
  process.exitCode = 1;
}

async function syncProject(project, { command = 'sync', target, profilePath, cssWarmup, platform = 'web', scale = 2, daily = false, attempt }) {
  const port = Number(process.env.FIGMA_EXPORT_PORT || 3055);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid bridge port.');
  // No default wall-clock limit: large files (hours) must finish. Optional FIGMA_EXPORT_TIMEOUT_MINUTES for CI.
  const timeoutRaw = process.env.FIGMA_EXPORT_TIMEOUT_MINUTES;
  let deadline = Infinity;
  if (timeoutRaw != null && timeoutRaw !== '') {
    const timeoutMinutes = Number(timeoutRaw);
    if (!Number.isSafeInteger(timeoutMinutes) || timeoutMinutes < 1 || timeoutMinutes > 1440) throw new Error('FIGMA_EXPORT_TIMEOUT_MINUTES must be an integer from 1 to 1440.');
    deadline = Date.now() + timeoutMinutes * 60 * 1000;
  }
  const base = `http://127.0.0.1:${port}`;
  const autoUrl = target ? args[1] : (!args.includes('--no-auto') && project.figmaUrl ? withFigmaUser(project.figmaUrl, project.figmaUserId) : null);
  const autoForeground = command === 'sync' ? !args.includes('--background') : args.includes('--foreground');
  const prepared = autoUrl ? await prepareExport({ project, port, url: autoUrl, foreground: autoForeground }) : null;
  const headers = (extra = {}) => (prepared?.token ? { Authorization: `Bearer ${prepared.token}`, ...extra } : bridgeAuthHeaders(port, extra));
  let syncSucceeded = false;
  try {
    const health = await fetch(base+'/health', {headers:headers(), signal:AbortSignal.timeout(3000)}).then(r=>r.json());
    if (health.project_id !== project.projectId) throw new Error('Bridge is serving a different project. Run figma-handoff start --select first.');
    if (platform !== 'web' && !health.capabilities?.includes('platform-export-v1')) throw new Error('Restart the bridge with a version that supports platform export.');
    if (cssWarmup && !health.capabilities?.includes('css-warmup-v1')) throw new Error('Restart the bridge with a version that supports CSS warmup.');
    if (attempt) attempt.canRestart = false;
    const response = await fetch(base+'/sync/start', {method:'POST',headers:headers({'Content-Type':'application/json'}),body:JSON.stringify({project_id:project.projectId,...(cssWarmup ? {cssDuringScreenshot:true} : {}),...(platform !== 'web' ? {platform} : {}),...(target ? {target,scale,force:args.includes('--force'),allowPairedFile:pairedFileAccess(project,target,prepared.status,args.includes('--paired-file'))} : {})}),signal:AbortSignal.timeout(3000)});
    const started = await response.json();
    if (!response.ok) throw new Error(started.error || 'Start failed; update bridge and plugin.');
    if (target && !prepared.status.fileKey && args.includes('--paired-file') && prepared.status.documentId) {
      registerProject({...project,figmaBindings:{...project.figmaBindings,[target.fileKey]:prepared.status.documentId}});
      console.log('Remembered your confirmed URL-to-document mapping for this project on this device.');
    }
    console.log(`${target ? 'Section export' : 'Sync'} requested. Keep Figma and the plugin open.`);
    const exportStartedAt = Date.now();
    while (Date.now() < deadline) {
      await new Promise(resolve=>setTimeout(resolve,1000));
      const read = async () => {
        const response = await fetch(base + '/sync/status', { headers: headers(), signal: AbortSignal.timeout(3000) });
        if (!response.ok) throw new Error('Bridge rejected status check (HTTP ' + response.status + ').');
        return response.json();
      };
      const status = await pollJob(read, started.id, deadline);
      if (status.job.state === 'error') {
        if (attempt) attempt.canRestart = true;
        throw new Error(status.job.error);
      }
      if(status.job.state==='done') {
        if (profilePath) {
          if (!status.job.profile) throw new Error('Export completed but plugin supplied no phase timings; reopen the updated plugin.');
          writeFileSync(resolve(profilePath), JSON.stringify(status.job.profile,null,2)+'\n');
        }
        const stats=status.job.stats || {}; console.log(`Export complete · ${stats.checked || 0} checked · ${stats.saved || 0} saved · ${stats.skipped || 0} skipped · ${((Date.now()-exportStartedAt)/1000).toFixed(1)}s`);
        syncSucceeded = true;
        break;
      }
      // A busy/background Figma can delay heartbeats while its export is still running.
      if (Number.isFinite(deadline) && Date.now() + 1000 >= deadline) throw new Error('Sync timed out; inspect the plugin before retrying.');
    }
  } finally { await prepared?.close(); }
  if (!syncSucceeded) throw new Error('Sync timed out before completion.');
  if (command === 'sync' && prepared && !daily && !args.includes('--keep-open') && process.platform === 'linux') {
    await closeFigma();
    console.log('Closed Figma and bridge session cleanly.');
  }
}
