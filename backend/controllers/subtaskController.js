import { versionedTaskUpdate } from '../services/versionedTaskUpdate.js';
import { resourceReadFilter } from '../services/resourceReadFilter.js';
import { copyTaskHierarchy } from '../services/taskCopy.js';
import { authorizeDestination } from '../services/taskMovement.js';
import { deleteResource } from '../services/resourceDeletion.js';
import { boundedInteger, pageNumber } from '../utils/pagination.js';
import { authorizeProjectResource, authorizeTaskPatch, prepareTaskCreation } from '../services/projectAuthorization.js';
import { strictUpdate, SUBTASK_UPDATE_FIELDS } from '../utils/strictUpdate.js';
import asyncHandler from '../middleware/asyncHandler.js';
import { ErrorResponse } from '../middleware/errorHandler.js';
import mongoose from 'mongoose';
import Card from '../models/Card.js';
import Subtask from '../models/Subtask.js';
import SubtaskNano from '../models/SubtaskNano.js';
import Activity from '../models/Activity.js';
import Board from '../models/Board.js';
import List from '../models/List.js';
import Label from '../models/Label.js';
import Department from '../models/Department.js';
import User from '../models/User.js';
import Comment from '../models/Comment.js';
import Attachment from '../models/Attachment.js';
import { emitToBoard, emitToUser } from '../realtime/index.js';
import { refreshCardHierarchyStats } from '../utils/hierarchyStats.js';
import { planCompletionRecurrence, enqueueCompletedSubtask } from '../schedulers/recurringTaskScheduler.js';
import logger from '../utils/logger.js';
import { batchCreateActivities, executeBackgroundTasks } from '../utils/activityLogger.js';
import { slackHooks } from '../utils/slackHooks.js';
import { chatHooks } from '../utils/chatHooks.js';
import notificationService from '../utils/notificationService.js';
import { emitTimeEntryDiffs, emitTimeEntryWebhook } from '../utils/chatTimeTracking.js';
import { processTimeEntriesWithOwnership } from '../utils/timeEntryUtils.js';
import { emitFinanceDataRefresh } from '../realtime/index.js';
import { canUserAccessBoard } from '../utils/boardAccess.js';

const basePopulate = [
  { path: 'assignees', select: 'name email avatar department', populate: { path: 'department', select: 'name' } },
  { path: 'watchers', select: 'name email avatar' },
  { path: 'tags', select: 'name color' },
  { path: 'coverImage', select: 'url secureUrl publicId height width' },
  { path: 'estimationTime.user', select: 'name email avatar' },
  { path: 'loggedTime.user', select: 'name email avatar' },
  { path: 'billedTime.user', select: 'name email avatar' }
];

const buildBreadcrumbs = (card) => ({
  project: card?.board?.name || '',
  task: card?.title || ''
});

const getOrderedSubtasks = async (taskId, filter = {}) => {
  return Subtask.find({ $and: [{ task: taskId }, filter] })
    .sort({ order: 1, createdAt: 1 })
    .populate(basePopulate);
};

const CHAT_TRACKED_TIME_TYPES = new Set(['logged', 'estimation', 'billed']);
const CHAT_TRACKED_TIME_FIELDS = new Set(['loggedTime', 'estimationTime']);

const hasEffectiveFieldChanges = (requestBody, oldEntity, updates, predicate) => Object.keys(requestBody).some((field) => {
  if (!predicate(field)) {
    return false;
  }

  return JSON.stringify(oldEntity[field] ?? null) !== JSON.stringify(updates[field] ?? null);
});

const emitSubtaskTimeTrackingWebhook = async ({ operation, entryType, subtask, actor, previousEntry = null, currentEntry = null }) => {
  if (!CHAT_TRACKED_TIME_TYPES.has(entryType)) {
    return;
  }

  const [parentTask, boardData] = await Promise.all([
    Card.findById(subtask.task).select('title board').lean(),
    Board.findById(subtask.board).select('name department').lean(),
  ]);

  await emitTimeEntryWebhook({
    operation,
    entryType,
    entityType: 'subtask',
    entity: subtask,
    task: parentTask || { _id: subtask.task, title: '', board: subtask.board },
    subtask,
    board: boardData || { _id: subtask.board, name: '', department: null },
    actor,
    previousEntry,
    currentEntry,
  });
};

