import { setTimeout as sleep } from 'node:timers/promises';

const delays = [5000, 15000, 30000];
export const staleContext = /Cannot find context with specified id|Execution context was destroyed/i;

function transient(error) {
  return staleContext.test(error.message) || error.name === 'TimeoutError' ||
    /Bridge disconnected before export|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|CDP (WebSocket )?connection (closed|failed)|Plugin (handshake timed out|disconnected|session was replaced)|Plugin "Figma Handoff Kit" did not open|Timed out waiting for Figma tab|^Sync timed out/i.test(error.message);
}

export class AuthFailure extends Error {}

export async function retrySync(run, { authenticate, wait = sleep, log = console.error } = {}) {
  let recovered = false;
  // Mark unsafe before dispatch, since a lost POST response can hide a running export.
  const attempt = { canRestart: true };
  for (let i = 0; ; i++) {
    try {
      return await run(attempt);
    } catch (error) {
      if (!attempt.canRestart || i === delays.length) throw error;
      if (/Figma account is logged out|Figma is signed in as/i.test(error.message)) {
        if (!authenticate || recovered) throw new AuthFailure(error.message);
        recovered = true;
        try {
          await authenticate();
        } catch (cause) {
          throw new AuthFailure(cause.message, { cause });
        }
      } else if (!transient(error)) {
        throw error;
      }
      log('Sync retry ' + (i + 1) + '/3 in ' + delays[i] / 1000 + 's: ' + error.message);
      await wait(delays[i]);
    }
  }
}

export async function pollJob(read, jobId, deadline, wait = sleep) {
  for (let i = 0; ; i++) {
    let status;
    try {
      status = await read();
      if (!status) throw new Error('Missing sync status');
    } catch (error) {
      if (!transient(error) || i === delays.length || Date.now() + delays[i] >= deadline) throw error;
    }
    if (status) {
      if (status.job?.id !== jobId) throw new Error('Sync session changed');
      if (status.connected || ['done', 'error', 'running'].includes(status.job.state)) return status;
      if (i === delays.length || Date.now() + delays[i] >= deadline) throw new Error('Plugin disconnected; inspect the existing job before retrying.');
    }
    console.error('Rechecking existing sync job in ' + delays[i] / 1000 + 's (' + (i + 1) + '/3).');
    await wait(delays[i]);
  }
}
