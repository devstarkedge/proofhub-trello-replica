export function redisConfig(env) {
  const production = env.NODE_ENV === 'production';
  const localRuntime = (!env.NODE_ENV || env.NODE_ENV === 'development') && env.REDIS_DEV_ENABLED === 'true';
  const enabled = production || localRuntime;
  const cacheEnabled = enabled || env.NODE_ENV !== 'test' && Boolean(env.REDIS_URL?.trim());
  const integer = (key, fallback) => {
    if (!enabled || !env[key]) return fallback;
    const value = Number(env[key]);
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${key} must be a positive integer`);
    return value;
  };
  const url = cacheEnabled ? env.REDIS_URL?.trim() : null;
  if (enabled && !url) throw new Error('Redis runtime requires REDIS_URL for jobs, distributed rate limits and realtime delivery');
  if (url) {
    let parsed;
    try {
      parsed = new URL(url);
      if (!['redis:', 'rediss:'].includes(parsed.protocol) || !parsed.hostname || parsed.hash) throw new Error();
    } catch {
      throw new Error('REDIS_URL must be a valid redis:// or rediss:// connection URL');
    }
    if (localRuntime && !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
      throw new Error('REDIS_DEV_ENABLED requires a loopback REDIS_URL');
    }
  }
  // Production retains the existing BullMQ keys until an explicit migration.
  const queuePrefix = (enabled && env.REDIS_QUEUE_PREFIX?.trim()) || (localRuntime ? 'flowtask:queue' : 'bull');
  if (!/^[a-zA-Z0-9_-]+(?::[a-zA-Z0-9_-]+)*$/.test(queuePrefix)) {
    throw new Error('REDIS_QUEUE_PREFIX must contain only letters, digits, dashes, underscores and colon separators');
  }
  const commandTimeoutMs = integer('REDIS_COMMAND_TIMEOUT_MS', 5000);
  return {
    enabled, cacheEnabled, url, queuePrefix,
    socketAdapterEnabled: enabled && env.SOCKET_REDIS_ADAPTER !== 'false',
    connectTimeoutMs: integer('REDIS_CONNECT_TIMEOUT_MS', 5000),
    commandTimeoutMs,
    rateLimitTimeoutMs: Math.min(integer('REDIS_RATE_LIMIT_TIMEOUT_MS', 500), commandTimeoutMs),
    shutdownTimeoutMs: integer('REDIS_SHUTDOWN_TIMEOUT_MS', 5000),
    errorLogIntervalMs: integer('REDIS_ERROR_LOG_INTERVAL_MS', 60000),
  };
}