export const getSubtasksForTask = asyncHandler(async (req, res, next) => {
  await authorizeProjectResource(req, 'task', req.params.taskId, 'task.view');
  const { taskId } = req.params;
  const card = await Card.findById(taskId).populate('board', 'name department');
  if (!card) {
    return next(new ErrorResponse('Task not found', 404));
  }
  const subtasks = await getOrderedSubtasks(taskId, await resourceReadFilter(req, 'subtask', card.board?._id || card.board));

  res.status(200).json({
    success: true,
    data: subtasks
  });
});

export const getSubtaskById = asyncHandler(async (req, res, next) => {
  const permitted = await authorizeProjectResource(req, 'subtask', req.params.id, 'task.view');
  const nanoScope = await resourceReadFilter(req, 'nano', permitted.board);
  const subtask = await Subtask.findById(req.params.id)
    .populate(basePopulate)
    .populate({
      path: 'nanoSubtasks',
      match: nanoScope,
      options: { sort: { order: 1, createdAt: 1 } }
    });

  if (!subtask) {
    return next(new ErrorResponse('Subtask not found', 404));
  }

  res.status(200).json({
    success: true,
    data: subtask
  });
});

export const createSubtask = asyncHandler(async (req, res, next) => {
  await authorizeProjectResource(req, 'task', req.params.taskId, 'task.create');
  prepareTaskCreation(req);
  const { taskId } = req.params;
  const card = await Card.findById(taskId).populate('board', 'name department');
  if (!card) {
    return next(new ErrorResponse('Task not found', 404));
  }

  const boardId = card.board?._id || card.board;
  const operationId = req.body.operationId;
  if (operationId && (typeof operationId !== 'string' || !mongoose.isValidObjectId(operationId))) throw new ErrorResponse('Invalid subtask operation', 400);
  const operation = operationId ? { _id: operationId, task: taskId, createdBy: req.user.id } : null;
  const replay = operation && await Subtask.findOne(operation).populate(basePopulate);
  if (replay) return res.json({ success: true, data: replay });
  const currentCount = await Subtask.countDocuments({ task: taskId });
  let subtask;
  try {
    subtask = await Subtask.create({
      ...(operation ? { _id: operationId } : {}),
      task: taskId,
      board: boardId,
      title: req.body.title,
      description: req.body.description,
      status: req.body.status || 'todo',
      priority: req.body.priority || 'medium',
      assignees: req.body.assignees || [],
      watchers: req.body.watchers || [],
      tags: req.body.tags || [],
      dueDate: req.body.dueDate,
      startDate: req.body.startDate,
      attachments: req.body.attachments || [],
      colorToken: req.body.colorToken || 'purple',
      estimationTime: req.body.estimationTime || [],
      loggedTime: req.body.loggedTime || [],
      billedTime: req.body.billedTime || [],
      order: req.body.order ?? currentCount,
      createdBy: req.user.id,
      breadcrumbs: buildBreadcrumbs(card)
    });
  } catch (error) {
    const committed = operation && error.code === 11000 && await Subtask.findOne(operation).populate(basePopulate);
    if (committed) return res.json({ success: true, data: committed });
    throw error;
  }

  const populated = await Subtask.findById(subtask._id).populate(basePopulate);
  res.status(201).json({ success: true, data: populated });

  // A committed subtask must stay successful if a secondary publication fails.
  void Promise.allSettled([
    // Log activity
    Activity.create({
      type: 'subtask_created',
      description: `Created subtask "${subtask.title}"`,
      user: req.user.id,
      board: boardId,
      card: taskId,
      subtask: subtask._id,
      contextType: 'subtask',
      metadata: {
        subtaskTitle: subtask.title,
        title: subtask.title
      }
    }),

    // Update stats then emit socket with updated stats
    (async () => {
      await refreshCardHierarchyStats(taskId);
      const updatedCard = await Card.findById(taskId).select('subtaskStats').lean();
      await emitToBoard(String(boardId), 'hierarchy-subtask-changed', {
        type: 'created',
        taskId,
        subtask: populated,
        subtaskStats: updatedCard?.subtaskStats || null
      });
    })(),

    // Chat webhook
    Promise.resolve().then(() => chatHooks.onSubtaskCreated(subtask, card, card.board, req.user))
  ]).then(results => {
    for (const result of results) if (result.status === 'rejected') console.error('Subtask follow-up failed:', result.reason?.message);
  });

});

