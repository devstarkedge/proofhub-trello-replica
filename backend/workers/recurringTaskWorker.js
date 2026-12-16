import { executeRecurrence } from '../services/recurrenceExecution.js';
import { recurrenceJobIdentity } from '../services/recurrenceJobIdentity.js';
/**
 * Recurring Task Worker
 *
 * Processes delayed jobs from the 'flowtask.recurring-task' queue.
 * Each job generates one subtask instance for a recurring task,
 * then self-schedules the next occurrence.
 *
 * Job types:
 *   generate-task-instance — create a subtask and chain the next job
 */
import { Worker } from '../queues/runtime.js';
import { getWorkerConnection } from '../queues/connection.js';
import RecurringTask from '../models/RecurringTask.js';
import Subtask from '../models/Subtask.js';
import { emitToBoard } from '../realtime/index.js';
import { refreshCardHierarchyStats } from '../utils/hierarchyStats.js';
import { scheduleNextOccurrence } from '../schedulers/recurringTaskScheduler.js';
import * as workspaceContext from '../modules/workspaces/workspaceContext.js';

// ─── Job Handlers ───────────────────────────────────────────────────────────

const JOB_HANDLERS = {
  /**
   * Generate one subtask instance for a recurring task.
   * After success, self-schedule the next occurrence.
   */
  async 'generate-task-instance'(job) {
    const { recurringTaskId, workspaceId, sourceSubtaskId, completionDueAt } = job.data;

    // This worker runs outside any Express request, so there is no ambient
    // workspace context — look the task up unscoped (its own _id already
    // disambiguates it), then run everything else inside its workspace.
    const loadRecurrence = () => RecurringTask.findById(recurringTaskId).exec();
    let recurringTask = workspaceId
      ? await workspaceContext.run({ workspaceId }, loadRecurrence)
      : await workspaceContext.runUnscoped(loadRecurrence);
    let completionFilter;
    if (sourceSubtaskId && workspaceId && completionDueAt) {
      const dueAt = new Date(completionDueAt);
      const source = await workspaceContext.run({ workspaceId }, () => Subtask.findOne({
        _id: sourceSubtaskId, recurringTaskId, recurrenceDispatchAt: dueAt,
      }).select('_id workspaceId recurringTaskId').lean().exec());
      if (!source) return { skipped: true, reason: 'completion already handled or superseded' };
      completionFilter = { _id: source._id, workspaceId: source.workspaceId, recurringTaskId: source.recurringTaskId, recurrenceDispatchAt: dueAt };
    }
    // Clearing internal dispatch metadata must not change the subtask's edit revision.
    const clearCompletion = async () => {
      if (completionFilter) await Subtask.collection.updateOne(completionFilter, { $unset: { recurrenceDispatchAt: '' } });
    };
    if (!recurringTask) {
      await clearCompletion();
      return { skipped: true, reason: 'inactive or not found' };
    }

    return workspaceContext.run({ workspaceId: recurringTask.workspaceId }, async () => {
      const identity = recurrenceJobIdentity(job, recurringTask);
      if (identity.skipped) return identity;
      const { occurrenceKey, expectedOccurrence } = identity;
      const result = await executeRecurrence(recurringTaskId, {
        occurrenceKey, expectedOccurrence, completionDueAt: completionFilter?.recurrenceDispatchAt,
        actorId: recurringTask.createdBy
      });
      if (result.skipped) {
        await clearCompletion();
        return result;
      }
      const { subtask } = result;
      recurringTask = result.recurrence;

      // Refresh card hierarchy stats
      await refreshCardHierarchyStats(recurringTask.card);

      // Emit real-time updates
      const boardId = recurringTask.board.toString();
      if (result.created) {
      emitToBoard(boardId, 'recurrence-triggered', {
        cardId: recurringTask.card,
        recurrence: recurringTask,
        subtask,
      });

      emitToBoard(boardId, 'hierarchy-subtask-changed', {
        type: 'created',
        taskId: recurringTask.card,
        subtask,
      });

      }

      // Self-schedule next occurrence (only if still active & onSchedule)
      if (recurringTask.isActive && recurringTask.nextOccurrence) {
        await scheduleNextOccurrence(recurringTask);
      }
      await clearCompletion();

      console.log(
        `[Worker:RecurringTask] generated subtask for ${recurringTaskId} (occurrence #${recurringTask.completedOccurrences})`
      );
      return { created: true, subtaskId: subtask._id.toString() };
    });
  },
};

// ─── Worker Creation ────────────────────────────────────────────────────────

let recurringTaskWorker = null;

export function startRecurringTaskWorker() {
  if (recurringTaskWorker && !recurringTaskWorker.closing) return recurringTaskWorker;
  recurringTaskWorker = new Worker(
    'flowtask.recurring-task',
    async (job) => {
      const handler = JOB_HANDLERS[job.name];
      if (!handler) {
        throw new Error(`Unknown recurring task job type: ${job.name}`);
      }
      return handler(job);
    },
    {
      connection: getWorkerConnection(),
      concurrency: 3,
    }
  );

  recurringTaskWorker.on('failed', (job, err) => {
    console.error(`[Worker:RecurringTask] ${job?.name}:${job?.id} failed: ${err.message}`);
  });

  console.log('[Worker:RecurringTask] started');
  return recurringTaskWorker;
}

export function getRecurringTaskWorker() {
  return recurringTaskWorker;
}
