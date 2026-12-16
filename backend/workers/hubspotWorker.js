import { Worker } from '../queues/runtime.js';
import { hubspotQueue } from '../queues/hubspotQueue.js';
import { dispatchHubSpotWork } from '../modules/hubspot/dispatcher.js';
import { processHubSpotJob } from '../modules/hubspot/syncService.js';

let worker;
export function startHubSpotWorker() {
  if (!worker || worker.closing) worker = new Worker('flowtask.hubspot', async job => {
    if (job.name === 'dispatch') return dispatchHubSpotWork();
    if (job.name === 'sync-contact') return processHubSpotJob(job.data);
  }, { concurrency: 4 });
  return worker;
}
export const getHubSpotWorker = () => worker;
const DISPATCH_INTERVAL_MS = 60000;
export async function recoverHubSpotWork() {
  const schedules = await hubspotQueue.getRepeatableJobs();
  for (const schedule of schedules) {
    if (schedule.name === 'dispatch' && Number(schedule.every) !== DISPATCH_INTERVAL_MS) {
      await hubspotQueue.removeRepeatableByKey(schedule.key);
    }
  }
  await hubspotQueue.add('dispatch', {}, { jobId: 'hubspot-dispatch', repeat: { every: DISPATCH_INTERVAL_MS }, attempts: 1, removeOnComplete: true, removeOnFail: true });
  await dispatchHubSpotWork();
}