export const updateSubtask = asyncHandler(async (req, res, next) => {
  await authorizeTaskPatch(req, 'subtask', req.params.id);
  req.body = strictUpdate(req.body, SUBTASK_UPDATE_FIELDS);
  let subtask = await Subtask.findById(req.params.id).select('+recurrenceDispatchAt').populate('task').populate('board');
  if (!subtask) {
    return next(new ErrorResponse('Subtask not found', 404));
  }

  const oldSubtask = { ...subtask.toObject() };
  const taskId = subtask.task?._id || subtask.task;
  const boardId = subtask.board?._id || subtask.board;

  /**
   * Process time tracking updates with strict ownership preservation
   * Uses centralized utility for consistent ownership rules across all entities
   * 
   * CRITICAL RULES:
   * - Only the creator can edit/delete their entries
   * - Other users' entries are always preserved
   * - New entries are always assigned to req.user
   */
  const currentUser = { id: req.user.id, name: req.user.name };
  const timeEntryWarnings = [];

  // Process time entries with try-catch for validation errors
  let processedEstimationTime, processedLoggedTime, processedBilledTime;
  try {
    if (req.body.estimationTime !== undefined) {
      const result = processTimeEntriesWithOwnership(
        req.body.estimationTime,
        subtask.estimationTime,
        currentUser,
        'estimation'
      );
      processedEstimationTime = result.entries;
      if (result.errors.length > 0) {
        timeEntryWarnings.push(...result.errors);
      }
    } else {
      processedEstimationTime = subtask.estimationTime;
    }
    
    if (req.body.loggedTime !== undefined) {
      const result = processTimeEntriesWithOwnership(
        req.body.loggedTime,
        subtask.loggedTime,
        currentUser,
        'logged'
      );
      processedLoggedTime = result.entries;
      if (result.errors.length > 0) {
        timeEntryWarnings.push(...result.errors);
      }
    } else {
      processedLoggedTime = subtask.loggedTime;
    }
    
    if (req.body.billedTime !== undefined) {
      const result = processTimeEntriesWithOwnership(
        req.body.billedTime,
        subtask.billedTime,
        currentUser,
        'billed'
      );
      processedBilledTime = result.entries;
      if (result.errors.length > 0) {
        timeEntryWarnings.push(...result.errors);
      }
    } else {
      processedBilledTime = subtask.billedTime;
    }
  } catch (validationError) {
    return res.status(400).json({
      success: false,
      error: validationError.message
    });
  }

  const updates = {
    title: req.body.title ?? subtask.title,
    description: req.body.description ?? subtask.description,
    status: req.body.status ?? subtask.status,
    priority: req.body.priority ?? subtask.priority,
    assignees: req.body.assignees ?? subtask.assignees,
    watchers: req.body.watchers ?? subtask.watchers,
    tags: req.body.tags ?? subtask.tags,
    dueDate: req.body.dueDate ?? subtask.dueDate,
    startDate: req.body.startDate ?? subtask.startDate,
    attachments: req.body.attachments ?? subtask.attachments,
    colorToken: req.body.colorToken ?? subtask.colorToken,
    estimationTime: processedEstimationTime,
    loggedTime: processedLoggedTime,
    billedTime: processedBilledTime,
    updatedBy: req.user.id
  };

  if (req.body.order !== undefined) {
    updates.order = req.body.order;
  }

  const completionRecurrence = await planCompletionRecurrence(subtask, updates.status);
  if (completionRecurrence) updates.recurrenceDispatchAt = completionRecurrence.dueAt;

  const hasNonTrackedTimeChanges = hasEffectiveFieldChanges(
    req.body,
    oldSubtask,
    updates,
    (field) => !CHAT_TRACKED_TIME_FIELDS.has(field)
  );

  subtask = await versionedTaskUpdate(Subtask, {
    entityId: req.params.id, updates, previous: oldSubtask, entityType: 'subtask_description',
    actorId: req.user.id, populate: basePopulate, expectedRevision: req.expectedRevision
  });

  // Send response immediately for better UX
  res.status(200).json({
    success: true,
    data: subtask
  });

  // Execute background tasks after response is sent
  executeBackgroundTasks([
    // Batch activity logging
    async () => {
      const activities = [];
      const baseActivity = {
        user: req.user.id,
        board: boardId,
        card: taskId,
        subtask: subtask._id,
        contextType: 'subtask'
      };

      if (oldSubtask.title !== subtask.title) {
        activities.push({
          ...baseActivity,
          type: 'title_changed',
          description: `Changed title from "${oldSubtask.title}" to "${subtask.title}"`
        });
      }
      if (oldSubtask.status !== subtask.status) {
        activities.push({
          ...baseActivity,
          type: 'status_changed',
          description: `Changed status from ${oldSubtask.status} to ${subtask.status}`
        });
        if (subtask.status === 'done' || subtask.status === 'closed') {
          if (completionRecurrence) {
            try { await enqueueCompletedSubtask(subtask, completionRecurrence); }
            catch (error) { logger.warn('Recurring completion will retry from MongoDB', { code: error.code || error.name }); }
          }

          // Send Slack/Chat notification for subtask completion — ensure board has department
          const parentTask = await Card.findById(taskId).populate('board', 'name department');
          if (parentTask) {
            slackHooks.onSubtaskCompleted(subtask, parentTask, parentTask.board, req.user).catch(console.error);
            chatHooks.onSubtaskCompleted(subtask, parentTask, parentTask.board, req.user).catch(console.error);

            // Check if all subtasks are completed
            const remainingSubtasks = await Subtask.countDocuments({
              task: taskId,
              status: { $nin: ['done', 'closed'] }
            });
            if (remainingSubtasks === 0) {
              slackHooks.onAllSubtasksCompleted(parentTask, parentTask.board, req.user).catch(console.error);
            }
          }
        }
      }
      if (oldSubtask.priority !== subtask.priority) {
        activities.push({
          ...baseActivity,
          type: 'priority_changed',
          description: `Changed priority from ${oldSubtask.priority} to ${subtask.priority}`
        });
      }
      if (oldSubtask.description !== subtask.description) {
        activities.push({
          ...baseActivity,
          type: 'description_changed',
          description: 'Updated the description'
        });
      }
      if (oldSubtask.dueDate?.toString() !== subtask.dueDate?.toString()) {
        activities.push({
          ...baseActivity,
          type: 'due_date_changed',
          description: `Changed due date to ${subtask.dueDate}`
        });
      }
      if (JSON.stringify(oldSubtask.assignees) !== JSON.stringify(subtask.assignees)) {
        activities.push({
          ...baseActivity,
          type: 'member_added',
          description: 'Updated assignees'
        });

        // Emit real-time project-access-changed for newly added/removed assignees
        const oldIds = (oldSubtask.assignees || []).map(a => a.toString());
        const newIds = (subtask.assignees || []).map(a => a?._id?.toString() ?? a.toString());
        const boardIdStr = boardId.toString();
        for (const id of newIds.filter(id => !oldIds.includes(id))) {
          emitToUser(id, 'user:project-access-changed', { action: 'added', boardId: boardIdStr, source: 'subtask' });
        }
        for (const id of oldIds.filter(id => !newIds.includes(id))) {
          emitToUser(id, 'user:project-access-changed', { action: 'removed', boardId: boardIdStr, source: 'subtask' });
        }
        chatHooks.onProjectMembershipChanged(
          boardId,
          req.user,
          'subtask_assignees_changed',
        ).catch(console.error);

        const newlyAddedIds = newIds.filter((id) => !oldIds.includes(id));
        if (newlyAddedIds.length > 0) {
          const parentTask = await Card.findById(taskId).populate('board', 'name department');
          if (parentTask) {
            chatHooks.onSubtaskAssigned(subtask, newlyAddedIds, parentTask, parentTask.board, req.user).catch(console.error);
          }
        }
      }
      if (JSON.stringify(oldSubtask.loggedTime) !== JSON.stringify(subtask.loggedTime)) {
        activities.push({
          ...baseActivity,
          type: 'time_logged',
          description: 'Updated logged time'
        });
      }

      if (activities.length > 0) {
        await batchCreateActivities(activities);

        const parentTaskForNotify = await Card.findById(taskId).select('board title');
        if (parentTaskForNotify) {
          notificationService.notifySubtaskUpdated(subtask, parentTaskForNotify, req.user.id, {
            status: oldSubtask.status !== subtask.status ? subtask.status : undefined,
            changedFields: activities.map(a => a.type)
          }).catch(console.error);
        }
      }
    },

    // Refresh hierarchy stats, then emit socket event with updated stats
    async () => {
      await refreshCardHierarchyStats(taskId);
      const updatedCard = await Card.findById(taskId).select('subtaskStats').lean();
      emitToBoard(boardId.toString(), 'hierarchy-subtask-changed', {
        type: 'updated',
        taskId: taskId.toString(),
        subtask,
        subtaskStats: updatedCard?.subtaskStats || null
      });
    },

    // Emit finance data refresh for time tracking changes
    () => {
      if (req.body.loggedTime !== undefined || req.body.billedTime !== undefined) {
        emitFinanceDataRefresh({
          changeType: req.body.billedTime !== undefined ? 'billed_time' : 'logged_time',
          subtaskId: subtask._id.toString(),
          cardId: taskId.toString(),
          boardId: boardId.toString()
        });
      }
    }
    ,
    // Chat webhooks for subtask updates and tracked time diffs
    async () => {
      if (!hasNonTrackedTimeChanges && req.body.loggedTime === undefined && req.body.estimationTime === undefined) {
        return;
      }

      try {
        const parentTask = await Card.findById(taskId).populate('board', 'name department');
        const taskData = parentTask || { _id: taskId, title: oldSubtask.task?.title || '', board: boardId };
        const boardData = parentTask?.board || oldSubtask.board || { _id: boardId, name: '', department: null };

        if (req.body.loggedTime !== undefined) {
          await emitTimeEntryDiffs({
            previousEntries: oldSubtask.loggedTime,
            currentEntries: subtask.loggedTime,
            entryType: 'logged',
            entityType: 'subtask',
            entity: subtask,
            task: taskData,
            subtask,
            board: boardData,
            actor: req.user,
          });
        }

        if (req.body.estimationTime !== undefined) {
          await emitTimeEntryDiffs({
            previousEntries: oldSubtask.estimationTime,
            currentEntries: subtask.estimationTime,
            entryType: 'estimation',
            entityType: 'subtask',
            entity: subtask,
            task: taskData,
            subtask,
            board: boardData,
            actor: req.user,
          });
        }

        if (hasNonTrackedTimeChanges && parentTask) {
          chatHooks.onSubtaskUpdated(subtask, parentTask, boardData, req.user).catch(console.error);
        }
      } catch (err) {
        console.error('Failed to dispatch subtask time-tracking webhooks', err);
      }
    }
  ]);
});

