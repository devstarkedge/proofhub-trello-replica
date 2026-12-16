import taskImportRoutes from './routes/taskImports.js';
import { startPendingPointWorkers, stopPendingPointWorkers } from './services/pendingPointWorkers.js';
import express from 'express';
import mongoose from 'mongoose';
import cors from 'cors';
import http from 'http';
import compression from 'compression';
import path from 'path';
import { fileURLToPath } from 'url';
import config from './config/index.js';
import logger from './utils/logger.js';
import { createRequestMetrics } from './middleware/requestMetrics.js';
import { initializeHttpServer, requireBackendReady } from './utils/httpStartup.js';
import { connectRedis, getSharedConnection } from './queues/connection.js';
import { configureRealtimeCluster, closeRealtimeCluster } from './realtime/cluster.js';
import { stopBoardPublication } from './realtime/boardPublication.js';
import { startNotificationPublication, stopNotificationPublication } from './realtime/notificationPublication.js';
import { socketManager } from './realtime/index.js';
// Re-export emitters for any remaining legacy imports
export {
  emitNotification,
  emitToUser,
  emitToTeam,
  emitToBoard,
  emitToWorkspace,
  emitToUserShortcuts,
  emitToDepartment,
  getIO as io, // legacy compat: import { io } from '../server.js' → getIO()
} from './realtime/index.js';

import authRoutes from './routes/auth.js';
import authzRoutes from './authz/routes.js';
import boardsRoutes from './routes/boards.js';
import listsRoutes from './routes/lists.js';
import cardsRoutes from './routes/cards.js';
import teamsRoutes from './routes/teams.js';
import departmentRoutes from './routes/departmentRoutes.js';
import categoryRoutes from './routes/categoryRoutes.js';
import commentsRoutes from './routes/comments.js';
import notificationsRoutes from './routes/notifications.js';
import searchRoutes from './routes/search.js';
import analyticsRoutes from './routes/analytics.js';
import usersRoutes from './routes/users.js';
import adminRoutes from './routes/admin.js';
import uploadsRoutes from './routes/uploads.js';
import subtaskRoutes from './routes/subtasks.js';
import subtaskNanoRoutes from './routes/subtaskNanos.js';
import announcementsRoutes from './routes/announcements.js';
import recurrenceRoutes from './routes/recurrence.js';
import remindersRoutes from './routes/reminders.js';
import labelsRoutes from './routes/labels.js';
import rolesRoutes from './routes/roles.js';
import attachmentsRoutes from './routes/attachments.js';
import versionsRoutes from './routes/versions.js';
import projectsRoutes from './routes/projects.js';
import slackRoutes from './routes/slack.js';
import teamAnalyticsRoutes from './routes/teamAnalytics.js';
import calendarRoutes from './routes/calendar.js';
import financeRoutes from './routes/finance.js';
import myShortcutsRoutes from './routes/myShortcuts.js';
import salesRoutes from './routes/sales.js';
import salesPermissionsRoutes from './routes/salesPermissions.js';
import salesTabRoutes from './modules/salesTabs/salesTab.routes.js';
import leaveRoutes from './modules/leave/leave.routes.js';
import attendanceRoutes from './modules/attendance/attendance.routes.js';
import trackingRoutes from './modules/tracking/tracking.routes.js';
import { startTrackingMaintenance, stopTrackingMaintenance } from './modules/tracking/tracking.maintenance.js';
import projectOptionsRoutes from './routes/projectOptions.js';
import workspaceRoutes from './routes/workspaces.js';
import workspaceConfigsRoutes from './modules/hubspot/routes.js';
import workspaceModulesRoutes from './modules/hubspot/moduleRoutes.js';
import { protect } from './middleware/authMiddleware.js';
import { requireModule } from './modules/hubspot/workspaceModules.js';
import workspaceMemberRoutes from './routes/workspaceMembers.js';
import invitationRoutes from './routes/invitations.js';
import accessControlRoutes from './routes/accessControl.js';
import chatIntegrationRoutes from './routes/chatIntegration.js';
import chatInboundRoutes from './routes/chatInbound.js';
import superAdminRoutes from './routes/superAdmin.js';
import enterpriseInquiryRoutes from './routes/enterpriseInquiry.js';
import { captureRawBody } from './middleware/slackMiddleware.js';
import { errorHandler } from './middleware/errorHandler.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const server = http.createServer(app);
let backendReady = false;
const startupGate = requireBackendReady(() => backendReady);

