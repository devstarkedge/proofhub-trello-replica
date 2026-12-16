import { randomUUID } from 'node:crypto';
import { reportRedisError } from './connection.js';

const RECOVERY_KEY = 'flowtask:queues:schedule-recovery:v1';
const RECOVERY_LEASE_MS = 5 * 60 * 1000;
const RETRY_DELAY_MS = 30 * 1000;
const FINISH_RECOVERY = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
if ARGV[2] == 'ready' then return redis.call('SET', KEYS[1], 'ready') end
return redis.call('DEL', KEYS[1])`;

export async function startScheduleRecovery(client, restoreSchedules, queuePrefix = 'bull') {
  if (!client) {
    await restoreSchedules();
    return () => {};
  }

  const recoveryKey = queuePrefix === 'bull' ? RECOVERY_KEY : `${RECOVERY_KEY}:${queuePrefix}`;
  let stopped = false;
  let inFlight;
  let retryTimer;

  function checkSchedules() {
    if (stopped || inFlight || client.status !== 'ready') return;
    clearTimeout(retryTimer);
    inFlight = (async () => {
      const state = await client.get(recoveryKey);
      if (state === 'ready' || stopped) return;
      const lease = randomUUID();
      if (!await client.set(recoveryKey, lease, 'PX', RECOVERY_LEASE_MS, 'NX')) {
        retry();
        return;
      }
      try {
        if (!stopped) await restoreSchedules();
        const result = await client.eval(FINISH_RECOVERY, 1, recoveryKey, lease, stopped ? 'release' : 'ready');
        if (!result) retry();
      } catch (error) {
        if (client.status === 'ready') {
          await client.eval(FINISH_RECOVERY, 1, recoveryKey, lease, 'release').catch(() => {});
        }
        throw error;
      }
    })().catch(error => {
      reportRedisError('queue-schedule-recovery', error);
      retry();
    }).finally(() => { inFlight = undefined; });
  }

  function retry() {
    if (stopped) return;
    retryTimer = setTimeout(checkSchedules, RETRY_DELAY_MS);
    retryTimer.unref();
  }

  // Keep existing boot-time catch-up even when Redis retained its schedules.
  // If the connection changed during catch-up, verify the marker on the new
  // connection before treating that Redis dataset as initialized.
  let interrupted = false;
  const onClose = () => { interrupted = true; };
  client.on('close', onClose);
  try {
    await restoreSchedules();
    if (!interrupted) await client.set(recoveryKey, 'ready', 'NX');
  } finally {
    client.off('close', onClose);
  }

  client.on('ready', checkSchedules);
  if (interrupted) checkSchedules();
  return () => {
    stopped = true;
    clearTimeout(retryTimer);
    client.off('ready', checkSchedules);
    return inFlight;
  };
}