export const deleteSubtask = asyncHandler(async (req, res, next) => {
  await authorizeProjectResource(req, 'subtask', req.params.id, 'task.delete');
  const subtask = await Subtask.findById(req.params.id);
  if (!subtask) {
    return next(new ErrorResponse('Subtask not found', 404));
  }

  const hasAccess = await canUserAccessBoard(subtask.board, req.user);
  if (!hasAccess) {
    return next(new ErrorResponse('Not authorized to access this project resource', 403));
  }

  await deleteResource('subtask', subtask._id, { actor: req.user });

  const subtaskTitle = subtask.title;
  const taskId = subtask.task;
  const boardId = subtask.board;



  // Log activity
  await Activity.create({
    type: 'subtask_deleted',
    description: `Deleted subtask "${subtaskTitle}"`,
    user: req.user.id,
    board: boardId,
    card: taskId,
    subtask: subtask._id,
    contextType: 'subtask',
    metadata: {
      subtaskTitle
    }
  });

  await refreshCardHierarchyStats(taskId);

  const updatedCard = await Card.findById(taskId).select('subtaskStats').lean();
  emitToBoard(boardId.toString(), 'hierarchy-subtask-changed', {
    type: 'deleted',
    taskId: taskId.toString(),
    subtaskId: subtask._id,
    subtaskStats: updatedCard?.subtaskStats || null
  });

  // Chat webhook for subtask deletion
  try {
    const parentTask = await Card.findById(taskId).populate('board', 'name department');
    if (parentTask) {
      chatHooks.onSubtaskDeleted(
        { _id: subtask._id, title: subtaskTitle },
        parentTask,
        parentTask.board,
        req.user
      ).catch(console.error);
    } else {
      chatHooks.onSubtaskDeleted(
        { _id: subtask._id, title: subtaskTitle },
        { _id: taskId },
        { _id: boardId },
        req.user
      ).catch(console.error);
    }
  } catch (err) {
    console.error('Failed to dispatch subtask.deleted webhook', err);
    chatHooks.onSubtaskDeleted(
      { _id: subtask._id, title: subtaskTitle },
      { _id: taskId },
      { _id: boardId },
      req.user
    ).catch(console.error);
  }

  res.status(200).json({
    success: true,
    message: 'Subtask deleted'
  });
});

