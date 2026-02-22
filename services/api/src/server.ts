import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { Queue } from 'bullmq';
import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import type { FastifyRequest } from 'fastify';

type ItemStatus = 'pending' | 'processing' | 'done' | 'failed';
type PackStatus = 'draft' | 'queued' | 'processing' | 'completed' | 'failed';
type JobStatus = 'queued' | 'processing' | 'completed' | 'failed';
type JobEventType =
  | 'snapshot'
  | 'queued'
  | 'item-processing'
  | 'item-done'
  | 'item-failed'
  | 'completed'
  | 'failed';

interface UploadAsset {
  assetId: string;
  filePath: string;
  publicPath: string;
  createdAt: string;
}

interface PackItem {
  seq: number;
  assetId: string;
  sourcePath: string;
  status: ItemStatus;
  outputPath?: string;
  error?: string;
  updatedAt: string;
}

interface PackProgress {
  total: number;
  pending: number;
  processing: number;
  done: number;
  failed: number;
  percent: number;
}

interface PackRecord {
  packId: string;
  name?: string;
  status: PackStatus;
  items: PackItem[];
  progress: PackProgress;
  jobId?: string;
  createdAt: string;
  updatedAt: string;
}

interface JobRecord {
  jobId: string;
  packId: string;
  status: JobStatus;
  progress: PackProgress;
  createdAt: string;
  updatedAt: string;
}

interface JobEvent {
  jobId: string;
  packId: string;
  type: JobEventType;
  seq?: number;
  message?: string;
  progress?: PackProgress;
  timestamp: string;
}

interface CreatePackBody {
  name?: string;
  items: Array<{
    seq?: number;
    assetId: string;
  }>;
}

interface GeneratePackJobData {
  packId: string;
  items: Array<{
    seq: number;
    assetId: string;
    sourcePath: string;
  }>;
}

interface InternalStatusBody {
  jobId: string;
  status: 'processing' | 'done' | 'failed';
  outputPath?: string;
  error?: string;
}

const app = Fastify({ logger: true });
const port = Number(process.env.API_PORT ?? 8787);
const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
const queueName = process.env.JOB_QUEUE_NAME ?? 'sticker-pack-jobs';
const internalToken = process.env.INTERNAL_TOKEN;

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const dataRoot = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.resolve(moduleDir, '../../../data');
const uploadsRoot = path.join(dataRoot, 'uploads');
const outputsRoot = path.join(dataRoot, 'outputs');

const queueConnection = { url: redisUrl, maxRetriesPerRequest: null };
const queue = new Queue<GeneratePackJobData, unknown, 'generate-pack'>(queueName, {
  connection: queueConnection,
});
const eventBus = new EventEmitter();
eventBus.setMaxListeners(0);

const uploads = new Map<string, UploadAsset>();
const packs = new Map<string, PackRecord>();
const jobs = new Map<string, JobRecord>();

const nowIso = (): string => new Date().toISOString();

const toMessage = (error: unknown): string => {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
};

const toAbsoluteUrl = (request: FastifyRequest, localPath: string): string => {
  const host = request.headers.host ?? `localhost:${port}`;
  const protocol = request.protocol ?? 'http';
  return `${protocol}://${host}${localPath}`;
};

const computeProgress = (items: PackItem[]): PackProgress => {
  const total = items.length;
  const pending = items.filter((item) => item.status === 'pending').length;
  const processing = items.filter((item) => item.status === 'processing').length;
  const done = items.filter((item) => item.status === 'done').length;
  const failed = items.filter((item) => item.status === 'failed').length;
  const finished = done + failed;

  return {
    total,
    pending,
    processing,
    done,
    failed,
    percent: total === 0 ? 0 : Math.round((finished / total) * 100),
  };
};

const derivePackStatus = (pack: PackRecord, progress: PackProgress): PackStatus => {
  const hasJob = Boolean(pack.jobId);
  if (!hasJob) {
    return 'draft';
  }
  if (progress.pending === progress.total && progress.processing === 0 && progress.done === 0 && progress.failed === 0) {
    return 'queued';
  }
  if (progress.pending > 0 || progress.processing > 0) {
    return 'processing';
  }
  if (progress.failed > 0) {
    return 'failed';
  }
  return 'completed';
};

const mapPackStatusToJobStatus = (status: PackStatus): JobStatus => {
  if (status === 'completed') {
    return 'completed';
  }
  if (status === 'failed') {
    return 'failed';
  }
  if (status === 'queued') {
    return 'queued';
  }
  return 'processing';
};

const recalcPack = (pack: PackRecord, touchUpdatedAt: boolean): PackProgress => {
  const progress = computeProgress(pack.items);
  pack.progress = progress;
  pack.status = derivePackStatus(pack, progress);
  if (touchUpdatedAt) {
    pack.updatedAt = nowIso();
  }
  return progress;
};

