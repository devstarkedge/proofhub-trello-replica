import mongoose from 'mongoose';
import { serializeTrackingWrite, withTrackingTransaction } from './tracking.writes.js';
import { enqueueAttendanceReport, requestAttendanceReportDelivery } from '../../services/chat/attendanceReporting.service.js';
import { invalidateTrackingReads } from './tracking.readCache.js';
import { randomUUID, createHash } from 'node:crypto';
import Board from '../../models/Board.js';
import Card from '../../models/Card.js';
import List from '../../models/List.js';
import WorkspaceMembership from '../../models/WorkspaceMembership.js';
import AttendanceSession from '../attendance/attendanceSession.model.js';
import { legacyHardCutoff } from '../attendance/attendanceActivity.service.js';
import { id } from '../../authz/engine.js';
import { can, trackingContext, trackingProjectFields, withTrackingProjects } from './tracking.authorization.js';
import { getActiveWorkspaceId, run } from '../workspaces/workspaceContext.js';
import { emitToUser } from '../../realtime/emitters.js';
import { TrackingPolicy, WorkSession, TrackingDevice, TrackingCaptureLease, TaskAssignmentEvent, ActivityInterval,TrackingAgenda } from './tracking.models.js';
import { assertTimeline, closeTimeline, linkAssignment, endAssignment, summarize } from './tracking.timeline.js';
import { trackingVisibility, departmentsOf, historicalDepartmentScope,trackingRole } from './tracking.visibility.js';
import {enqueueAttendanceEvent} from '../attendance/attendanceEvents.service.js';
import { readWorkBreak, workBreakWindowsInRange, officeTimeMilliseconds, firstWorkBreak, workBreakState, pauseForWorkBreak, refreshWorkBreakPause, SCHEDULED_WORK_BREAK } from '../attendance/attendanceWorkBreak.js';

export function fail(message, statusCode = 400, code = 'TRACKING_INVALID') {
  const error = new Error(message); Object.assign(error, { statusCode, code }); throw error;
}
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const objectId = value => {
  if (!mongoose.isValidObjectId(value)) fail('Invalid record identifier');
  return value;
};
export async function contextFor(workspaceId, userId, options) {
  const ctx = await trackingContext(workspaceId, userId, options);
  if (ctx.status !== 'active' || ctx.kind === 'guest') fail('Active workspace membership required', 403);
  return ctx;
}