export const reorderSubtasks = asyncHandler(async (req, res, next) => {
  await authorizeProjectResource(req, 'task', req.params.taskId, 'task.move');
  const { taskId } = req.params;
  const { orderedIds } = req.body;

  if (!Array.isArray(orderedIds)) {
    return next(new ErrorResponse('orderedIds array is required', 400));
  }

  const updates = orderedIds.map((subtaskId, idx) =>
    Subtask.findByIdAndUpdate(subtaskId, { order: idx })
  );
  await Promise.all(updates);

  const subtasks = await getOrderedSubtasks(taskId);
  const card = await Card.findById(taskId);

  emitToBoard(card.board.toString(), 'hierarchy-subtask-changed', {
    type: 'reordered',
    taskId,
    subtasks
  });

  res.status(200).json({
    success: true,
    data: subtasks
  });
});

// @desc    Get subtask activity logs
// @route   GET /api/subtasks/:id/activity
// @access  Private
export const getSubtaskActivity = asyncHandler(async (req, res, next) => {
  await authorizeProjectResource(req, 'subtask', req.params.id, 'task.view');
  const { id } = req.params;
  const { limit = 100, page = 1 } = req.query;

  // Verify subtask exists
  const subtask = await Subtask.findById(id);
  if (!subtask) {
    return next(new ErrorResponse('Subtask not found', 404));
  }

  // Get all activities for this subtask - filter by both subtask reference and contextType
  const activities = await Activity.find({ 
    subtask: id,
    contextType: 'subtask'
  })
    .populate('user', 'name email avatar')
    .sort({ createdAt: -1 })
    .limit(boundedInteger(limit, 100, 200))
    .skip((pageNumber(page) - 1) * boundedInteger(limit, 100, 200));

  const total = await Activity.countDocuments({ 
    subtask: id,
    contextType: 'subtask'
  });

  res.status(200).json({
    success: true,
    count: activities.length,
    total,
    page: pageNumber(page),
    pages: Math.ceil(total / boundedInteger(limit, 100, 200)),
    data: activities,
  });
});

