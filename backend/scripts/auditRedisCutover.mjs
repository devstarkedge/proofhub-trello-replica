import Redis from 'ioredis';
import config from '../config/index.js';
import { allQueues } from '../queues/index.js';

const queueStates = [
  ['waiting', 'llen', 'wait'],
  ['active', 'llen', 'active'],
  ['paused', 'llen', 'paused'],
  ['delayed', 'zcard', 'delayed'],
  ['prioritized', 'zcard', 'prioritized'],
  ['waitingChildren', 'zcard', 'waiting-children'],
  ['repeatDefinitions', 'zcard', 'repeat'],
  ['failed', 'zcard', 'failed'],
];

async function inspect(url, prefix) {
  const redis = new Redis(url, {
    lazyConnect: true, enableReadyCheck: false, enableOfflineQueue: false,
    connectTimeout: 3000, commandTimeout: 5000, retryStrategy: () => null,
  });
  redis.on('error', () => {});

  try {
    await redis.connect();
    const info = await redis.info();
    const metric = key => info.match(new RegExp(`^${key}:([^\\r\\n]+)`, 'm'))?.[1];
    const pipeline = redis.pipeline();
    for (const { name } of allQueues) {
      for (const [, method, key] of queueStates) pipeline[method](`${prefix}:${name}:${key}`);
    }
    const results = await pipeline.exec();
    if (results.some(([error]) => error)) throw new Error('Queue inventory was incomplete');
    const totals = Object.fromEntries(queueStates.map(([label]) => [label, 0]));
    const queues = allQueues.map(({ name }, position) => {
      const counts = Object.fromEntries(queueStates.map(([label], index) => {
        const count = results[position * queueStates.length + index][1];
        totals[label] += count;
        return [label, count];
      }));
      return { name, ...counts };
    });

    return {
      prefix, queues, totals,
      memory: Number(metric('used_memory')) || null,
      maxMemory: Number(metric('maxmemory')) || null,
      clientsIncludingProbe: Number(metric('connected_clients')) || null,
      maxClients: Number(metric('maxclients')) || null,
      memoryPolicy: metric('maxmemory_policy'),
      evictedKeys: Number(metric('evicted_keys')),
      rejectedConnections: Number(metric('rejected_connections')),
    };
  } finally {
    redis.disconnect();
  }
}

try {
  if (!config.redis.url) throw new Error('REDIS_URL is required');
  const targetUrl = process.env.FLOWTASK_TARGET_REDIS_URL;
  const source = await inspect(config.redis.url, config.redis.queuePrefix);
  const target = targetUrl ? await inspect(targetUrl, 'flowtask:queue') : undefined;
  console.log(JSON.stringify({ source, target }, null, 2));
} catch (error) {
  console.error('Redis cutover inventory failed', error.code || error.name);
  process.exitCode = 1;
}