// A bounded list of already-located session records needs only its owners
// and linked projects. The existing visibility policy still authorizes them.
export async function contextForTrackingRecords(workspaceId, viewerId, sessions) {
  const related = sessions.filter(session => id(session.user) !== id(viewerId));
  const projectIds = [...new Set(related.flatMap(session => (session.segments || [])
    .flatMap(segment => [segment.project, segment.attributedProject])).map(id).filter(Boolean))];
  const projectRecords = projectIds.length ? await Board.find({ workspaceId, _id: { $in: projectIds }, isDeleted: { $ne: true } })
    .select(trackingProjectFields).lean() : [];
  const memberIds = [...new Set([id(viewerId), ...related.map(session => id(session.user))])];
  return contextFor(workspaceId, viewerId, { readOnly: true, memberIds, projectRecords });
}
export async function policyFor(workspaceId, dbSession = null) {
  const defaults={workspaceId,monitoringEnabled:true,intervalSeconds:600,idleThresholdSeconds:60,retentionDays:365,includePreAssignment:false,revision:1,monitors:'primary',blur:false,excludedDisplayIds:[],excludeWindowTitles:[],personalPauseEnabled:true,remindersEnabled:false,reminderDelayMinutes:15,reminderCooldownMinutes:60};
  const stored=await TrackingPolicy.findOne({workspaceId}).session(dbSession).lean();
  const policy={...defaults,...stored};
  if(!policy.configuredAt){policy.intervalSeconds=600;policy.retentionDays=365;}
  policy.enabled=Boolean(policy.enabled&&policy.configuredAt);
  policy.activationState=policy.enabled?'ENABLED':policy.configuredAt?'CONFIGURED_DISABLED':'NOT_CONFIGURED';
  return policy;
}
export async function workOptions(workspaceId, userId, projectId = null, page = {}) {
  // Bound both the database materialization and the response. Authorization is
  // still evaluated on every returned resource and again on work submission.
  const optionId = (value, field) => {
    if (value == null || value === '') return null;
    if (!mongoose.isObjectIdOrHexString(value)) fail(`Invalid ${field} identifier`);
    return value;
  };
  projectId = optionId(projectId, 'project');
  const limit = 50, cursor = optionId(page.cursor, 'project cursor'), taskCursor = optionId(page.taskCursor, 'task cursor');
  const base = await contextFor(workspaceId, userId, {includeProjects:false});
  const result={workspaceId,userId,projects:[],tasks:[],lists:[],canTrack:false,canCreateTasks:false,nextProjectCursor:null,nextTaskCursor:null};
  if (!can(base,'tracking.log',{workspaceId,user:userId}) || !(await policyFor(workspaceId)).enabled) return result;
  const member=await WorkspaceMembership.findOne({workspace:workspaceId,user:userId,status:'active'}).lean(),role=await trackingRole(member,workspaceId);
  result.canTrack=true;result.canCreateTasks=['admin','manager'].includes(role);
  const create=page.mode==='CREATE'&&result.canCreateTasks;
  const assigned=projectId?[]:await Card.distinct('board',{workspaceId,assignees:userId,isArchived:{$ne:true}});
  const query={workspaceId,isDeleted:{$ne:true}};
  if(projectId)query._id=projectId;
  else if(!create)query._id={$in:assigned,...(cursor?{$gt:cursor}:{})};
  else if(cursor)query._id={$gt:cursor};
  const candidates=await Board.find(query).select('_id workspaceId name visibility owner members managers guests department team').sort({_id:1}).limit(limit+1).lean();
  const batch=candidates.slice(0,limit);
  const ctx=await withTrackingProjects(base,batch);
  const projects=batch.filter(p=>can(ctx,'project.view',p));
  const canCreate=p=>result.canCreateTasks&&can(ctx,'task.create',{workspaceId,project:p,board:p._id,createdBy:userId})&&can(ctx,'task.assign',{workspaceId,project:p,board:p._id,createdBy:userId});
  result.projects=projects.filter(p=>!create||canCreate(p)).map(p=>({_id:p._id,name:p.name,hasAssignedTasks:projectId?true:assigned.some(b=>id(b)===id(p._id)),canCreate:canCreate(p)}));
  if(!projectId&&candidates.length>limit)result.nextProjectCursor=id(batch.at(-1)._id);
  const eligible=projects.filter(p=>result.projects.some(option=>id(option._id)===id(p._id)));
  const project=projectId?projects.find(p=>id(p._id)===id(projectId)):eligible.find(p=>assigned.some(b=>id(b)===id(p._id)))||(create?eligible[0]:null);
  if(projectId&&!project)fail('Project not found',404);
  if(!project)return result;
  result.projectId=id(project._id);
  const tasks=await Card.find({workspaceId,board:project._id,assignees:userId,isArchived:{$ne:true},...(taskCursor?{_id:{$gt:taskCursor}}:{})}).select('_id workspaceId board title assignees members createdBy').sort({_id:1}).limit(limit+1).lean();
  result.tasks=tasks.slice(0,limit).filter(t=>can(ctx,'task.view',{...t,project,taskResource:t})&&can(ctx,'time.log',{...t,project,taskResource:t})).map(t=>({_id:t._id,title:t.title,assigned:true}));
  if(tasks.length>limit)result.nextTaskCursor=id(tasks[limit-1]._id);
  if(canCreate(project))result.lists=await List.find({workspaceId,board:project._id}).select('_id title').sort({position:1}).lean();
  return result;
}
export async function validateSelection({ workspaceId, userId, selection, dbSession = null, context = null, policy: resolvedPolicy = null }) {
  if (!selection || selection.mode === 'ATTENDANCE_ONLY') return null;
  if (!['ASSIGNED', 'INDIVIDUAL'].includes(selection.mode)) fail('Select assigned task, individual work, or attendance only');
  const project = selection.mode==='INDIVIDUAL'&&selection.agendaId ? null : await Board.findOne({ _id: objectId(selection.projectId), workspaceId }).session(dbSession).lean();
  const ctx = context || await contextFor(workspaceId, userId, {includeProjects:Boolean(project),projectRecords:project?[project]:[]}), policy = resolvedPolicy || await policyFor(workspaceId, dbSession);
  if(context&&project)await withTrackingProjects(ctx,[project],{loadAssignmentData:false});
  if (!policy.enabled || !can(ctx, 'tracking.log', { workspaceId, user: userId })) fail('Work tracking is not permitted', 403);
  if(selection.mode==='INDIVIDUAL'&&selection.agendaId){
    const agenda=await TrackingAgenda.findOne({_id:objectId(selection.agendaId),workspaceId,archivedAt:null}).session(dbSession).lean();
    if(!agenda)fail('Agenda not found',404);
    if(typeof selection.description!=='string'||!selection.description.trim()||selection.description.trim().length>1000)fail('Describe what you are working on (1–1000 characters)');
    return {kind:'INDIVIDUAL',agenda:agenda._id,agendaTitle:agenda.title,description:selection.description.trim(),project:null,task:null};
  }
  if(selection.mode==='INDIVIDUAL'&&!selection.candidateTaskId)fail('Choose an agenda and describe what you are working on');
  if (!project || !can(ctx, 'project.view', project)) fail('Project not found', 404);
  let task = null;
  const taskId = selection.mode === 'ASSIGNED' ? selection.taskId : selection.candidateTaskId;
  if (taskId) {
    task = await Card.findOne({ _id: objectId(taskId), workspaceId, board: project._id, isArchived: { $ne: true } }).select('+assignmentEvents').session(dbSession).lean();
    if (!task || !can(ctx, 'task.view', { ...task, project, taskResource: task })) fail('Task not found', 404);
  }
  if (selection.mode === 'ASSIGNED' && (!task || !(task.assignees||[]).some(u => id(u) === id(userId)) || !can(ctx, 'time.log', { ...task, project, taskResource: task }))) fail('Choose a task currently assigned to you', 403);
  if (selection.mode === 'INDIVIDUAL' && task?.assignees?.length) fail('Candidate task must be unassigned; select Assigned task to work on an assigned task');
  const assignment=selection.mode==='ASSIGNED'?[...(task.assignmentEvents||[])].reverse().find(e=>e.type==='ASSIGNED'&&id(e.user)===id(userId)&&id(e.project)===id(project._id)):null;
  return { kind: selection.mode === 'ASSIGNED' ? 'TASK' : 'INDIVIDUAL', project: project._id, projectName: project.name,
    task: selection.mode === 'ASSIGNED' ? task._id : null, taskTitle: selection.mode === 'ASSIGNED' ? task.title : null,
    candidateTask: selection.mode === 'INDIVIDUAL' ? task?._id || null : null,
    assignedAt:assignment?.at || null, assignmentEventId:assignment?.id || null };
}
function pushAudit(session, type, at, actor, detail = '') {
  session.audit = session.audit || [];
  session.audit.push({ id: randomUUID(), type, at, actor, detail });
}
export async function emitChanged(session,{strict=false}={}) {
  await invalidateTrackingReads(session.workspaceId);
  if (!session) return;
  try { emitToUser(session.user, 'tracking:changed', { workspaceId: session.workspaceId, userId:session.user, sessionId: session._id, revision: session.revision, status:session.status,endedAt:session.endedAt }, session.workspaceId); } catch(error) { if(strict)throw error; }
  // Reuse personal workspace rooms; report updates never broadcast private
  // task/session identifiers to unrelated employees or custom roles.
  try{
    for await(const member of WorkspaceMembership.find({workspace:session.workspaceId,status:'active',user:{$ne:session.user}}).select('user').cursor()){
      try{
        if(!await trackingVisibility(session.workspaceId,member.user,session.user,session.departmentIdsAtStart))continue;
        await authorizeRecord(await contextFor(session.workspaceId,member.user),session);
        emitToUser(member.user,'tracking:changed',{workspaceId:session.workspaceId,userId:session.user,sessionId:session._id,revision:session.revision},session.workspaceId);
      }catch(error){if(strict&&!error.statusCode)throw error;}
    }
  }catch(error){if(strict)throw error;}
}
// Called inside the ORIGINAL attendance transaction, never instead of checkIn.
export async function startWithAttendance({ attendance, selection, dbSession }) {
  if (!selection) return null;
  const existing = await WorkSession.findOne({ workspaceId: attendance.workspaceId, attendanceSession: attendance._id }).session(dbSession);
  if (existing) return existing;
  const schedule = await readWorkBreak(attendance.workspaceId, attendance.checkInAt, dbSession);
  if (firstWorkBreak(schedule, attendance.checkInAt, attendance.checkInAt)) return null;
  const policy = await policyFor(attendance.workspaceId, dbSession);
  const member=await WorkspaceMembership.findOne({workspace:attendance.workspaceId,user:attendance.user}).session(dbSession).lean();
  const [created] = await WorkSession.create([{
    workspaceId: attendance.workspaceId, user: attendance.user, attendanceSession: attendance._id,
    departmentIdsAtStart:departmentsOf(member),
    workDateKey: attendance.workDateKey, startedAt: attendance.checkInAt, status: 'RUNNING',policyRevision:policy.revision, autoLogEligible: true,
    segments: [{ ...selection, startedAt: attendance.checkInAt }], includePreAssignment: policy.includePreAssignment,
    audit: [{ id: randomUUID(), type: 'STARTED', at: attendance.checkInAt, actor: attendance.user }]
  }], { session: dbSession });
  return created;
}
// Project the same timeline for the read-only preview and the checkout write.
export async function closeAttendanceWorkTimeline(session, attendance, at, dbSession, schedule) {
  const end = new Date(Math.min(+new Date(at), session.endedAt ? +new Date(session.endedAt) : Infinity));
  schedule ||= await readWorkBreak(attendance.workspaceId, attendance.checkInAt, dbSession);
  session.audit ||= [];
  if (pauseForWorkBreak(session, schedule, end)) pushAudit(session, 'SCHEDULED_WORK_BREAK', session.segments.at(-1).endedAt, session.user);
  refreshWorkBreakPause(session, schedule);
  if (session.autoLogEligible !== false && ['NORMAL_CHECKOUT', 'POST_SHIFT_INACTIVITY'].includes(attendance.closureReason)) {
    const taskIds = [...new Set(session.segments.filter(segment => segment.task).map(segment => id(segment.task)))];
    const tasks = taskIds.length ? await Card.find({ workspaceId: attendance.workspaceId, _id: { $in: taskIds } })
      .select('_id +assignmentEvents').session(dbSession).lean() : [];
    for (const task of tasks) {
      for (const event of task.assignmentEvents || []) {
        if (event.type === 'UNASSIGNED' && id(event.user) === id(session.user) && +event.at >= +session.startedAt && +event.at <= +end) {
          session.segments = endAssignment(session.segments, event, task);
        }
      }
    }
  }
  return closeTimeline(session, end);
}