// @desc    Add time tracking entry
// @route   POST /api/subtasks/:id/time-tracking
// @access  Private
export const addTimeEntry = asyncHandler(async (req, res, next) => {
  await authorizeProjectResource(req, 'subtask', req.params.id, 'time.log');
  const { id } = req.params;
  const { type, entry } = req.body;

  if (!['estimation', 'logged', 'billed'].includes(type)) {
    return next(new ErrorResponse('Invalid time entry type', 400));
  }

  const subtask = await Subtask.findById(id);
  if (!subtask) {
    return next(new ErrorResponse('Subtask not found', 404));
  }

  const fieldName = `${type}Time`;
  
  const newEntry = {
    ...entry,
    user: req.user.id,
    _id: new mongoose.Types.ObjectId()
  };

  if (newEntry.hours) newEntry.hours = parseInt(newEntry.hours) || 0;
  if (newEntry.minutes) newEntry.minutes = parseInt(newEntry.minutes) || 0;

  subtask[fieldName].push(newEntry);
  await subtask.save();

  await subtask.populate(`${fieldName}.user`, 'name email avatar');
  const addedEntry = subtask[fieldName].find(e => e._id.toString() === newEntry._id.toString());
  
  await Activity.create({
    type: 'time_logged',
    description: `Added ${type} time entry (${newEntry.hours}h ${newEntry.minutes}m)`,
    user: req.user.id,
    board: subtask.board,
    card: subtask.task,
    subtask: subtask._id,
    contextType: 'subtask',
    metadata: {
        timeType: type,
        hours: newEntry.hours,
        minutes: newEntry.minutes
    }
  });

  // Emit event
  const fullSubtask = await Subtask.findById(id).populate(basePopulate);
  emitToBoard(subtask.board.toString(), 'hierarchy-subtask-changed', {
    type: 'updated',
    subtask: fullSubtask
  });
  
  refreshCardHierarchyStats(subtask.task);

  if (type === 'logged' || type === 'billed') {
    emitFinanceDataRefresh({
      changeType: type === 'billed' ? 'billed_time' : 'logged_time',
      subtaskId: subtask._id.toString(),
      cardId: subtask.task.toString(),
      boardId: subtask.board.toString()
    });
  }

  await emitSubtaskTimeTrackingWebhook({
    operation: 'added',
    entryType: type,
    subtask,
    actor: req.user,
    currentEntry: addedEntry,
  }).catch((error) => {
    console.error('Failed to dispatch subtask time-entry webhook:', error);
  });

  res.status(200).json({
    success: true,
    data: addedEntry
  });
});

