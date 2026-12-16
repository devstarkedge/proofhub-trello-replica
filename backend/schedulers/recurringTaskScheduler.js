/**
 * Recurring Task Scheduler (Event-Driven)
 *
 * Instead of polling the DB every 60 seconds for due recurring tasks,
 * this module schedules ONE delayed BullMQ job per recurring task at
 * the exact `nextOccurrence` time. After each job fires and generates
 * the subtask, the worker calls `scheduleNextOccurrence()` to chain
 * the next delayed job.
 *
 * For completion-triggered recurrences (whenComplete, whenDone, daysAfter),
 * no pre-scheduled job is created. Instead, the subtask completion handler
 * enqueues a job on demand.
 */
import { recurringTaskQueue } from '../queues/index.js';
import { isQueueActive } from '../queues/queueManager.js';
import RecurringTask from '../models/RecurringTask.js';
import Subtask from '../models/Subtask.js';
import logger from '../utils/logger.js';
import * as workspaceContext from '../modules/workspaces/workspaceContext.js';

// ─── Helpers ────────────────────────────────────────────────────────────────

function occurrenceJobId(recurringTaskId, nextOccurrence) {
  return `recur-${recurringTaskId}-${new Date(nextOccurrence).getTime()}`;
}

/**
 * Generic job-id prefix for a recurring task (for removal when we don't know the exact ts).
 */
function recurJobPrefix(recurringTaskId) {
  return `recur-${recurringTaskId}-`;
}

/**
 * Remove any pending delayed job for a recurring task.
 * Since we don't always know the exact timestamp, scan delayed jobs.
 */