export async function finalizeAttendanceWork(attendance, dbSession = null, schedule = null) {
  if(!dbSession){
    const transaction=await mongoose.startSession();let saved;
    try{await transaction.withTransaction(async()=>{saved=await finalizeAttendanceWork(attendance,transaction);});}finally{await transaction.endSession();}
    if(saved)await emitChanged(saved);return saved;
  }
  const at = attendance.checkOutAt || attendance.missedCheckoutCutoffAt || attendance.reconciledAt;
  if (!at) fail('Attendance closure requires an authoritative cutoff',500);
  const sessions=await WorkSession.find({workspaceId:attendance.workspaceId,user:attendance.user,attendanceSession:attendance._id}).session(dbSession).lean();
  let saved=null;
  for(const session of sessions){
    const auto = attendance.status === 'AUTO_CHECKOUT';
    const mustClip = auto && +session.endedAt > Math.max(+at, +session.startedAt);
    if(session.status!=='CLOSED'||!session.endedAt||mustClip||(session.segments||[]).some(s=>!s.endedAt)||(session.pauses||[]).some(p=>!p.endedAt)){
      await closeAttendanceWorkTimeline(session, attendance, at, dbSession, schedule);
      if(!(session.audit||[]).some(a=>a.type==='ATTENDANCE_CLOSED'))pushAudit(session,'ATTENDANCE_CLOSED',session.endedAt,session.user,attendance.closureReason||attendance.status);
      saved=await WorkSession.findOneAndUpdate({_id:session._id,workspaceId:session.workspaceId,revision:session.revision??{$exists:false}},
        {$set:{segments:session.segments,pauses:session.pauses||[],status:session.status,endedAt:session.endedAt,audit:session.audit},$inc:{revision:1}},{new:true,session:dbSession});
      if(!saved)fail('Work session changed concurrently; retry checkout',409);
    } else if (auto) saved = session;
  }
  const ids=sessions.map(s=>s._id);
  await TrackingDevice.updateMany({workspaceId:attendance.workspaceId,user:attendance.user,activeSession:{$in:ids}},{$set:{activeSession:null,leaseUntil:at,releasedAt:at,state:'awaiting-stop'}},{session:dbSession});
  // Retain the historical lease rows; only their future authorization is cut.
  await TrackingCaptureLease.updateMany({workspaceId:attendance.workspaceId,user:attendance.user,session:{$in:ids},endedAt:{$gt:at}},{$set:{endedAt:at}},{session:dbSession});
  return saved;
}
async function loadHeartbeatProjectAccess(ctx, session) {
  // Assignment events can only link segments on the same project, so these
  // IDs also cover every project checked after reconciliation changes a segment.
  const projectIds = [...new Set(session.segments.map(segment => id(segment.project)).filter(Boolean))];
  const projects = projectIds.length ? await Board.find({
    workspaceId: session.workspaceId, _id: { $in: projectIds }, isDeleted: { $ne: true }
  }).select(trackingProjectFields).lean() : [];
  return { ctx: await withTrackingProjects(ctx, projects), projects: new Map(projects.map(project => [id(project._id), project])) };
}