// @desc    Update time tracking entry
// @route   PUT /api/subtasks/:id/time-tracking/:entryId
// @access  Private
export const updateTimeEntry = asyncHandler(async (req, res, next) => {
  await authorizeProjectResource(req, 'subtask', req.params.id, 'time.log');
  const { id, entryId } = req.params;
  const { type, updates } = req.body;

  if (!['estimation', 'logged', 'billed'].includes(type)) {
    return next(new ErrorResponse('Invalid time entry type', 400));
  }

  const subtask = await Subtask.findById(id);
  if (!subtask) {
    return next(new ErrorResponse('Subtask not found', 404));
  }

  const fieldName = `${type}Time`;
  const entryIndex = subtask[fieldName].findIndex(e => e._id.toString() === entryId);

  if (entryIndex === -1) {
    return next(new ErrorResponse('Time entry not found', 404));
  }

  const entry = subtask[fieldName][entryIndex];
    const previousEntry = entry.toObject();

  if (entry.user.toString() !== req.user.id.toString()) {
     return next(new ErrorResponse('Not authorized to update this time entry', 403));
  }

  if (updates.hours !== undefined) entry.hours = parseInt(updates.hours) || 0;
  if (updates.minutes !== undefined) entry.minutes = parseInt(updates.minutes) || 0;
  if (updates.date !== undefined) entry.date = updates.date;
  if (updates.reason !== undefined && type === 'estimation') entry.reason = updates.reason;
  if (updates.description !== undefined && type !== 'estimation') entry.description = updates.description;

  await subtask.save();
  await subtask.populate(`${fieldName}.user`, 'name email avatar');
  const updatedEntry = subtask[fieldName][entryIndex];

  await Activity.create({
    type: 'time_logged',
    description: `Updated ${type} time entry`,
    user: req.user.id,
    board: subtask.board,
    card: subtask.task,
    subtask: subtask._id,
    contextType: 'subtask'
  });

  const fullSubtask = await Subtask.findById(id).populate(basePopulate);
  emitToBoard(subtask.board.toString(), 'hierarchy-subtask-changed', {
    type: 'updated',
    subtask: fullSubtask
  });

  refreshCardHierarchyStats(subtask.task);
  
  if (type === 'logged' || type === 'billed') {
    emitFinanceDataRefresh({
      changeType: type === 'billed' ? 'billed_time' : 'logged_time',
      subtaskId: subtask._id.toString(),
      cardId: subtask.task.toString(),
      boardId: subtask.board.toString()
    });
  }

  await emitSubtaskTimeTrackingWebhook({
    operation: 'updated',
    entryType: type,
    subtask,
    actor: req.user,
    previousEntry,
    currentEntry: updatedEntry,
  }).catch((error) => {
    console.error('Failed to dispatch subtask time-entry webhook:', error);
  });

  res.status(200).json({
    success: true,
    data: updatedEntry
  });
});

