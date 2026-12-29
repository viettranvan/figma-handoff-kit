import { createServer } from 'node:net';
import { once } from 'node:events';
import { readProjects, validateProject } from './projects.js';
import { recoverAccount } from './auth.js';

export async function syncBatch(projects, sync, authenticate = recoverAccount, cssWarmup = false) {
  const failures = [];
  for (const project of projects) {
    console.log('Daily Figma sync: ' + project.root);
    const ensureAccount = async () => {
      const result = await authenticate(String(project.figmaUserId), projects);
      if (result.status !== 'signed_in') {
        throw new Error('Daily sync stopped at ' + project.root + ': Figma Desktop ' + result.status);
      }
    };
    await ensureAccount();
    const run = () => sync(project, { daily: true, cssWarmup });
    try {
      await run();
    } catch (error) {
      let failure = error;
      if (/Figma account is logged out|Figma is signed in as/i.test(error.message)) {
        await ensureAccount();
        try {
          await run();
          continue;
        } catch (retry) {
          failure = retry;
        }
      }
      const message = project.root + ': ' + failure.message;
      console.error(message);
      failures.push(message);
    }
  }
  console.log('Daily Figma sync: ' + (projects.length - failures.length) + '/' + projects.length + ' succeeded.');
  if (failures.length) throw new Error('Daily sync failures: ' + failures.join('; '));
}

export async function runDaily(args, sync) {
  if (args.some(arg => !['--daily', '--dry-run', '--keep-open', '--css-warmup'].includes(arg))) {
    throw new Error('Usage: figma-handoff sync --daily [--dry-run] [--keep-open] [--css-warmup]');
  }
  const projects = readProjects().filter(p => p.figmaDailySync === true);
  if (!projects.length) {
    console.log('No daily Figma projects enabled. Configure with figma-handoff projects daily.');
    return;
  }
  for (const p of projects) {
    if (args.includes('--dry-run')) console.log(p.root + ' (account ' + (p.figmaUserId || 'unset') + ')');
    validateProject(p);
    if (!p.figmaUserId || !p.figmaUrl) throw new Error('Missing Figma account or URL for ' + p.root);
  }
  if (args.includes('--dry-run')) return;
  if (process.platform !== 'linux' || typeof WebSocket !== 'function') throw new Error('Daily sync requires Linux and Node.js 22+.');
  // Linux abstract sockets release automatically even when a timer job is killed.
  const lock = createServer(socket => socket.destroy());
  try {
    lock.listen('\0figma-handoff-daily-' + process.getuid());
    await once(lock, 'listening');
  } catch (error) {
    if (error.code === 'EADDRINUSE') throw new Error('Daily Figma sync already running.');
    throw error;
  }
  try {
    await syncBatch(projects, sync, recoverAccount, args.includes('--css-warmup'));
  } finally {
    lock.close();
  }
}