export async function reconcileSession(sessionId,prepared=null) {
  for (let attempt = 0; attempt < 5; attempt++) {
    // A projected read is not safe to write back: an omitted audit is not an
    // empty audit. Reload the whole revision before reconciling that snapshot.
    const cached=attempt===0&&(!prepared?.session||Array.isArray(prepared.session.audit))?prepared:null;
    const session = cached?.session || await WorkSession.findById(sessionId).lean();
    if (!session) return null;
    session.segments = session.segments || [];
    session.pauses = session.pauses || [];
    session.audit = session.audit || [];
    let heartbeatAccess;
    const ownerAccess = async () => {
      // Discard the prepared actor and project snapshot on a revision retry.
      if (cached?.heartbeatContext) return heartbeatAccess ??= loadHeartbeatProjectAccess(cached.heartbeatContext, session);
      return { ctx: cached?.ownerContext || await contextFor(session.workspaceId, session.user), projects: cached?.projects };
    };
    const attendance = cached?.attendance!==undefined?cached.attendance:await AttendanceSession.findById(session.attendanceSession).lean();
    let changed = false;
    if (session.status !== 'CLOSED') {
      const now = new Date();
      const cutoff = attendance?.checkOutAt || (attendance?.status === 'MISSED_CHECKOUT' ? attendance.missedCheckoutCutoffAt : legacyHardCutoff(attendance));
      const through = cutoff && +cutoff < +now ? cutoff : now;
      const schedule = prepared?.workBreak || await readWorkBreak(session.workspaceId, session.startedAt);
      if (pauseForWorkBreak(session, schedule, through)) {
        pushAudit(session, 'SCHEDULED_WORK_BREAK', session.segments.at(-1).endedAt, session.user);
        changed = true;
      }
      if (refreshWorkBreakPause(session, schedule)) changed = true;
    }
    const taskIds = [...new Set(session.segments.flatMap(s => [s.candidateTask, s.task]).filter(Boolean).map(id))];
    const tasks = cached?.tasks ? cached.tasks.filter(t=>taskIds.includes(id(t._id))).map(t=>({...t})) : taskIds.length ? await Card.find({ _id: { $in: taskIds } }).select('+assignmentEvents').lean() : [];
    const missing=taskIds.filter(taskId=>!(tasks||[]).some(t=>id(t._id)===taskId));
    if(missing.length){
      const archived=cached?.archived ? cached.archived.filter(e=>missing.includes(id(e.task))) : await TaskAssignmentEvent.find({task:{$in:missing}}).sort({at:1,sequence:1}).lean();
      for(const taskId of missing){const events=archived.filter(e=>id(e.task)===taskId);if(events.length)tasks.push({_id:taskId,
        title:events.at(-1).taskTitle,board:events[0].project,isArchived:true,assignees:[],assignmentEvents:events.map(e=>({...e,id:e.eventId}))});}
    }
    for (const task of (tasks || [])) for (const event of [...(task.assignmentEvents || [])].sort((a,b) => +new Date(a.at) - +new Date(b.at) || (a.sequence || 0)-(b.sequence || 0) || a.id.localeCompare(b.id))) {
      if (id(event.user) !== id(session.user)) continue;
      if ((session.audit || []).some(a => a.id === event.id)) continue;
      const before = JSON.stringify(session.segments);
      const linked = event.type === 'ASSIGNED' ? linkAssignment(session.segments, event, task) : endAssignment(session.segments, event, task);
      if (JSON.stringify(linked) === before) continue;
      // Permission is resolved fresh, never inferred from the outbox alone.
      if (event.type === 'ASSIGNED') {
        const { ctx, projects } = await ownerAccess();
        const project = projects ? projects.get(id(event.project)) : await Board.findById(event.project).lean();
        if (!project || !can(ctx, 'task.view', { ...task, project, taskResource: task }) || !can(ctx, 'time.log', { ...task, project, taskResource: task })) continue;
      }
      session.segments = linked;
      if (session.status === 'RUNNING' && !(session.segments || []).some(s => !s.endedAt)) session.status = 'PAUSED';
      session.audit.push({ id: event.id, type: event.type === 'ASSIGNED' ? 'CANDIDATE_ASSIGNED' : 'TASK_UNASSIGNED', at: event.at, actor: session.user, detail: id(task._id) });
      changed = true;
    }
    const legacyCutoff = legacyHardCutoff(attendance);
    if (session.status !== 'CLOSED' && attendance && (attendance.status !== 'ACTIVE' || legacyCutoff && +new Date(legacyCutoff) <= Date.now())) {
      closeTimeline(session, attendance.checkOutAt || attendance.missedCheckoutCutoffAt || attendance.reconciledAt);
      pushAudit(session, 'ATTENDANCE_CLOSED', session.endedAt, session.user); changed = true;
    }
    if (session.status === 'RUNNING') {
      const open = session.segments.find(s => !s.endedAt), policy = cached?.policy||await policyFor(session.workspaceId);
      let permitted = false;
      try {
        const { ctx, projects } = await ownerAccess();
        const project = open?.project ? (projects ? projects.get(id(open.project)) : await Board.findById(open.project).lean()) : null;
        const task = open?.kind === 'TASK' ? tasks.find(t => id(t._id) === id(open.task)) : null;
        permitted = policy.enabled && can(ctx, 'tracking.log', { workspaceId: session.workspaceId, user: session.user }) && (open?.agenda || project && can(ctx, 'project.view', project))
          && (open.kind !== 'TASK' || task && !task.isArchived && id(task.board) === id(open.project) && (task.assignees||[]).some(u => id(u) === id(session.user)) && can(ctx, 'time.log', { ...task, project, taskResource: task }));
      } catch (e) { if (e.statusCode !== 403) throw e; }
      if (!permitted && open) {
        open.endedAt = new Date(Math.max(!policy.enabled&&policy.disabledAt?+new Date(policy.disabledAt):Date.now(), +new Date(open.startedAt))); session.status = 'PAUSED';
        pushAudit(session, 'AUTHORIZATION_OR_POLICY_PAUSE', open.endedAt, session.user); changed = true;
      }
    }
    if (!changed) return session;
    const saved = await WorkSession.findOneAndUpdate({ _id: session._id, revision: session.revision },
      { $set: { segments: session.segments, pauses: session.pauses || [], audit: session.audit, status: session.status, endedAt: session.endedAt }, $inc: { revision: 1 } }, { new: true }).lean();
    if (saved) { if(saved.status==='CLOSED'&&attendance)await finalizeAttendanceWork(attendance);emitChanged(saved);return saved; }
  }
  fail('Work session is busy; retry', 409);
}
async function loadReconciliationDependencies(workspaceId, sessions, attendanceRows = null) {
  const taskIds = [...new Set(sessions.flatMap(session => (session.segments || [])
    .flatMap(segment => [segment.task, segment.candidateTask])).filter(Boolean).map(id))];
  const [tasks, attendance] = await Promise.all([
    taskIds.length ? Card.find({ workspaceId, _id: { $in: taskIds } }).select('+assignmentEvents').lean() : [],
    attendanceRows || AttendanceSession.find({ workspaceId, _id: { $in: sessions.map(session => session.attendanceSession) } }).lean()
  ]);
  const known = new Set(tasks.map(task => id(task._id)));
  const missing = taskIds.filter(key => !known.has(key));
  const archived = missing.length ? await TaskAssignmentEvent.find({ workspaceId, task: { $in: missing } })
    .sort({ at: 1, sequence: 1 }).lean() : [];
  return { tasks, archived, attendanceById: new Map(attendance.map(row => [id(row._id), row])) };
}