// @desc    Delete time tracking entry
// @route   DELETE /api/subtasks/:id/time-tracking/:entryId
// @access  Private
export const deleteTimeEntry = asyncHandler(async (req, res, next) => {
  await authorizeProjectResource(req, 'subtask', req.params.id, 'time.log');
  const { id, entryId } = req.params;
  const { type } = req.query;

  if (!['estimation', 'logged', 'billed'].includes(type)) {
    return next(new ErrorResponse('Invalid time entry type', 400));
  }

  const subtask = await Subtask.findById(id);
  if (!subtask) {
    return next(new ErrorResponse('Subtask not found', 404));
  }

  const fieldName = `${type}Time`;
  const entryIndex = subtask[fieldName].findIndex(e => e._id.toString() === entryId);

  if (entryIndex === -1) {
    return next(new ErrorResponse('Time entry not found', 404));
  }

  const entry = subtask[fieldName][entryIndex];
    const previousEntry = entry.toObject();

  if (entry.user.toString() !== req.user.id.toString()) {
     return next(new ErrorResponse('Not authorized to delete this time entry', 403));
  }

  subtask[fieldName].splice(entryIndex, 1);
  await subtask.save();

  await Activity.create({
    type: 'time_logged',
    description: `Deleted ${type} time entry`,
    user: req.user.id,
    board: subtask.board,
    card: subtask.task,
    subtask: subtask._id,
    contextType: 'subtask'
  });

  const fullSubtask = await Subtask.findById(id).populate(basePopulate);
  emitToBoard(subtask.board.toString(), 'hierarchy-subtask-changed', {
    type: 'updated',
    subtask: fullSubtask
  });

  refreshCardHierarchyStats(subtask.task);

  if (type === 'logged' || type === 'billed') {
    emitFinanceDataRefresh({
      changeType: type === 'billed' ? 'billed_time' : 'logged_time',
      subtaskId: subtask._id.toString(),
      cardId: subtask.task.toString(),
      boardId: subtask.board.toString()
    });
  }

  await emitSubtaskTimeTrackingWebhook({
    operation: 'deleted',
    entryType: type,
    subtask,
    actor: req.user,
    previousEntry,
  }).catch((error) => {
    console.error('Failed to dispatch subtask time-entry webhook:', error);
  });

  res.status(200).json({
    success: true,
    data: { _id: entryId }
  });
});

// Helper: Re-map labels from source board to destination board
const remapLabels = async (labelIds, sourceBoardId, destBoardId) => {
  if (!labelIds || labelIds.length === 0) return [];
  if (sourceBoardId.toString() === destBoardId.toString()) return labelIds;
  const sourceLabels = await Label.find({ _id: { $in: labelIds } }).lean();
  const newLabelIds = [];
  for (const sl of sourceLabels) {
    const dl = await Label.findOneAndUpdate(
      { board: destBoardId, name: sl.name, color: sl.color },
      { $setOnInsert: { board: destBoardId, name: sl.name, color: sl.color, createdBy: sl.createdBy } },
      { upsert: true, returnDocument: 'after' }
    );
    newLabelIds.push(dl._id);
  }
  return newLabelIds;
};

// @desc    Promote subtask to a normal card (copy/move from subtask detail)
// @route   POST /api/subtasks/:id/promote
// @access  Private (Admin/Manager)
export const promoteSubtask = asyncHandler(async (req, res) => {
  await authorizeProjectResource(req, 'subtask', req.params.id, 'task.copy_move_cross');
  await authorizeProjectResource(req, 'subtask', req.params.id, 'task.delete');
  const { destinationBoardId, destinationListId, options = {} } = req.body;
  await authorizeDestination(req, destinationBoardId, destinationListId);
  const { card, source } = await copyTaskHierarchy('subtask', req.params.id, { boardId: destinationBoardId, listId: destinationListId, actor: req.user, options, promote: true });
  await refreshCardHierarchyStats(source.task);
  const populatedCard = await Card.findById(card._id).populate('assignees', 'name email avatar').populate('members', 'name email avatar').populate('createdBy', 'name email avatar').lean();
  const parent = await Card.findById(source.task).select('subtaskStats').lean();
  emitToBoard(String(source.board), 'hierarchy-subtask-changed', { type: 'deleted', taskId: source.task, subtaskId: source._id, subtaskStats: parent?.subtaskStats });
  emitToBoard(destinationBoardId, 'task-copied', { card: populatedCard, listId: destinationListId, copiedBy: { id: req.user.id, name: req.user.name }, isPromotion: true });
  res.status(201).json({ success: true, data: populatedCard, message: 'Subtask promoted to task successfully' });
});