// Initialize Socket.IO via the realtime module (all socket logic is in realtime/)
socketManager.init(server);
socketManager.getIO().engine.use(startupGate);

// ─── Security ────────────────────────────────────────────────────────────────
// Function-based CORS: logs every blocked request so you can see the exact
// mismatch in the console / Render logs.
const corsHandler = cors({
  origin: (incomingOrigin, callback) => {
    // Allow server-to-server / same-origin requests (no Origin header)
    if (!incomingOrigin) return callback(null, true);
    const normalized = incomingOrigin.replace(/\/+$/, '');
    if (config.allowedOrigins.includes(normalized)) {
      callback(null, true);
    } else {
      logger.warn('CORS blocked request', {
        origin: normalized,
        allowedOrigins: config.allowedOrigins,
        hint: `Add "${normalized}" to FRONTEND_URL, CHATAPP_URL, or EXTRA_ALLOWED_ORIGIN in your env.`,
      });
      callback(null, false);
    }
  },
  credentials: true,
  maxAge: 86400,
  exposedHeaders: ['ETag', 'X-Screenshot-Authorized-Until', 'X-Image-Width', 'X-Image-Height', 'X-Read-Cache', 'X-Read-Fresh-For', 'Server-Timing'],
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Idempotency-Key', 'x-offline-mutation-id', 'x-workspace-id', 'x-timezone', 'If-Match', 'If-None-Match', 'Cache-Control'],
});

// Explicit OPTIONS preflight handler must come BEFORE Helmet and all routes
app.options('*', corsHandler);
app.use(corsHandler);


// ─── Request Logger ──────────────────────────────────────────────────────────
// One bounded aggregate per minute; optional disable for constrained log sinks.
if (process.env.PERFORMANCE_METRICS !== 'false') app.use(createRequestMetrics({ logger }));
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const duration = Date.now() - start;
    if (duration > 1000 || res.statusCode >= 400) {
      const route = req.route?.path ? `${req.baseUrl || ''}${req.route.path}` : 'unmatched route';
      logger.http(`${req.method} ${route} ${res.statusCode} ${duration}ms`);
    }
  });
  next();
});

// ─── Body Parsing ────────────────────────────────────────────────────────────
// Slack signature verification requires raw body (before JSON parsing)
app.use('/api/slack', express.json({ verify: captureRawBody }));
app.use('/api/slack', express.urlencoded({ extended: true, verify: captureRawBody }));

// Reverse-sync inbound (ChatApp -> FlowTask) HMAC verification also needs
// the raw body — same pattern as /api/slack above.
app.use('/api/chat-integration/inbound', express.json({ verify: captureRawBody }));

app.use(express.json({ limit: config.http.bodyLimit }));
app.use(express.urlencoded({ extended: true, limit: config.http.bodyLimit }));
// Security Headers middleware
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (config.isProd) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// Block HTTP requests until startup finishes, including health checks.
app.use(startupGate);

// All file uploads stream directly to Cloudinary (zero local disk storage)

// ─── Compression ─────────────────────────────────────────────────────────────
app.use(compression());

// ─── Frontend Static Assets ───────────────────────────────────────────────────
// Serve compiled frontend assets. Hashed filenames (/assets/*.js, /assets/*.css)
// get a 1-year immutable cache. index: false defers index.html to the SPA fallback
// so we can always set Cache-Control: no-cache on HTML (critical after re-deploys).
const frontendDist = path.join(__dirname, '../frontend/dist');
app.use(
  express.static(frontendDist, {
    maxAge: '1y',
    immutable: true,
    etag: true,
    index: false,
    setHeaders(res, filePath) {
      if (filePath.endsWith('.html') || path.basename(filePath) === 'sw.js') {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
      }
    },
  })
);

// ─── Health Check ────────────────────────────────────────────────────────────
app.get('/api/health', (req, res) => {
  const healthy = mongoose.connection.readyState === 1 && (!config.redis.enabled || getSharedConnection()?.status === 'ready');
  res.status(healthy ? 200 : 503).json({ status: healthy ? 'ok' : 'degraded' });
});