export async function reconcileReadSessions(sessions,ctx,scope,attendanceRows=null){
  if(!sessions.length)return [];
  const [{ tasks, archived, attendanceById }, policy] = await Promise.all([
    loadReconciliationDependencies(ctx.workspaceId, sessions, attendanceRows), policyFor(ctx.workspaceId)
  ]);
  const result=[];
  // Bounded writes/reconciliation; closed history uses batched dependencies.
  for(let offset=0;offset<sessions.length;offset+=4){result.push(...await Promise.all(sessions.slice(offset,offset+4).map(session=>reconcileSession(session._id,{session,tasks,archived,attendance:attendanceById.get(id(session.attendanceSession))||null,policy,projects:scope.projectMap,ownerContext:id(session.user)===id(ctx.userId)?ctx:null}))));}
  return result.filter(Boolean);
}
export async function reconcileWorkspaceSessions(workspaceId = getActiveWorkspaceId()) {
  if (!workspaceId || mongoose.connection.readyState !== 1) return;
  return run({ workspaceId }, async () => {
    // Closed sessions are also reconciled for late assignment outbox delivery.
    const recent = await WorkSession.find({ workspaceId, $or: [{ endedAt: null }, { updatedAt: { $gte: new Date(Date.now() - 86400000) } }] })
      .sort({ status: -1, updatedAt: -1 }).select('_id status startedAt').limit(200).lean();
    const open = recent.filter(s => s.status !== 'CLOSED');
    const workBreak = open.length ? await readWorkBreak(workspaceId, new Date(Math.min(...open.map(s => +s.startedAt)))) : null;
    const reconcileOne = async (sessionId, prepared) => {
      try { await reconcileSession(sessionId, prepared); }
      catch (error) { console.error('[Tracking] reconciliation:', error.message); }
    };
    for (const session of open) await reconcileOne(session._id, { workBreak });
    const closed = recent.filter(session => session.status === 'CLOSED');
    const batchSize = 16;
    for (let offset = 0; offset < closed.length; offset += batchSize) {
      const entries = closed.slice(offset, offset + batchSize);
      try {
        // Closed sessions still consume late task assignment events. Load
        // dependencies once per small batch and reconcile writes in order.
        const sessions = await WorkSession.find({ workspaceId, _id: { $in: entries.map(session => session._id) }, status: 'CLOSED' }).lean();
        const { tasks, archived, attendanceById } = await loadReconciliationDependencies(workspaceId, sessions);
        const byId = new Map(sessions.map(session => [id(session._id), session]));
        for (const entry of entries) {
          const session = byId.get(id(entry._id));
          await reconcileOne(entry._id, session ? { session, tasks, archived,
            attendance: attendanceById.get(id(session.attendanceSession)) || null } : null);
        }
      } catch (error) {
        console.error('[Tracking] reconciliation batch:', error.message);
        for (const entry of entries) await reconcileOne(entry._id);
      }
    }
  });
}
export function publicWorkSession(session, at = new Date()) {
  if(!session)return null;
  const {operations:_,audit:__,evidenceRevision:___,loggedTimeResults, ...visible}=session;
  return {...visible,totals:summarize(session,at)};
}
export async function currentState(workspaceId, userId) {
  const [policy,attendance,devices,member]=await Promise.all([
    policyFor(workspaceId),AttendanceSession.findOne({ workspaceId, user: userId, status: 'ACTIVE' }).select('_id status checkInAt checkOutAt effectiveShiftEndAt missedCheckoutCutoffAt').lean(),
    TrackingDevice.find({workspaceId,user:userId,revokedAt:null}).select('-anchor -anchors -noticeHistory').lean(),
    WorkspaceMembership.findOne({workspace:workspaceId,user:userId,status:'active'}).lean()
  ]);
  let session = await WorkSession.findOne({ workspaceId, user: userId, ...(attendance ? { attendanceSession: attendance._id } : {}) }).sort({ startedAt: -1 }).lean();
  const ctx = await contextFor(workspaceId,userId,{includeProjects:Boolean(session?.segments?.some(s=>s.project||s.attributedProject))});
  const workBreak = await readWorkBreak(workspaceId, attendance?.checkInAt || (session && session.status !== 'CLOSED' ? session.startedAt : new Date()));
  if (session) session = await reconcileSession(session._id,{session,policy,workBreak,attendance:attendance||undefined,ownerContext:ctx});
  const serverNow = new Date();
  const scheduledWorkBreak = workBreakState(workBreak, serverNow);
  const cutoff = legacyHardCutoff(attendance);
  const officeEnd = cutoff && +cutoff < +serverNow ? cutoff : serverNow;
  const officeElapsedMs = attendance ? officeTimeMilliseconds(attendance.checkInAt, officeEnd,
    workBreakWindowsInRange(workBreak, attendance.checkInAt, officeEnd)) : 0;
  const through = session?.status === 'RUNNING' && scheduledWorkBreak && +scheduledWorkBreak.startsAt <= +serverNow
    ? scheduledWorkBreak.startsAt : serverNow;
  const {versions:_,...publicPolicy}=policy;
  return { workspaceId, userId:String(userId), serverNow, policy:publicPolicy, scheduledWorkBreak, canTrack: policy.enabled && can(ctx, 'tracking.log', { workspaceId, user: userId }),
    canManagePolicy: await trackingRole(member,workspaceId)==='admin'&&can(ctx,'tracking.manage_policy',{workspaceId}), canViewReports: can(ctx, 'tracking.view_reports'),
    attendance: attendance ? { _id: attendance._id, checkInAt: attendance.checkInAt, cutoffAt: legacyHardCutoff(attendance), officeElapsedMs } : null,
    session: publicWorkSession(session, through),
    devices: devices.map(d => ({ ...d, connected: Date.now() - +new Date(d.lastSeenAt || 0) < 45000 })) };
}
export function changeWork(args) {
  return serializeTrackingWrite(args.workspaceId, args.userId, () => changeWorkUnlocked(args));
}