const serializeItem = (item: PackItem) => {
  return {
    seq: item.seq,
    assetId: item.assetId,
    status: item.status,
    outputPath: item.outputPath ?? null,
    error: item.error ?? null,
    updatedAt: item.updatedAt,
  };
};

const serializePack = (pack: PackRecord) => {
  return {
    packId: pack.packId,
    name: pack.name ?? null,
    status: pack.status,
    jobId: pack.jobId ?? null,
    progress: pack.progress,
    createdAt: pack.createdAt,
    updatedAt: pack.updatedAt,
  };
};

const emitJobEvent = (event: Omit<JobEvent, 'timestamp'>): void => {
  const payload: JobEvent = { ...event, timestamp: nowIso() };
  eventBus.emit('job-event', payload);
};

const normalizeToken = (value: string | string[] | undefined): string | undefined => {
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
};

async function bootstrap(): Promise<void> {
  if (!internalToken) {
    throw new Error('INTERNAL_TOKEN is required');
  }

  await mkdir(uploadsRoot, { recursive: true });
  await mkdir(outputsRoot, { recursive: true });

  await app.register(multipart);
  await app.register(fastifyStatic, {
    root: dataRoot,
    prefix: '/data/',
  });

  app.addHook('onClose', async () => {
    await queue.close();
  });

  app.get('/health', async () => {
    return {
      status: 'ok',
      service: 'api',
      timestamp: nowIso(),
    };
  });

  app.get('/ready', async () => {
    return {
      status: 'ready',
      checks: {
        process: 'ok',
      },
    };
  });

  app.post('/api/v1/uploads/reference', async (request, reply) => {
    const part = await request.file();
    if (!part) {
      return reply.code(400).send({ message: 'multipart file field is required' });
    }

    const assetId = randomUUID();
    const ext = path.extname(part.filename ?? '').toLowerCase();
    const safeExt = ext.length > 0 && ext.length <= 12 ? ext : '.bin';
    const filename = `${assetId}${safeExt}`;
    const filePath = path.join(uploadsRoot, filename);
    const publicPath = `/data/uploads/${filename}`;

    await pipeline(part.file, createWriteStream(filePath));

    uploads.set(assetId, {
      assetId,
      filePath,
      publicPath,
      createdAt: nowIso(),
    });

    return reply.code(201).send({
      assetId,
      path: publicPath,
      url: toAbsoluteUrl(request, publicPath),
    });
  });

  app.post('/api/v1/packs', async (request, reply) => {
    const body = request.body as CreatePackBody | undefined;
    if (!body || !Array.isArray(body.items) || body.items.length === 0) {
      return reply.code(400).send({ message: 'items is required and must be a non-empty array' });
    }

    const seenSeq = new Set<number>();
    const items: PackItem[] = [];

    for (let index = 0; index < body.items.length; index += 1) {
      const raw = body.items[index];
      const seq = Number.isInteger(raw.seq) ? Number(raw.seq) : index + 1;
      if (seq < 1) {
        return reply.code(400).send({ message: `invalid seq at index ${index}` });
      }
      if (seenSeq.has(seq)) {
        return reply.code(400).send({ message: `duplicate seq ${seq}` });
      }
      if (!raw.assetId || typeof raw.assetId !== 'string') {
        return reply.code(400).send({ message: `invalid assetId at index ${index}` });
      }

      const upload = uploads.get(raw.assetId);
      if (!upload) {
        return reply.code(400).send({ message: `assetId not found: ${raw.assetId}` });
      }

      seenSeq.add(seq);
      items.push({
        seq,
        assetId: raw.assetId,
        sourcePath: upload.filePath,
        status: 'pending',
        updatedAt: nowIso(),
      });
    }

    const timestamp = nowIso();
    const packId = randomUUID();
    const pack: PackRecord = {
      packId,
      name: body.name,
      status: 'draft',
      items: items.sort((a, b) => a.seq - b.seq),
      progress: computeProgress(items),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    packs.set(packId, pack);

    return reply.code(201).send({
      ...serializePack(pack),
      items: pack.items.map(serializeItem),
    });
  });

  app.post('/api/v1/packs/:packId/generate', async (request, reply) => {
    const { packId } = request.params as { packId: string };
    const pack = packs.get(packId);
    if (!pack) {
      return reply.code(404).send({ message: 'pack not found' });
    }

    if (pack.jobId) {
      const existingJob = jobs.get(pack.jobId);
      if (existingJob && (existingJob.status === 'queued' || existingJob.status === 'processing')) {
        return reply.code(409).send({ message: 'pack already has an active generate job', jobId: existingJob.jobId });
      }
    }

    const job = await queue.add(
      'generate-pack',
      {
        packId: pack.packId,
        items: pack.items.map((item) => ({
          seq: item.seq,
          assetId: item.assetId,
          sourcePath: item.sourcePath,
        })),
      },
      {
        removeOnComplete: 100,
        removeOnFail: 100,
      },
    );

    const jobId = String(job.id);
    pack.jobId = jobId;
    pack.status = 'queued';
    pack.updatedAt = nowIso();
    pack.progress = computeProgress(pack.items);

    const jobRecord: JobRecord = {
      jobId,
      packId: pack.packId,
      status: 'queued',
      progress: pack.progress,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    jobs.set(jobId, jobRecord);

    emitJobEvent({
      jobId,
      packId: pack.packId,
      type: 'queued',
      progress: pack.progress,
    });

    return reply.code(202).send({
      packId: pack.packId,
      jobId,
      status: 'queued',
    });
  });

  app.post('/api/v1/internal/packs/:packId/items/:seq/status', async (request, reply) => {
    const token = normalizeToken(request.headers['x-internal-token']);
    if (!token || token !== internalToken) {
      return reply.code(401).send({ message: 'unauthorized' });
    }

    const { packId, seq } = request.params as { packId: string; seq: string };
    const seqNum = Number(seq);
    if (!Number.isInteger(seqNum) || seqNum < 1) {
      return reply.code(400).send({ message: 'invalid seq' });
    }

    const body = request.body as InternalStatusBody | undefined;
    if (!body || !body.jobId || !body.status) {
      return reply.code(400).send({ message: 'jobId and status are required' });
    }

    const pack = packs.get(packId);
    if (!pack) {
      return reply.code(404).send({ message: 'pack not found' });
    }

    if (!pack.jobId) {
      pack.jobId = body.jobId;
    }

    const item = pack.items.find((candidate) => candidate.seq === seqNum);
    if (!item) {
      return reply.code(404).send({ message: 'pack item not found' });
    }

    item.status = body.status;
    item.updatedAt = nowIso();
    if (body.status === 'done' && body.outputPath) {
      item.outputPath = body.outputPath;
      item.error = undefined;
    } else if (body.status === 'failed') {
      item.error = body.error ?? 'generation failed';
    }

    const previousStatus = pack.status;
    const progress = recalcPack(pack, true);
    const jobStatus = mapPackStatusToJobStatus(pack.status);

    const jobRecord = jobs.get(body.jobId) ?? {
      jobId: body.jobId,
      packId,
      status: jobStatus,
      progress,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    jobRecord.status = jobStatus;
    jobRecord.progress = progress;
    jobRecord.updatedAt = nowIso();
    jobs.set(body.jobId, jobRecord);

    let eventType: JobEventType = 'item-processing';
    if (body.status === 'done') {
      eventType = 'item-done';
    } else if (body.status === 'failed') {
      eventType = 'item-failed';
    }

    emitJobEvent({
      jobId: body.jobId,
      packId,
      type: eventType,
      seq: seqNum,
      message: body.error,
      progress,
    });

    if (previousStatus !== pack.status && (pack.status === 'completed' || pack.status === 'failed')) {
      emitJobEvent({
        jobId: body.jobId,
        packId,
        type: pack.status === 'completed' ? 'completed' : 'failed',
        progress,
      });
    }

    return {
      ok: true,
      packId,
      seq: seqNum,
      status: item.status,
      packStatus: pack.status,
      progress,
    };
  });

  app.get('/api/v1/packs/:packId', async (request, reply) => {
    const { packId } = request.params as { packId: string };
    const pack = packs.get(packId);
    if (!pack) {
      return reply.code(404).send({ message: 'pack not found' });
    }

    recalcPack(pack, false);
    const job = pack.jobId ? jobs.get(pack.jobId) : undefined;

    return {
      ...serializePack(pack),
      jobStatus: job?.status ?? null,
      items: pack.items.map(serializeItem),
    };
  });

  app.get('/api/v1/packs/:packId/stickers', async (request, reply) => {
    const { packId } = request.params as { packId: string };
    const pack = packs.get(packId);
    if (!pack) {
      return reply.code(404).send({ message: 'pack not found' });
    }

    recalcPack(pack, false);
    return {
      packId: pack.packId,
      status: pack.status,
      progress: pack.progress,
      items: pack.items.map(serializeItem),
    };
  });

  app.get('/api/v1/jobs/:jobId/events', async (request, reply) => {
    const { jobId } = request.params as { jobId: string };
    const job = jobs.get(jobId);
    if (!job) {
      return reply.code(404).send({ message: 'job not found' });
    }

    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const send = (event: JobEvent): void => {
      reply.raw.write(`event: ${event.type}\n`);
      reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    const listener = (event: JobEvent): void => {
      if (event.jobId === jobId) {
        send(event);
      }
    };

    eventBus.on('job-event', listener);
    send({
      jobId,
      packId: job.packId,
      type: 'snapshot',
      progress: job.progress,
      message: job.status,
      timestamp: nowIso(),
    });

    const heartbeat = setInterval(() => {
      reply.raw.write(': keepalive\n\n');
    }, 15000);

    request.raw.on('close', () => {
      clearInterval(heartbeat);
      eventBus.off('job-event', listener);
    });
  });

  await app.listen({ port, host: '0.0.0.0' });
}

bootstrap().catch((error) => {
  app.log.error(toMessage(error));
  process.exit(1);
});