// Do not accept production mutations when durable job delivery is unavailable.
// Reads can still use MongoDB; public/auth rate limits fail closed independently.
app.use('/api', (req, res, next) => {
  if (config.redis.enabled && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && getSharedConnection()?.status !== 'ready') {
    res.setHeader('Retry-After', '5');
    return res.status(503).json({ success: false, message: 'Background delivery is temporarily unavailable; retry later' });
  }
  return next();
});

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/authz', authzRoutes);
app.use('/api/boards', boardsRoutes);
app.use('/api/lists', listsRoutes);
app.use('/api/cards', cardsRoutes);
app.use('/api/departments/:departmentId/projects/:projectId/task-imports', taskImportRoutes);
app.use('/api/teams', teamsRoutes);
app.use('/api/departments', departmentRoutes);
app.use('/api/categories', categoryRoutes);
app.use('/api/comments', commentsRoutes);
app.use('/api/notifications', notificationsRoutes);
app.use('/api/search', searchRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/users', usersRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/uploads', uploadsRoutes);
app.use('/api/subtasks', subtaskRoutes);
app.use('/api/subtask-nanos', subtaskNanoRoutes);
app.use('/api/announcements', announcementsRoutes);
app.use('/api/recurrence', recurrenceRoutes);
app.use('/api/reminders', remindersRoutes);
app.use('/api/labels', labelsRoutes);
app.use('/api/roles', rolesRoutes);
app.use('/api/attachments', attachmentsRoutes);
app.use('/api/versions', versionsRoutes);
app.use('/api/projects', projectsRoutes);
app.use('/api/slack', slackRoutes);
app.use('/api/team-analytics', teamAnalyticsRoutes);
app.use('/api/calendar', calendarRoutes);
app.use('/api/finance', protect, requireModule('finance'), financeRoutes);
app.use('/api/my-shortcuts', myShortcutsRoutes);
app.use('/api/sales', protect, requireModule('sales'), salesRoutes);
app.use('/api/sales-permissions', protect, requireModule('sales'), salesPermissionsRoutes);
app.use('/api/sales-tabs', protect, requireModule('sales'), salesTabRoutes);
app.use('/api/leave', leaveRoutes);
app.use('/api/attendance', attendanceRoutes);
app.use('/api/tracking', trackingRoutes);
app.use('/api/project-options', projectOptionsRoutes);
app.use('/api/workspaces', workspaceRoutes);
app.use('/api/workspace-configs', workspaceConfigsRoutes);
app.use('/api/workspace-modules', workspaceModulesRoutes);
// Second router at the same prefix — the centralized Invite Member system's
// new endpoints, kept separable from the legacy ones above (see
// routes/workspaceMembers.js).
app.use('/api/workspaces', workspaceMemberRoutes);
// Public — the Enterprise "Contact Sales" flow must work for a signed-out
// marketing-page visitor, not just an authenticated user (see
// routes/enterpriseInquiry.js). Never creates a workspace.
app.use('/api/enterprise-inquiries', enterpriseInquiryRoutes);
app.use('/api/invitations', invitationRoutes);
app.use('/api/access-control', accessControlRoutes);
// Reverse-sync inbound receiver (ChatApp -> FlowTask) — server-to-server,
// HMAC-authenticated (see chatInboundVerifier), not behind `protect`.
// Mounted BEFORE the plain /api/chat-integration router: Express matches
// by path prefix, and chatIntegrationRoutes applies `protect` to its
// entire prefix via `router.use(protect)` — if that router were reached
// first, every request under /api/chat-integration/inbound/* would be
// rejected for lacking a FlowTask user session before ever reaching this
// HMAC-authenticated route.
app.use('/api/chat-integration/inbound', chatInboundRoutes);
app.use('/api/chat-integration', chatIntegrationRoutes);
// Platform-level — independent of the workspace-scoped routes above, see
// middleware/requireSuperAdmin.js.
app.use('/api/super-admin', superAdminRoutes);

// ─── SPA Fallback ─────────────────────────────────────────────────────────────
// Must come AFTER all API routes. Serves index.html for every non-API GET so
// React Router can handle client-side navigation (direct URL, page refresh).
// Never cache HTML — browsers must re-fetch after each deployment so they pick
// up the new hashed asset filenames embedded in the freshly built index.html.
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  res
    .set('Cache-Control', 'no-cache, no-store, must-revalidate')
    .set('Pragma', 'no-cache')
    .set('Expires', '0')
    .sendFile(path.join(__dirname, '../frontend/dist/index.html'), (err) => {
      if (err) next(err);
    });
});