export async function scheduledResumeAt(session, deviceId, through, dbSession = null) {
  const pause = session?.pauses?.at(-1);
  if (session?.status !== 'PAUSED' || session.endedAt || pause?.reason !== SCHEDULED_WORK_BREAK
      || !pause.endedAt || +pause.endedAt > +through) return null;
  // Capture ownership is released during the break. The lease at the
  // pause boundary identifies the desktop that was authorized before it.
  const lease = await TrackingCaptureLease.exists({
    workspaceId: session.workspaceId, user: session.user, device: deviceId, session: session._id,
    startedAt: { $lte: pause.startedAt }, endedAt: { $gte: pause.startedAt }
  }).session(dbSession);
  return lease ? pause.endedAt : null;
}

async function changeWorkUnlocked({ workspaceId, userId, action, selection, operationId, expectedRevision, expectedSessionId, activityChange=null }) {
  if (typeof operationId !== 'string' || !/^[\w-]{8,128}$/.test(operationId)) fail('An operation ID is required');
  if (!['start', 'switch', 'pause', 'resume', 'link'].includes(action)) fail('Unknown work action');
  const operationDigest = digest({ action, selection: selection || null,...(activityChange?{activityChange}:{}) });
  // Resolve actor permissions before holding the workspace-wide policy write
  // fence. These reads previously ran inside the transaction, scanning every
  // project while heartbeats were competing for the same policy document.
  // The selected board, task assignment and policy revision are still checked
  // against the transaction's current snapshot below.
  let selectionContext = null;
  if(action!=='pause'){
    let candidate = selection;
    if(action==='resume'){
      const previous=await WorkSession.findOne({workspaceId,user:userId,endedAt:null}).select('segments').lean();
      const last=previous?.segments?.at(-1);
      candidate=last?.kind==='INDIVIDUAL'&&last.agenda?{mode:'INDIVIDUAL',agendaId:last.agenda}:{projectId:last?.project};
    }
    const project=candidate?.projectId?await Board.findOne({_id:objectId(candidate.projectId),workspaceId,isDeleted:{$ne:true}}).select('_id workspaceId name visibility owner members managers guests department team isDeleted').lean():null;
    selectionContext=await contextFor(workspaceId,userId,{includeProjects:Boolean(project),projectRecords:project?[project]:[]});
  }
  const policy=await policyFor(workspaceId);
  const dbSession = await mongoose.startSession(); let result;
  try { await withTrackingTransaction(dbSession, async () => {
    // This MUST be the first transaction operation. Reading attendance/work
    // first creates a snapshot that every other user's policy heartbeat can
    // invalidate, indefinitely starving a switch under steady heartbeat load.
    const allowed=await TrackingPolicy.updateOne({_id:policy._id||null,revision:policy.revision,enabled:true},{$inc:{__v:1}},{session:dbSession});
    const attendance = await AttendanceSession.findOne({ workspaceId, user: userId, status: 'ACTIVE' }).session(dbSession).lean();
    const legacyCutoff = legacyHardCutoff(attendance);
    if (!attendance || legacyCutoff && +legacyCutoff <= Date.now()) fail('Check in before starting or changing work', 409);
    let session = await WorkSession.findOne({ workspaceId, attendanceSession: attendance._id }).select('-operations -audit').session(dbSession).lean();
    if(expectedSessionId&&id(session)!==id(expectedSessionId))fail('The active work session changed',409,'TRACKING_CONFLICT');
    const previous = session ? await WorkSession.findOne({_id:session._id,'operations.id':operationId}).select('operations.$').session(dbSession).lean() : null;
    const replay = previous?.operations?.[0];
    if (replay) {
      if (replay.digest !== operationDigest) fail('Operation ID was already used for different work', 409);
      result = session;
      // The receipt was already committed. Undo only this retry's policy
      // fence so replay does not create another write or revision increment.
      await dbSession.abortTransaction();
      return;
    }
    if (session && session.status === 'CLOSED') fail('Work session has ended', 409);
    if(session && await WorkSession.exists({_id:session._id,'operations.4999':{$exists:true}}).session(dbSession))fail('Daily work change limit reached',429);
    if(!policy.enabled)fail('Time Tracking is disabled',403);
    if(!allowed.matchedCount)fail('Tracking configuration changed; refresh and retry',409,'TRACKING_CONFLICT');
    if(action==='pause'&&!activityChange&&policy.personalPauseEnabled===false)fail('Personal Pause is disabled by workspace policy',403);
    if (session && expectedRevision !== session.revision) fail('Work changed on another device; refresh and retry', 409, 'TRACKING_CONFLICT');
    const reportingBefore = session ? { ...session, segments: session.segments.map(s => ({ ...s })), pauses: (session.pauses || []).map(p => ({ ...p })) } : null;
    if(session){session.operations=[];session.audit=[];}
    const at = new Date(Math.max(Date.now(), session ? +new Date(session.segments.at(-1)?.startedAt || session.startedAt) : +new Date(attendance.checkInAt)));
    const workBreak = await readWorkBreak(workspaceId, session?.startedAt || at, dbSession);
    if (firstWorkBreak(workBreak, at, at)) {
      fail('Scheduled workspace break is active. You can start or resume work when it ends.', 409, 'SCHEDULED_WORK_BREAK');
    }
    if (session && pauseForWorkBreak(session, workBreak, at)) {
      pushAudit(session, 'SCHEDULED_WORK_BREAK', session.segments.at(-1).endedAt, userId);
    }
    if (session) refreshWorkBreakPause(session, workBreak);
    let resumeDevice;
    if(activityChange){
      if(!['pause','resume'].includes(action)||!policy.monitoringEnabled)fail('Automatic work changes require enabled desktop monitoring',403);
      const filter={_id:activityChange.deviceId,workspaceId,user:userId,revokedAt:null,monitoringDisplacedAt:null};
      if(action==='pause'){
        if(!Number.isFinite(activityChange.idleSeconds)||activityChange.idleSeconds<600)fail('Automatic pause requires ten minutes of inactivity');
        Object.assign(filter,{activeSession:session?._id,leaseUntil:{$gt:at}});
      }else{
        const pause=session?.pauses?.find(p=>!p.endedAt);
        const personalResume = pause && ['PERSONAL_PAUSE','INACTIVITY'].includes(pause.reason)
          && id(pause.resumeDevice) === id(activityChange.deviceId);
        const scheduledResume = !pause && await scheduledResumeAt(session, activityChange.deviceId, at, dbSession);
        if (!personalResume && !scheduledResume) fail('This desktop cannot automatically resume this pause',403,'AUTO_RESUME_UNAVAILABLE');
        filter.$or=[{activeSession:null},{activeSession:session._id}];
      }
      const authorized=await TrackingDevice.updateOne(filter,{$set:{lastSeenAt:at}},{session:dbSession});
      if(!authorized.matchedCount)fail('Desktop monitoring authorization changed',403,'DEVICE_REVOKED');
      resumeDevice=activityChange.deviceId;
    }else if(action==='pause'){
      const owner=await TrackingDevice.findOne({workspaceId,user:userId,activeSession:session?._id,revokedAt:null,leaseUntil:{$gt:at}}).select('_id').session(dbSession).lean();
      resumeDevice=owner?._id;
    }
    if (action === 'pause') {
      if (!session || session.status!=='RUNNING') fail('No running work session to pause', 409);
      const open = session.segments.find(s => !s.endedAt); if (open) open.endedAt = at;
      if (session.status === 'RUNNING') { session.pauses ||= []; session.pauses.push({startedAt:at,endedAt:null,reason:activityChange?'INACTIVITY':'PERSONAL_PAUSE',...(resumeDevice?{resumeDevice}:{})}); }
      session.status = 'PAUSED';
    } else {
      let chosen = selection;
      if (action === 'resume') {
        if (!session || session.status !== 'PAUSED') fail('Work is not paused', 409);
        const last = session.segments.at(-1);
        chosen = { mode: last.kind === 'TASK' || last.linkedTask ? 'ASSIGNED' : 'INDIVIDUAL', projectId: last.project, taskId: last.task || last.linkedTask, candidateTaskId: last.candidateTask,agendaId:last.agenda,description:last.description };
      }
      const valid = await validateSelection({ workspaceId, userId, selection: chosen, dbSession, policy, context:selectionContext });
      if (!valid) fail('Select work before starting a timer');
      const previous = session?.segments.at(-1);
      if (action === 'resume' && previous?.kind === 'TASK' && previous.agenda) {
        Object.assign(valid, { agenda: previous.agenda, agendaTitle: previous.agendaTitle,
          description: previous.description, attributedAt: previous.attributedAt });
      }
      if (!session) {
        const policy = await policyFor(workspaceId, dbSession);
        const member=await WorkspaceMembership.findOne({workspace:workspaceId,user:userId}).session(dbSession).lean();
        session = { _id: new mongoose.Types.ObjectId(), workspaceId, user: userId, attendanceSession: attendance._id,
          workDateKey: attendance.workDateKey, startedAt: at, status: 'RUNNING', endedAt: null, segments: [],
          includePreAssignment: policy.includePreAssignment, policyRevision:policy.revision, departmentIdsAtStart:departmentsOf(member),revision: 0, operations: [], audit: [] };
      } else if (action === 'start') fail('Work already exists; use switch or resume', 409);
      if (action === 'link' || (previous?.kind === 'INDIVIDUAL' && previous.agenda && valid.kind === 'TASK')) {
        const last = session.segments.at(-1);
        if(last?.kind === 'INDIVIDUAL' && last.agenda){
          if(valid.kind!=='TASK')fail('Choose an assigned task to link the agenda');
          last.endedAt||=at;
          session.audit.push({id:operationId,type:'AGENDA_LINK_SEPARATE',at,actor:userId,detail:JSON.stringify({agenda:last.agenda,title:last.agendaTitle,description:last.description,task:valid.task,previousEnd:at})});
          session.segments.push({...valid,agenda:last.agenda,agendaTitle:last.agendaTitle,description:last.description,
            attributedAt:at,startedAt:at,endedAt:null,reason:'AGENDA_LINK'});
          const pause=session.pauses?.find(p=>!p.endedAt);if(pause)pause.endedAt=at;session.status='RUNNING';
        }else{
        if (valid.kind !== 'TASK' || last?.kind !== 'INDIVIDUAL' || id(last.project) !== id(valid.project)) fail('Explicit linking requires individual work and an assigned task in the same project',409);
        const task = await Card.findById(valid.task).select('+assignmentEvents').session(dbSession).lean();
        const event = [...(task.assignmentEvents || [])].reverse().find(e=>id(e.user)===id(userId)&&e.type==='ASSIGNED'&&id(e.project)===id(valid.project));
        const assignmentAt = event?.at || null;
        const boundary = new Date(Math.max(+new Date(last.startedAt), Math.min(assignmentAt ? +new Date(assignmentAt) : +at, last.endedAt ? +new Date(last.endedAt) : +at)));
        const originalEnd = last.endedAt;
        const index = session.segments.length-1;
        last.linkedTask = valid.task; last.assignedAt = assignmentAt; last.linkDecisionAt = at; last.reason = 'EXPLICIT_LINK';
        if (+boundary === +new Date(last.startedAt)) {
          session.segments[index] = { ...last, ...valid, kind:'TASK', linkedTask:null,candidateTask:null,assignedAt:assignmentAt,linkDecisionAt:at };
        } else {
          last.endedAt = boundary;
          if (!originalEnd || +boundary < +new Date(originalEnd)) session.segments.push({ ...valid,startedAt:boundary,endedAt:originalEnd,assignedAt:assignmentAt,linkDecisionAt:at,reason:'EXPLICIT_LINK' });
        }
        // Paused work stays paused; an explicit historical link adds no time.
        }
      } else {
        const pause = session.pauses?.find(p=>!p.endedAt); if (pause) pause.endedAt = at;
        const open = session.segments.find(s => !s.endedAt);
        if (open) open.endedAt = at;
        session.segments.push({ ...valid, startedAt: at, endedAt: null, reason: action });
        session.status = 'RUNNING';
      }
    }
    // Also write-lock attendance. Checkout and a work change cannot commit
    // against different snapshots of whether this person is still checked in.
    await AttendanceSession.updateOne({ _id: attendance._id, status: 'ACTIVE' }, { $set: { updatedAt: new Date() } }, { session: dbSession });
    session.operations.push({ id: operationId, digest: operationDigest, at });
    pushAudit(session, action.toUpperCase(), at, userId);
    if(activityChange)pushAudit(session,action==='pause'?'INACTIVITY_PAUSE':'ACTIVITY_RESUME',at,userId,String(activityChange.deviceId));
    assertTimeline(session.segments);
    if (session.operations.length > 5000 || session.segments.length > 5000) fail('Daily work change limit reached', 429);
    result = await WorkSession.findOneAndUpdate({ _id: session._id, revision: session.revision }, {
      $set: { segments: session.segments, pauses: session.pauses || [], status: session.status },
      $push: {operations:{$each:session.operations},audit:{$each:session.audit}},
      $setOnInsert: { workspaceId, user: userId, attendanceSession: attendance._id, workDateKey: attendance.workDateKey,
        startedAt: session.startedAt, endedAt: null, policyRevision:session.policyRevision, includePreAssignment: session.includePreAssignment,departmentIdsAtStart:session.departmentIdsAtStart,autoLogEligible:true },
      $inc: { revision: 1 }
    }, { new: true, upsert: session.revision === 0, runValidators: true, session: dbSession }).select('-operations -audit').lean();
    if (!result) fail('Work changed concurrently', 409);
    await enqueueAttendanceReport({ action, attendance, work: result, before: reportingBefore, at, dbSession });
    await enqueueAttendanceEvent({workspaceId,user:userId,key:`work-${result._id}-${result.revision}`,kind:'WORK_CHANGED',workSession:result._id,workRevision:result.revision,workDateKey:result.workDateKey},dbSession);
  }); } finally { await dbSession.endSession(); }
  requestAttendanceReportDelivery(workspaceId);
  // The initiating employee/agent gets a small committed invalidation now.
  // Workspace observers and retries use the transactional outbox.
  await invalidateTrackingReads(workspaceId);
  try{emitToUser(userId,'tracking:changed',{workspaceId,userId,sessionId:result._id,revision:result.revision,status:result.status,endedAt:result.endedAt},workspaceId);}catch{/* durable retry */}
  return result;
}

