import { QueueEvents } from 'bullmq';
import IORedis from 'ioredis';

const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
const connection = new IORedis(redisUrl, { maxRetriesPerRequest: null });

// Phase 0 placeholder: just prove worker process can boot with redis config.
const queueEvents = new QueueEvents('sticker-pack-jobs', {
  connection,
});

queueEvents.on('error', (err) => {
  console.error('[worker] queue error:', err.message);
});

console.log('[worker] booted (phase 0) with redis =', redisUrl);