// ─── Startup ─────────────────────────────────────────────────────────────────
import seedAdmin, { seedPlans, bootstrapSuperAdmin } from './utils/seed.js';
import { initializeSlackServices, shutdownSlackServices } from './services/slack/index.js';
import { initQueues, shutdownQueues } from './queues/queueManager.js';
import { startAnalyticsReportScheduler, stopAnalyticsReportScheduler } from './schedulers/analyticsReportScheduler.js';
import { runLeaveAccrualCatchUp } from './schedulers/leaveMaintenanceScheduler.js';
import * as workspaceContext from './modules/workspaces/workspaceContext.js';
import { hasPendingMigrations } from './scripts/migrationRegistry.js';

initializeHttpServer(server, config.port, async () => {
    await connectRedis();
    await mongoose.connect(config.db.uri, {
      autoIndex: !config.isProd,
      maxPoolSize: config.db.maxPoolSize,
      serverSelectionTimeoutMS: config.db.serverSelectionTimeoutMS,
      socketTimeoutMS: config.db.socketTimeoutMS,
    });
    logger.info('Connected to MongoDB with connection pooling');
    if (config.isProd) {
      const pending = await hasPendingMigrations();
      if (pending.length) throw new Error(`Database migrations must be applied before release: ${pending.map(migration => migration.name).join(', ')}`);
    }

    await configureRealtimeCluster(socketManager.getIO());
    startNotificationPublication();

    // Seed admin user and system roles (app initialization, not migration).
    // Runs inside unscoped context — no ambient request/workspace context
    // at boot time. seedAdmin() already wraps itself internally too.
    await workspaceContext.runUnscoped(async () => {
      await seedAdmin();
      await seedPlans();
      await bootstrapSuperAdmin();
    });

    // Warn operators if database migrations haven't been run yet.
    // Non-blocking — the server starts normally regardless. Migrations
    // are applied separately via: npm run migrate
    try {
      const pending = await hasPendingMigrations();
      if (pending.length > 0) {
        logger.warn(
          `${pending.length} pending database migration(s) detected. Run: npm run migrate`,
          { pending: pending.map((m) => m.name) }
        );
      }
    } catch (err) {
      logger.error('Failed to check pending migrations', { error: err.message });
    }

    // Start the selected job backend, including every periodic/recovered job.
    const queuesActive = await initQueues();
    logger.info('Background execution ready', { mode: queuesActive ? 'redis' : 'local' });

    startAnalyticsReportScheduler();
    startTrackingMaintenance();
    await startPendingPointWorkers();

    // Idempotent catch-up complements both local and production schedules.
    runLeaveAccrualCatchUp();

    initializeSlackServices().then(() => {
      logger.info('Slack services initialized');
    }).catch(err => {
      logger.error('Slack services initialization error (non-fatal)', { error: err.message });
    });

    // HTTP keep-alive tuning for load balancer compatibility
    server.keepAliveTimeout = config.http.keepAliveTimeout;
    server.headersTimeout = config.http.headersTimeout;
    backendReady = true;
    logger.info(`Server running on port ${config.port}`, { env: config.env });
  })
  .catch(async (error) => {
    backendReady = false;
    const message = error.code === 'EADDRINUSE'
      ? `Port ${config.port} is already in use. Stop the existing backend or configure a different PORT.`
      : error.message;
    logger.error('Backend startup failed', { error: message });
    server.close();
    server.closeAllConnections?.();
    await closeRealtimeCluster();
    await shutdownQueues();
    await mongoose.disconnect();
    process.exit(1);
  });

// ─── Graceful Shutdown ───────────────────────────────────────────────────────
let shuttingDown = false;
const gracefulShutdown = async (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  backendReady = false;
  logger.info(`${signal} received. Shutting down gracefully...`);
  const forced = setTimeout(() => { logger.error('Forced shutdown after timeout'); process.exit(1); }, 15000);
  forced.unref();
  try {
    const httpClosed = new Promise(resolve => server.close(resolve));
    socketManager.getIO().local.disconnectSockets(true);
    await Promise.allSettled([
      shutdownSlackServices(), stopBoardPublication(),
      Promise.resolve(stopNotificationPublication()), Promise.resolve(stopAnalyticsReportScheduler()),
      Promise.resolve(stopTrackingMaintenance()), Promise.resolve(stopPendingPointWorkers()),
    ]);
    await closeRealtimeCluster();
    await shutdownQueues();
    server.closeAllConnections?.();
    await httpClosed;
    await mongoose.disconnect();
    clearTimeout(forced);
    process.exit(0);
  } catch {
    logger.error('Service shutdown failed');
    process.exit(1);
  }
};
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// ─── Error Handler (must be last middleware) ─────────────────────────────────
app.use(errorHandler);