export async function createWorkTask({ workspaceId, userId, user, projectId, listId, title, description = '', operationId }) {
  const ctx = await contextFor(workspaceId, userId);
  const member=await WorkspaceMembership.findOne({workspace:workspaceId,user:userId,status:'active'}).lean();
  if(!['admin','manager'].includes(await trackingRole(member,workspaceId)))fail('Only Admin and Manager can create tasks through work selection',403);
  const project = await Board.findById(objectId(projectId)).lean();
  const resource = { workspaceId, project, board: project?._id, createdBy: userId };
  if (!project || !can(ctx, 'task.create', resource) || !can(ctx, 'task.assign', resource)) fail('Task creation and self-assignment permission required', 403);
  const list = await List.findOne({ _id: objectId(listId), board: project._id, workspaceId }).lean();
  if (!list) fail('Project list not found', 404);
  if (typeof title !== 'string' || !title.trim() || title.trim().length > 200 || typeof description !== 'string' || description.length > 5000) fail('Enter a task title (1–200 characters) and a description up to 5000 characters');
  if (typeof operationId !== 'string' || !/^[\w-]{8,128}$/.test(operationId)) fail('Task creation requires an operation ID');
  const replay = await Card.findOne({ workspaceId, createdBy: userId, trackingCreationId: operationId }).lean();
  if (replay) {
    if (id(replay.board) !== id(projectId) || id(replay.list) !== id(listId) || replay.title !== title.trim() || (replay.description || '') !== description) fail('Task creation ID was reused',409);
    return replay;
  }
  // Reuse the established creation orchestration, activity and notifications.
  const { default: cardService } = await import('../../services/domain/cardService.js');
  try { return await cardService.createCard({ board: project._id, list: list._id, title: title.trim(), description, assignees: [userId], trackingCreationId: operationId }, user); }
  catch (error) {
    const persisted = await Card.findOne({ workspaceId, createdBy: userId, trackingCreationId: operationId }).lean();
    if (persisted) return persisted;
    throw error;
  }
}

