// Starts FlowTask and optionally ChatApp against a disposable MongoDB replica set.
// FLOWTASK_LOCAL_VALKEY_URL enables the full Redis path on a loopback Valkey.
// CHATAPP_LOCAL_DIR points to a ChatApp checkout containing server/index.js.
// FLOWTASK_AUDIT_RESTART_VALKEY=true restarts only the empty shared Compose fixture.
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { redisConfig } from '../config/redis.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function eventually(fn, timeout = 120000) {
  const deadline = Date.now() + timeout;
  while (true) { try { return await fn(); } catch (error) { if (Date.now() >= deadline) throw error; await wait(150); } }
}
async function freePort() {
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  return port;
}
async function stop(child) {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.send('shutdown');
  let timer;
  try {
    const deadline = new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), 20000); });
    assert.equal(await Promise.race([exited, deadline]), 0);
  } finally { clearTimeout(timer); }
}
if (process.argv[2] === 'server') {
  process.on('message', async message => {
    if (message === 'shutdown') process.emit('SIGTERM');
    if (message?.activity) {
      try {
        const { enqueueActivity } = await import('../queues/index.js');
        await enqueueActivity(message.activity, { delay: 300, jobId: 'audit:local-delayed-activity' });
        process.send({ enqueued: true });
      } catch { process.send({ enqueued: false }); }
    }
    if (message === 'recover-recurring') {
      try {
        const { recoverCompletionSchedules } = await import('../schedulers/recurringTaskScheduler.js');
        await recoverCompletionSchedules();
      } catch (error) {
        console.error('Recurrence recovery check failed', error);
      }
    }
  });
  await import('../server.js');
} else if (process.argv[2] === 'chatapp') {
  await import(pathToFileURL(process.argv[3]).href);
  process.on('message', message => { if (message === 'shutdown') process.emit('SIGTERM'); });
} else {
  let db, child, chat, overlap, mongoose, socket, observer, chatDb;
  let output = '';
  try {
    process.env.MONGOMS_RUNTIME_DOWNLOAD ||= 'false';
    const valkeyUrl = process.env.FLOWTASK_LOCAL_VALKEY_URL?.trim() || '';
    const chatDir = process.env.CHATAPP_LOCAL_DIR?.trim();
    const restartValkey = process.env.FLOWTASK_AUDIT_RESTART_VALKEY === 'true';
    const compose = (...args) => execFileSync('docker', [
      'compose', '-p', 'flowtask-shared-valkey', '-f', 'compose.shared-valkey.yml', ...args,
    ], { cwd: fileURLToPath(new URL('../../', import.meta.url)), encoding: 'utf8', timeout: 30000, windowsHide: true });
    if (restartValkey) {
      assert.ok(chatDir, 'The shared restart audit requires CHATAPP_LOCAL_DIR');
      assert.match(valkeyUrl, /^redis:\/\/127\.0\.0\.1:\d+\/?$/, 'Use the loopback URL for the shared Compose fixture');
      assert.equal(compose('port', 'valkey', '6379').trim(), new URL(valkeyUrl).host);
    }
    if (valkeyUrl) {
      redisConfig({ NODE_ENV: 'development', REDIS_DEV_ENABLED: 'true', REDIS_URL: valkeyUrl });
      const { default: Redis } = await import('ioredis');
      observer = new Redis(valkeyUrl, { connectTimeout: 5000, commandTimeout: 3000,
        enableOfflineQueue: false, lazyConnect: true, retryStrategy: restartValkey ? () => 250 : null });
      observer.on('error', () => {});
      await observer.connect();
      assert.match(await observer.info('server'), /^valkey_version:8\.1\.10\r?$/m);
      assert.equal(await observer.dbsize(), 0, 'Use an empty disposable Valkey database');
      assert.match(await observer.info('clients'), /^connected_clients:1\r?$/m, 'The fixture must have no other clients');
      const config = await observer.config('GET', 'maxmemory', 'maxclients', 'maxmemory-policy', 'appendonly', 'save');
      const settings = new Map();
      for (let i = 0; i < config.length; i += 2) settings.set(config[i], config[i + 1]);
      assert.equal(settings.get('maxmemory'), String(25 * 1024 * 1024));
      assert.equal(settings.get('maxclients'), '50');
      assert.equal(settings.get('maxmemory-policy'), 'noeviction');
      assert.equal(settings.get('appendonly'), 'no');
      assert.equal(settings.get('save'), '');
    }
    const cwd = await mkdtemp(join(tmpdir(), 'flowtask-local-audit-'));
    const { MongoMemoryReplSet } = await import('mongodb-memory-server');
    db = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    const port = await freePort();
    const secret = randomUUID();
    const env = { ...process.env, NODE_ENV: 'development', MONGO_URI: db.getUri('flowtask-audit'), JWT_SECRET: secret,
      PORT: String(port), REDIS_URL: valkeyUrl, REDIS_DEV_ENABLED: valkeyUrl ? 'true' : 'false',
      REDIS_QUEUE_PREFIX: 'flowtask:queue', SOCKET_REDIS_ADAPTER: 'true',
      CLOUDINARY_CLOUD_NAME: 'isolated-audit', CLOUDINARY_API_KEY: 'test-only', CLOUDINARY_API_SECRET: 'test-only',
      ADMIN_EMAIL: 'bootstrap@audit.invalid', ADMIN_PASSWORD: '', SUPER_ADMIN_EMAILS: '', SUPER_ADMIN_PASSWORD: '',
      EMAIL_USER: '', EMAIL_PASS: '', SMTP_HOST: '127.0.0.1', SMTP_PORT: '1',
      VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '', CHAT_ENABLED: 'false', SLACK_ENABLED: 'false',
      CHAT_API_URL: '', CHAT_WEBHOOK_URL: '', CHATAPP_URL: 'http://localhost:5174', FRONTEND_URL: 'http://localhost:5173' };
    const launch = (args, serverEnv) => {
      const process = fork(fileURLToPath(import.meta.url), args, { cwd, env: serverEnv,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
      for (const stream of [process.stdout, process.stderr]) stream.on('data', chunk => { output += chunk.toString(); });
      return process;
    };
    child = launch(['server'], env);
    const base = `http://127.0.0.1:${port}`;
    await eventually(async () => {
      assert.equal(child.exitCode, null, output);
      assert.equal((await fetch(`${base}/api/health`)).status, 200);
    });
    assert.match(output, /Job service initialized/);
    assert.match(output, /workers.*12/);
    assert.match(output, valkeyUrl ? /"mode":"redis"/ : /"mode":"local"/);
    mongoose = (await import('mongoose')).default;
    await mongoose.connect(env.MONGO_URI);
    const bcrypt = (await import('bcryptjs')).default;
    const userId = new mongoose.Types.ObjectId(), workspaceId = new mongoose.Types.ObjectId();
    const email = 'member@audit.invalid', password = 'Audit-only-Password42!';
    await mongoose.connection.collection('users').insertOne({ _id: userId, name: 'Local audit', email,
      password: await bcrypt.hash(password, 10), isActive: true, role: 'employee', department: [],
      lastActiveWorkspace: workspaceId, accessType: 'full_department', allowedProjects: [] });
    await mongoose.connection.collection('workspaces').insertOne({ _id: workspaceId, name: 'Audit', slug: 'audit',
      owner: new mongoose.Types.ObjectId(), isActive: true, status: 'active', timezone: 'Asia/Kolkata' });
    await mongoose.connection.collection('workspacememberships').insertOne({ workspace: workspaceId, user: userId,
      status: 'active', kind: 'member', role: 'employee', department: [], accessType: 'full_department' });
    const login = () => fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
    const loginResponse = await login(); assert.equal(loginResponse.status, 200);
    const { token } = await loginResponse.json(); assert.ok(token);
    const headers = { Authorization: `Bearer ${token}`, 'x-workspace-id': String(workspaceId) };
    assert.equal((await fetch(`${base}/api/auth/verify`, { headers })).status, 200);
    const loadWorkspace = () => fetch(`${base}/api/workspaces/${workspaceId}`, { headers });
    assert.equal((await loadWorkspace()).status, 200);

    const require = createRequire(new URL('../../desktopApp/package.json', import.meta.url));
    socket = require('socket.io-client').io(base, { autoConnect: false, transports: ['websocket'], auth: { token, workspaceId: String(workspaceId) } });
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Local socket connection timed out')), 5000);
      socket.once('connect', () => { clearTimeout(timeout); resolve(); });
      socket.once('connect_error', error => { clearTimeout(timeout); reject(error); }); socket.connect();
    });
    socket.disconnect();

    const activity = { workspaceId: String(workspaceId), user: String(userId), type: 'card_created', description: 'Delayed local audit activity', contextType: 'card' };
    child.send({ activity });
    await eventually(async () => assert.equal(await mongoose.connection.collection('activities').countDocuments({ description: activity.description, workspaceId }), 1));

    const flowDb = mongoose.connection;
    const auditBoard = await flowDb.collection('boards').insertOne({ workspaceId, name: 'Recovery verification', owner: userId });
    const auditCard = await flowDb.collection('cards').insertOne({ workspaceId, board: auditBoard.insertedId, title: 'Recovery verification' });
    const recurrence = await flowDb.collection('recurringtasks').insertOne({
      workspaceId, board: auditBoard.insertedId, card: auditCard.insertedId, createdBy: userId,
      isActive: true, recurBehavior: 'whenDone', scheduleType: 'daysAfter', daysAfterOptions: { days: 1 },
    });
    const dueAt = new Date(Date.now() - 1000);
    const source = await flowDb.collection('subtasks').insertOne({
      workspaceId, board: auditBoard.insertedId, task: auditCard.insertedId, createdBy: userId,
      title: 'Completed occurrence', status: 'done', isRecurring: true, recurringTaskId: recurrence.insertedId,
      recurrenceDispatchAt: dueAt, __v: 5,
    });
    const occurrenceFilter = { workspaceId, recurringTaskId: recurrence.insertedId, occurrenceKey: `completion:${source.insertedId}` };
    child.send('recover-recurring');
    child.send('recover-recurring');
    await eventually(async () => {
      const generated = await flowDb.collection('subtasks').find(occurrenceFilter).toArray();
      assert.equal(generated.length, 1);
      assert.equal(+generated[0].dueDate, +dueAt);
      const completed = await flowDb.collection('subtasks').findOne({ _id: source.insertedId });
      assert.equal(completed.recurrenceDispatchAt, undefined);
      assert.equal(completed.__v, 5);
    }, 20000);
    // Local authentication must read current MongoDB state on every request.
    await mongoose.connection.collection('workspacememberships').updateOne({ workspace: workspaceId, user: userId }, { $set: { status: 'suspended' } });
    assert.equal((await loadWorkspace()).status, 403);
    for (let i = 0; i < 9; i++) assert.equal((await login()).status, 200);
    assert.equal((await login()).status, 429);

    let sharedValkey, sharedRestart;
    if (chatDir) {
      const chatPort = await freePort();
      const chatBase = `http://127.0.0.1:${chatPort}`;
      const chatUri = db.getUri('chatapp-audit');
      const chatEnv = { ...env, MONGO_URI: chatUri, PORT: String(chatPort), BASE_URL: chatBase,
        JWT_SECRET: randomUUID(), JWT_REFRESH_SECRET: randomUUID(), FLOWTASK_ENABLED: 'false',
        HUDDLE_PRESENCE_MODE: valkeyUrl ? 'redis' : 'memory', CANVAS_COLLAB_ENABLED: 'true',
        CANVAS_COLLAB_PORT: String(await freePort()), SMTP_USER: '', SMTP_PASS: '' };
      chat = launch(['chatapp', resolve(chatDir, 'server', 'index.js')], chatEnv);
      await eventually(async () => {
        assert.equal(chat.exitCode, null);
        const health = await fetch(`${chatBase}/api/chat/health`);
        assert.equal(health.status, 200);
        assert.equal((await health.json()).cache.type, valkeyUrl ? 'redis' : 'memory');
      });
      assert.ok([401, 404].includes((await fetch(`${chatBase}/api/chat/debug/env`)).status));
      chatDb = await mongoose.createConnection(chatUri).asPromise();
      const chatUser = await chatDb.collection('chatusers').insertOne({ name: 'Local audit', email,
        password: await bcrypt.hash(password, 10), isActive: true, isEmailVerified: true, authProvider: 'native' });
      const chatLogin = await fetch(`${chatBase}/api/chat/auth/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }),
      });
      assert.equal(chatLogin.status, 200);
      const { data } = await chatLogin.json();
      assert.ok(data.accessToken);
      assert.equal((await fetch(`${chatBase}/api/chat/auth/me`, { headers: { Authorization: `Bearer ${data.accessToken}` } })).status, 200);

      const chatWorkspace = await chatDb.collection('workspaces').findOne({ isActive: true });
      assert.ok(chatWorkspace);
      await chatDb.collection('workspacememberships').updateOne({
        userId: chatUser.insertedId, workspaceId: chatWorkspace._id,
      }, { $set: { role: 'member', isActive: true } }, { upsert: true });
      const chatChannel = await chatDb.collection('channels').insertOne({
        workspaceId: chatWorkspace._id, name: 'Redis verification', slug: 'redis-verification',
        visibility: 'public', type: 'public', isArchived: false,
      });
      const scheduled = chatDb.collection('scheduledmessages');
      const messages = chatDb.collection('messages');
      const attachment = await chatDb.collection('fileassets').insertOne({
        workspaceId: chatWorkspace._id, uploadedBy: chatUser.insertedId, status: 'active',
        fileName: 'verification.txt', mimeType: 'text/plain', fileSize: 12, url: 'https://audit.invalid/verification.txt',
      });
      const scheduledFixture = {
        workspaceId: chatWorkspace._id, channelId: chatChannel.insertedId, authorId: chatUser.insertedId,
        content: 'Scheduled delivery verification', mentions: [],
        attachments: [{
          fileId: attachment.insertedId, fileName: 'verification.txt', mimeType: 'text/plain', fileSize: 12,
          url: 'https://audit.invalid/verification.txt',
        }],
        scheduledAt: new Date(Date.now() + 60000), status: 'pending',
      };
      const oldId = mongoose.Types.ObjectId.createFromTime(Math.floor(Date.now() / 1000) - 86400);
      const { insertedId: scheduledId } = await scheduled.insertOne({ ...scheduledFixture, _id: oldId });
      const sendNow = () => fetch(`${chatBase}/api/chat/messages/send-now/${scheduledId}`, {
        method: 'POST', headers: { Authorization: `Bearer ${data.accessToken}`, 'x-workspace-id': String(chatWorkspace._id) },
      });
      const attempts = await Promise.all([sendNow(), sendNow()]);
      assert.deepEqual(attempts.map(response => response.status).sort(), [200, 404]);
      const delivered = await scheduled.findOne({ _id: scheduledId });
      assert.equal(String(delivered.sentMessageId), String(delivered.deliveryMessageId));
      assert.ok(delivered.sentMessageId.getTimestamp() > scheduledId.getTimestamp());
      assert.equal(await messages.countDocuments({ _id: delivered.sentMessageId, workspaceId: chatWorkspace._id }), 1);

      // A crash can leave MongoDB committed while the scheduler still shows processing.
      const abandonedClaim = { status: 'processing', deliveryClaim: 'interrupted', deliveryLeaseUntil: new Date(0) };
      await scheduled.updateOne({ _id: scheduledId }, { $set: abandonedClaim, $unset: { sentMessageId: '' } });
      const { insertedId: interruptedId } = await scheduled.insertOne({ ...scheduledFixture, _id: new mongoose.Types.ObjectId(), ...abandonedClaim });
      await eventually(async () => {
        for (const id of [scheduledId, interruptedId]) {
          const row = await scheduled.findOne({ _id: id });
          assert.equal(row.status, 'sent');
          assert.equal(String(row.sentMessageId), String(row.deliveryMessageId));
          assert.equal(await messages.countDocuments({ _id: row.sentMessageId, workspaceId: chatWorkspace._id, channelId: chatChannel.insertedId }), 1);
          assert.equal(await chatDb.collection('filereferences').countDocuments({
            workspaceId: chatWorkspace._id, messageId: row.sentMessageId, fileId: attachment.insertedId,
          }), 1);
        }
        assert.equal(await messages.countDocuments({ workspaceId: chatWorkspace._id, channelId: chatChannel.insertedId }), 2);
      }, 45000);

      if (restartValkey) {
        const runId = async () => (await observer.info('server')).match(/^run_id:([^\r\n]+)/m)?.[1];
        const before = await runId();
        assert.ok(before);
        const marker = `flowtask:audit:before-restart:${randomUUID()}`;
        await observer.set(marker, '1', 'EX', 90);
        const restartDueAt = new Date(Date.now() + 18000);
        const { insertedId: restartSchedule } = await scheduled.insertOne({
          ...scheduledFixture, scheduledAt: restartDueAt, content: 'Shared restart verification',
        });
        const { insertedId: restartSource } = await flowDb.collection('subtasks').insertOne({
          workspaceId, board: auditBoard.insertedId, task: auditCard.insertedId, createdBy: userId,
          title: 'Completed before shared restart', status: 'done', isRecurring: true,
          recurringTaskId: recurrence.insertedId, recurrenceDispatchAt: restartDueAt, __v: 5,
        });
        const { pid: flowPid } = child, { pid: chatPid } = chat;
        compose('restart', 'valkey');
        await eventually(async () => {
          const after = await runId();
          assert.ok(after && before !== after);
          assert.equal(await observer.exists(marker), 0);
          assert.equal(child.pid, flowPid);
          assert.equal(chat.pid, chatPid);
          assert.equal(child.exitCode, null);
          assert.equal(chat.exitCode, null);
          assert.equal((await fetch(`${base}/api/health`)).status, 200);
          const chatHealth = await fetch(`${chatBase}/api/chat/health`);
          assert.equal(chatHealth.status, 200);
          assert.equal((await chatHealth.json()).cache.type, 'redis');
          assert.equal(await observer.get('flowtask:queues:schedule-recovery:v1:flowtask:queue'), 'ready');
          const delivery = await scheduled.findOne({ _id: restartSchedule });
          assert.equal(delivery.status, 'sent');
          assert.equal(await messages.countDocuments({ _id: delivery.sentMessageId, workspaceId: chatWorkspace._id }), 1);
          assert.equal(await flowDb.collection('subtasks').countDocuments({
            workspaceId, recurringTaskId: recurrence.insertedId, occurrenceKey: `completion:${restartSource}`,
          }), 1);
        }, 65000);
        sharedRestart = { volatileDataLost: true, originalProcessesHealthy: true, flowRecurrenceRecovered: true, chatDeliveryRecovered: true };
      }

      await chatDb.collection('workspacememberships').updateOne({ userId: chatUser.insertedId, workspaceId: chatWorkspace._id }, { $set: { isActive: false } });
      const { insertedId: revokedId } = await scheduled.insertOne({ ...scheduledFixture, ...abandonedClaim });
      await eventually(async () => {
        assert.equal((await scheduled.findOne({ _id: revokedId })).status, 'failed');
        assert.equal(await messages.countDocuments({ workspaceId: chatWorkspace._id, channelId: chatChannel.insertedId }), restartValkey ? 3 : 2);
      }, 45000);
    }
    if (observer) {
      assert.equal(await observer.exists('flowtask:queue:flowtask.cleanup:meta'), 1);
      if (chatDir) assert.equal(await observer.exists('bull:scheduled-messages:meta'), 1);
      const info = await observer.info();
      const field = name => info.match(new RegExp(`^${name}:([^\\r\\n]+)`, 'm'))?.[1];
      sharedValkey = { version: field('valkey_version'), connections: Number(field('connected_clients')) - 1,
        usedMemory: Number(field('used_memory')), maxMemory: Number(field('maxmemory')), commands: Number(field('total_commands_processed')) };
      if (chatDir) {
        assert.ok(sharedValkey.connections >= 23);
        const overlapPort = await freePort();
        overlap = launch(['server'], { ...env, PORT: String(overlapPort) });
        await eventually(async () => {
          assert.equal(overlap.exitCode, null);
          assert.equal((await fetch(`http://127.0.0.1:${overlapPort}/api/health`)).status, 200);
        });
        const overlapInfo = await observer.info();
        const readField = name => Number(overlapInfo.match(new RegExp(`^${name}:(\\d+)`, 'm'))?.[1]);
        sharedValkey.overlapConnections = readField('connected_clients') - 1;
        sharedValkey.overlapUsedMemory = readField('used_memory');
        sharedValkey.overlapPeakMemory = readField('used_memory_peak');
        assert.ok(sharedValkey.overlapConnections > sharedValkey.connections && sharedValkey.overlapConnections < 50);
        assert.ok(sharedValkey.overlapPeakMemory < sharedValkey.maxMemory);
        await stop(overlap);
      }
    }
    await stop(chat);
    await stop(child);
    console.log('LOCAL_AUDIT_RESULT ' + JSON.stringify({ realStartup: true, workers: 12, sharedValkey, sharedRestart,
      chatStartupAndLogin: Boolean(chatDir), chatScheduleCrashRecovery: Boolean(chatDir),
      jwtLogin: true, localSockets: true, delayedDatabaseJob: true, completionRecurrenceRecovery: true,
      freshMembershipReads: true, rateLimit429: true, cleanShutdown: true }));
  } catch (error) {
    console.error('Local verification failed:', error.message, '\nBackend output:\n', output);
    process.exitCode = 1;
  } finally {
    socket?.disconnect(); observer?.disconnect();
    for (const process of [overlap, chat, child]) if (process?.exitCode === null) process.kill();
    await chatDb?.close();
    await mongoose?.disconnect(); await db?.stop();
  }
}