async function removePendingRecurringJob(recurringTaskId) {
  try {
    const delayed = await recurringTaskQueue.getDelayed();
    const prefix = recurJobPrefix(recurringTaskId.toString());
    for (const job of delayed) {
      if (job.id && (job.id.startsWith(prefix) || job.id.startsWith(`recur:${recurringTaskId}:`) || job.id.startsWith(`recur-completion-${recurringTaskId}-`) || job.id.startsWith(`recur-completion:${recurringTaskId}:`) || job.id === `recur-recovery:${recurringTaskId}`)) {
        await job.remove();
      }
    }
  } catch {
    // Safe to ignore — job may not exist or already completed
  }
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Schedule the next occurrence for a recurring task as a delayed BullMQ job.
 * Only for `onSchedule` behavior. Completion-triggered recurrences are handled
 * by the durable subtask completion trigger.
 */
export async function scheduleNextOccurrence(recurringTask) {
  if (!isQueueActive()) return;
  if (!recurringTask.isActive) return;
  if (!recurringTask.nextOccurrence) return;

  // Only pre-schedule onSchedule behavior (not completion-triggered)
  if (recurringTask.recurBehavior !== 'onSchedule') return;

  const id = recurringTask._id.toString();
  const next = new Date(recurringTask.nextOccurrence);
  const delay = Math.max(0, next.getTime() - Date.now());

  // Remove any existing delayed job first
  await removePendingRecurringJob(id);

  const jobId = occurrenceJobId(id, next);

  await recurringTaskQueue.add(
    'generate-task-instance',
    { recurringTaskId: id, workspaceId: String(recurringTask.workspaceId), expectedOccurrence: next.toISOString(), occurrenceKey: `scheduled:${next.toISOString()}` },
    {
      jobId,
      delay,
      removeOnComplete: true,
      removeOnFail: { count: 50 },
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
    }
  );

  if (delay > 0) {
    logger.info(`[Scheduler:RecurringTask] scheduled ${id} in ${Math.round(delay / 1000)}s`);
  }
}

export async function planCompletionRecurrence(subtask, nextStatus) {
  if (!subtask.isRecurring || !subtask.recurringTaskId || subtask.recurrenceDispatchAt
    || subtask.status === nextStatus || !['done', 'closed'].includes(nextStatus)) return null;

  const recurrence = await RecurringTask.findOne({
    _id: subtask.recurringTaskId, workspaceId: subtask.workspaceId, isActive: true,
  }).select('recurBehavior scheduleType daysAfterOptions').lean();
  if (!recurrence || (recurrence.recurBehavior !== 'whenDone'
    && !(recurrence.recurBehavior === 'whenComplete' && nextStatus === 'closed'))) return null;

  const trackNextOccurrence = recurrence.scheduleType === 'daysAfter';
  const delay = trackNextOccurrence ? (recurrence.daysAfterOptions?.days || 1) * 86400000 : 0;
  return { dueAt: new Date(Date.now() + delay), trackNextOccurrence };
}

export async function enqueueCompletedSubtask(subtask, { dueAt, trackNextOccurrence = false }) {
  if (!isQueueActive()) return;

  const workspaceId = String(subtask.workspaceId);
  const id = String(subtask.recurringTaskId);
  const sourceSubtaskId = String(subtask._id);
  if (trackNextOccurrence) {
    await RecurringTask.updateOne({ _id: id, workspaceId, isActive: true, scheduleType: 'daysAfter' }, {
      $set: { nextOccurrence: dueAt },
    });
  }

  await recurringTaskQueue.add(
    'generate-task-instance',
    { recurringTaskId: id, workspaceId, sourceSubtaskId, completionDueAt: dueAt.toISOString(), occurrenceKey: `completion:${sourceSubtaskId}` },
    {
      jobId: `recur-completion-${id}-${sourceSubtaskId}`,
      delay: Math.max(0, dueAt.getTime() - Date.now()),
      removeOnComplete: true,
      // MongoDB retains the pending trigger. A failed Redis job must not
      // reserve its ID and prevent the next recovery sweep from retrying it.
      removeOnFail: true,
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
    }
  );
}

export async function recoverCompletionSchedules() {
  const cutoff = new Date(Date.now() + 60000);
  const candidates = await workspaceContext.runUnscoped(() => Subtask.find({
    recurrenceDispatchAt: { $type: 'date', $lte: cutoff },
  }).select('_id workspaceId recurringTaskId +recurrenceDispatchAt').sort({ recurrenceDispatchAt: 1 }).limit(50).lean().exec());

  for (const subtask of candidates) {
    await workspaceContext.run({ workspaceId: subtask.workspaceId }, () => enqueueCompletedSubtask(subtask, {
      dueAt: subtask.recurrenceDispatchAt,
    }));
  }
}

/**
 * Cancel pending delayed jobs for a recurring task (on delete/pause/deactivate).
 */
export async function cancelRecurringSchedule(recurringTaskId) {
  if (!isQueueActive()) return;

  await removePendingRecurringJob(recurringTaskId);
  logger.info(`[Scheduler:RecurringTask] cancelled schedule for ${recurringTaskId}`);
}

/**
 * Reschedule a recurring task (e.g. after update changes schedule params).
 */
export async function rescheduleOccurrence(recurringTask) {
  await cancelRecurringSchedule(recurringTask._id);
  await scheduleNextOccurrence(recurringTask);
}

/**
 * Recovery: on startup, find all active onSchedule recurring tasks
 * and ensure each has a delayed job queued.
 */
export async function recoverRecurringSchedules() {
  if (!isQueueActive()) return;

  const now = new Date();
  let recovered = 0;

  // Runs at boot, outside any request — this is a deliberate cross-tenant
  // scan (recovering due jobs for every workspace), not a leak.
  const [futureTasks, overdueTasks] = await workspaceContext.runUnscoped(async () => Promise.all([
    // Active onSchedule tasks with future nextOccurrence
    RecurringTask.find({
      isActive: true,
      recurBehavior: 'onSchedule',
      nextOccurrence: { $gt: now },
      scheduleType: { $ne: 'daysAfter' },
    }).select('_id workspaceId isActive nextOccurrence recurBehavior').lean(),
    // Overdue tasks (nextOccurrence already passed — fire immediately)
    RecurringTask.find({
      isActive: true,
      recurBehavior: 'onSchedule',
      nextOccurrence: { $lte: now },
      scheduleType: { $ne: 'daysAfter' },
    }).select('_id workspaceId isActive nextOccurrence recurBehavior').lean(),
  ]));

  for (const task of futureTasks) {
    await scheduleNextOccurrence(task);
    recovered++;
  }

  for (const task of overdueTasks) {
    await scheduleNextOccurrence(task);
    recovered++;
  }

  if (recovered > 0) {
    logger.info(`[Scheduler:RecurringTask] recovered ${recovered} jobs on startup`);
  }
}