export async function authorizeRecord(ctx, session, permission = 'tracking.view_reports') {
  if(ctx.trackingReadScope){if(!ctx.trackingReadScope.canRecord(session,permission))fail('Record not found',404);return;}
  if (!session || id(session.workspaceId) !== id(ctx.workspaceId)) fail('Record not found', 404);
  if(!await trackingVisibility(ctx.workspaceId,ctx.userId,session.user,session.departmentIdsAtStart))fail('Record not found',404);
  if (id(session.user) === id(ctx.userId)) return;
  // A session-wide summary cannot safely reveal portions captured in another
  // historical department. Mixed/legacy evidence is conservative for managers;
  // individual image access is checked against its own capture-time scope.
  if(permission==='tracking.view_reports'){
    const scope=await historicalDepartmentScope(ctx.workspaceId,ctx.userId,session.user);
    if(scope!==null && await ActivityInterval.exists({session:session._id,departmentIdsAtCapture:{$nin:scope}}))fail('Record not found',404);
  }
  const member = await WorkspaceMembership.findOne({ workspace: ctx.workspaceId, user: session.user, status: 'active' }).lean();
  if (!member || !can(ctx, permission, { workspaceId: ctx.workspaceId, user: session.user, departments: member.departments || member.department || [] })) fail('Record not found', 404);
  // Project grants/restrictions are evaluated for every segment; a broad
  // employee report must never reveal a private project through a time entry.
  const projectIds=session.segments.flatMap(s=>[s.project,s.attributedProject]).filter(Boolean);
  const projects = await Board.find({ _id: { $in: projectIds } }).lean();
  if (projects.length !== new Set(projectIds.map(id)).size || projects.some(p => !can(ctx, 'project.view', p))) fail('Record not found', 404);
}
