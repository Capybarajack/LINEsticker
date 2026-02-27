import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { Queue } from 'bullmq';
import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import type { FastifyRequest } from 'fastify';

type ItemStatus = 'pending' | 'processing' | 'done' | 'failed';
type PackStatus = 'draft' | 'queued' | 'processing' | 'completed' | 'failed';
type JobStatus = 'queued' | 'processing' | 'completed' | 'failed';
type ExportStatus = 'building' | 'ready' | 'failed';
type QueueJobName = 'generate-pack' | 'export-zip';
type QueueMode = 'redis' | 'local';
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
  text?: string;
  sourcePath: string;
  status: ItemStatus;
  retryCount: number;
  lastRetryAt?: string;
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
  style?: string;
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
  style?: string;
  items: Array<{
    seq?: number;
    assetId: string;
    text?: string;
  }>;
}

interface GeneratePackJobData {
  packId: string;
  items: Array<{
    seq: number;
    assetId: string;
    text?: string;
    style?: string;
    sourcePath: string;
  }>;
}

interface ExportZipJobData {
  packId: string;
  exportId: string;
  createdAt: string;
  totals: {
    done: number;
    failed: number;
    total: number;
  };
  items: Array<{
    seq: number;
    outputPath: string;
  }>;
}

type QueueJobData = GeneratePackJobData | ExportZipJobData;

interface QueueAdapterResult {
  id: string | number;
}

interface QueueAdapter {
  mode: QueueMode;
  setup: () => Promise<void>;
  add: (name: QueueJobName, data: QueueJobData) => Promise<QueueAdapterResult>;
  close: () => Promise<void>;
}

interface LocalQueueJobFile {
  id: string;
  name: QueueJobName;
  data: QueueJobData;
  createdAt: string;
}

interface InternalStatusBody {
  jobId: string;
  status: 'processing' | 'done' | 'failed';
  outputPath?: string;
  error?: string;
}

interface InternalExportStatusBody {
  status: 'ready' | 'failed';
  outputPath?: string;
  error?: string;
}

interface ExportRecord {
  exportId: string;
  packId: string;
  jobId: string;
  status: ExportStatus;
  expiresAt?: string;
  path?: string;
  url?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

const readEnvInt = (name: string, fallback: number): number => {
  const rawValue = process.env[name];
  if (rawValue === undefined) {
    return fallback;
  }
  const parsed = Number.parseInt(rawValue, 10);
  if (Number.isNaN(parsed) || parsed < 0) {
    return fallback;
  }
  return parsed;
};

const app = Fastify({ logger: true });
const port = Number(process.env.API_PORT ?? 8787);
const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
const queueName = process.env.JOB_QUEUE_NAME ?? 'sticker-pack-jobs';
const queueMode: QueueMode = process.env.QUEUE_MODE?.toLowerCase() === 'local' ? 'local' : 'redis';
const internalToken = process.env.INTERNAL_TOKEN;
const retryMaxAttempts = readEnvInt('RETRY_MAX_ATTEMPTS', 2);
const retryBackoffMs = readEnvInt('RETRY_BACKOFF_MS', 3000);
const zipTtlHours = readEnvInt('ZIP_TTL_HOURS', 24);
const zipTtlMs = zipTtlHours * 60 * 60 * 1000;
const exportCleanupIntervalMs = 5 * 60 * 1000;
const defaultCorsOrigins = ['http://localhost:5173', 'http://127.0.0.1:5173'];
const configuredCorsOrigins = (process.env.CORS_ORIGIN ?? '')
  .split(',')
  .map((origin) => origin.trim())
  .filter((origin) => origin.length > 0);
const allowedCorsOrigins =
  configuredCorsOrigins.length > 0 ? Array.from(new Set(configuredCorsOrigins)) : defaultCorsOrigins;
const allowedCorsOriginSet = new Set(allowedCorsOrigins);

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const dataRoot = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.resolve(moduleDir, '../../../data');
const uploadsRoot = path.join(dataRoot, 'uploads');
const outputsRoot = path.join(dataRoot, 'outputs');
const exportsRoot = path.join(dataRoot, 'exports');
const localQueueRoot = path.join(dataRoot, 'local-queue', queueName);
const localQueuePendingDir = path.join(localQueueRoot, 'pending');
const localQueueProcessingDir = path.join(localQueueRoot, 'processing');
const localQueueFailedDir = path.join(localQueueRoot, 'failed');
const nowIso = (): string => new Date().toISOString();

const createQueueAdapter = (): QueueAdapter => {
  if (queueMode === 'local') {
    return {
      mode: 'local',
      setup: async () => {
        await mkdir(localQueuePendingDir, { recursive: true });
        await mkdir(localQueueProcessingDir, { recursive: true });
        await mkdir(localQueueFailedDir, { recursive: true });
      },
      add: async (name, data) => {
        const id = randomUUID();
        const createdAt = nowIso();
        const fileName = `${Date.now()}-${id}.json`;
        const pendingFilePath = path.join(localQueuePendingDir, fileName);
        const tempFilePath = path.join(localQueuePendingDir, `${fileName}.tmp`);
        const jobFile: LocalQueueJobFile = {
          id,
          name,
          data,
          createdAt,
        };
        await writeFile(tempFilePath, JSON.stringify(jobFile));
        await rename(tempFilePath, pendingFilePath);
        return { id };
      },
      close: async () => {},
    };
  }

  const queueConnection = { url: redisUrl, maxRetriesPerRequest: null };
  const queue = new Queue<QueueJobData, unknown, QueueJobName>(queueName, {
    connection: queueConnection,
  });
  return {
    mode: 'redis',
    setup: async () => {},
    add: async (name, data) => {
      const job = await queue.add(name, data, {
        removeOnComplete: 100,
        removeOnFail: 100,
      });
      return { id: job.id ?? randomUUID() };
    },
    close: async () => {
      await queue.close();
    },
  };
};

const queueAdapter = createQueueAdapter();
const eventBus = new EventEmitter();
eventBus.setMaxListeners(0);

const uploads = new Map<string, UploadAsset>();
const packs = new Map<string, PackRecord>();
const jobs = new Map<string, JobRecord>();
const exportRecords = new Map<string, ExportRecord>();
let exportCleanupTimer: NodeJS.Timeout | undefined;

const computeExportExpiresAt = (): string => new Date(Date.now() + zipTtlMs).toISOString();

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

const toFsPathFromPublicDataPath = (publicPath: string): string | undefined => {
  if (!publicPath.startsWith('/data/')) {
    return undefined;
  }
  const relativePath = publicPath.slice('/data/'.length);
  if (!relativePath || relativePath.includes('..')) {
    return undefined;
  }
  const resolvedPath = path.resolve(dataRoot, relativePath);
  const resolvedRoot = path.resolve(dataRoot);
  if (resolvedPath !== resolvedRoot && !resolvedPath.startsWith(`${resolvedRoot}${path.sep}`)) {
    return undefined;
  }
  return resolvedPath;
};

const toExportFilePath = (exportRecord: ExportRecord): string => {
  return path.join(exportsRoot, exportRecord.packId, `${exportRecord.exportId}.zip`);
};

const isExportExpired = (exportRecord: ExportRecord, nowMs: number = Date.now()): boolean => {
  if (!exportRecord.expiresAt) {
    return false;
  }
  const expiresAtMs = Date.parse(exportRecord.expiresAt);
  if (Number.isNaN(expiresAtMs)) {
    return false;
  }
  return nowMs >= expiresAtMs;
};

const markExportExpired = (exportRecord: ExportRecord): void => {
  exportRecord.status = 'failed';
  exportRecord.path = undefined;
  exportRecord.url = undefined;
  exportRecord.error = 'export expired';
  exportRecord.updatedAt = nowIso();
};

const cleanupExpiredExports = async (): Promise<void> => {
  const nowMs = Date.now();
  for (const exportRecord of exportRecords.values()) {
    if (!isExportExpired(exportRecord, nowMs)) {
      continue;
    }

    const filePath = toExportFilePath(exportRecord);
    try {
      await unlink(filePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        app.log.warn(
          {
            exportId: exportRecord.exportId,
            filePath,
            error: toMessage(error),
          },
          'failed to remove expired export file',
        );
      }
    }

    exportRecords.delete(exportRecord.exportId);
  }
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
    text: item.text ?? null,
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
    style: pack.style ?? null,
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

const hasActiveGenerateJob = (pack: PackRecord): boolean => {
  if (!pack.jobId) {
    return false;
  }
  const existingJob = jobs.get(pack.jobId);
  return Boolean(existingJob && (existingJob.status === 'queued' || existingJob.status === 'processing'));
};

const enqueueQueueJob = async (name: QueueJobName, data: QueueJobData): Promise<string> => {
  const job = await queueAdapter.add(name, data);
  return String(job.id);
};

const enqueueGeneratePackJob = async (pack: PackRecord, items: PackItem[]): Promise<JobRecord> => {
  const jobId = await enqueueQueueJob(
    'generate-pack',
    {
      packId: pack.packId,
      items: items.map((item) => ({
        seq: item.seq,
        assetId: item.assetId,
        sourcePath: item.sourcePath,
        text: item.text,
        style: pack.style,
      })),
    },
  );

  const timestamp = nowIso();
  pack.jobId = jobId;
  pack.status = 'queued';
  pack.updatedAt = timestamp;
  pack.progress = computeProgress(pack.items);

  const jobRecord: JobRecord = {
    jobId,
    packId: pack.packId,
    status: 'queued',
    progress: pack.progress,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  jobs.set(jobId, jobRecord);

  emitJobEvent({
    jobId,
    packId: pack.packId,
    type: 'queued',
    progress: pack.progress,
  });

  return jobRecord;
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
  await mkdir(exportsRoot, { recursive: true });
  await queueAdapter.setup();

  await app.register(cors, {
    origin: (origin, callback) => {
      if (!origin) {
        callback(null, true);
        return;
      }
      callback(null, allowedCorsOriginSet.has(origin));
    },
  });
  await app.register(multipart);
  await app.register(fastifyStatic, {
    root: dataRoot,
    prefix: '/data/',
  });

  exportCleanupTimer = setInterval(() => {
    void cleanupExpiredExports().catch((error) => {
      app.log.warn({ error: toMessage(error) }, 'export cleanup failed');
    });
  }, exportCleanupIntervalMs);
  exportCleanupTimer.unref?.();

  app.addHook('onClose', async () => {
    if (exportCleanupTimer) {
      clearInterval(exportCleanupTimer);
      exportCleanupTimer = undefined;
    }
    if (queueAdapter.mode === 'redis') {
      await queueAdapter.close();
    }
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
        text: typeof raw.text === 'string' ? raw.text.slice(0, 40) : undefined,
        sourcePath: upload.filePath,
        status: 'pending',
        retryCount: 0,
        updatedAt: nowIso(),
      });
    }

    const timestamp = nowIso();
    const packId = randomUUID();
    const pack: PackRecord = {
      packId,
      name: body.name,
      style: typeof body.style === 'string' ? body.style.slice(0, 64) : undefined,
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

    if (hasActiveGenerateJob(pack)) {
      return reply.code(409).send({ message: 'pack already has an active generate job', jobId: pack.jobId });
    }

    const jobRecord = await enqueueGeneratePackJob(pack, pack.items);

    return reply.code(202).send({
      packId: pack.packId,
      jobId: jobRecord.jobId,
      status: 'queued',
    });
  });

  app.post('/api/v1/packs/:packId/items/:seq/retry', async (request, reply) => {
    const { packId, seq } = request.params as { packId: string; seq: string };
    const pack = packs.get(packId);
    if (!pack) {
      return reply.code(404).send({ message: 'pack not found' });
    }

    const seqNum = Number(seq);
    if (!Number.isInteger(seqNum) || seqNum < 1) {
      return reply.code(400).send({ message: 'invalid seq' });
    }

    const item = pack.items.find((candidate) => candidate.seq === seqNum);
    if (!item) {
      return reply.code(404).send({ message: 'pack item not found' });
    }
    if (item.status !== 'failed' && item.status !== 'done') {
      return reply.code(409).send({ message: 'retry is allowed only for failed or done items' });
    }
    if (item.retryCount >= retryMaxAttempts) {
      return reply.code(409).send({
        message: 'retry limit reached',
        retryCount: item.retryCount,
        maxAttempts: retryMaxAttempts,
      });
    }

    if (retryBackoffMs > 0 && item.lastRetryAt) {
      const lastRetryAtMs = Date.parse(item.lastRetryAt);
      if (!Number.isNaN(lastRetryAtMs)) {
        const elapsedMs = Date.now() - lastRetryAtMs;
        if (elapsedMs < retryBackoffMs) {
          return reply.code(429).send({
            message: 'retry backoff in effect',
            retryAfterMs: retryBackoffMs - elapsedMs,
          });
        }
      }
    }

    item.retryCount += 1;
    item.lastRetryAt = nowIso();
    item.status = 'pending';
    item.outputPath = undefined;
    item.error = undefined;
    item.updatedAt = nowIso();

    const progress = recalcPack(pack, true);
    const activeJob = hasActiveGenerateJob(pack);
    let jobId = pack.jobId ?? null;

    if (activeJob && pack.jobId) {
      const jobRecord = jobs.get(pack.jobId);
      if (jobRecord) {
        jobRecord.progress = progress;
        jobRecord.updatedAt = nowIso();
      }
    } else {
      const jobRecord = await enqueueGeneratePackJob(pack, [item]);
      jobId = jobRecord.jobId;
    }

    return {
      jobId,
      pack: serializePack(pack),
      item: serializeItem(item),
    };
  });

  app.post('/api/v1/packs/:packId/export', async (request, reply) => {
    const { packId } = request.params as { packId: string };
    const pack = packs.get(packId);
    if (!pack) {
      return reply.code(404).send({ message: 'pack not found' });
    }

    recalcPack(pack, false);
    const doneItems = pack.items
      .filter((item) => item.status === 'done' && typeof item.outputPath === 'string')
      .map((item) => ({ seq: item.seq, outputPath: item.outputPath as string }));
    if (doneItems.length === 0) {
      return reply.code(409).send({ message: 'export requires at least one done item' });
    }

    const exportId = randomUUID();
    const timestamp = nowIso();
    const exportRecord: ExportRecord = {
      exportId,
      packId,
      jobId: '',
      status: 'building',
      createdAt: timestamp,
      updatedAt: timestamp,
      url: `/api/v1/exports/${exportId}/download`,
    };
    exportRecords.set(exportId, exportRecord);

    try {
      const jobId = await enqueueQueueJob(
        'export-zip',
        {
          packId,
          exportId,
          createdAt: timestamp,
          totals: {
            done: pack.progress.done,
            failed: pack.progress.failed,
            total: pack.progress.total,
          },
          items: doneItems,
        },
      );

      exportRecord.jobId = jobId;
      exportRecord.updatedAt = nowIso();
      exportRecords.set(exportId, exportRecord);

      return reply.code(202).send({
        exportId,
        packId,
        jobId,
        status: exportRecord.status,
      });
    } catch (error) {
      exportRecord.status = 'failed';
      exportRecord.error = toMessage(error);
      exportRecord.updatedAt = nowIso();
      exportRecords.set(exportId, exportRecord);
      return reply.code(500).send({
        message: 'failed to enqueue export job',
        exportId,
      });
    }
  });

  app.get('/api/v1/exports/:exportId', async (request, reply) => {
    const { exportId } = request.params as { exportId: string };
    const exportRecord = exportRecords.get(exportId);
    if (!exportRecord) {
      return reply.code(404).send({ message: 'export not found' });
    }
    if (isExportExpired(exportRecord)) {
      markExportExpired(exportRecord);
      return reply.code(410).send({
        message: 'export expired',
        exportId: exportRecord.exportId,
        packId: exportRecord.packId,
        status: exportRecord.status,
        expiresAt: exportRecord.expiresAt ?? null,
      });
    }

    return {
      exportId: exportRecord.exportId,
      packId: exportRecord.packId,
      jobId: exportRecord.jobId,
      status: exportRecord.status,
      expiresAt: exportRecord.expiresAt ?? null,
      path: exportRecord.path ?? null,
      url: exportRecord.url ? toAbsoluteUrl(request, exportRecord.url) : null,
      downloadUrl:
        exportRecord.status === 'ready' && exportRecord.url
          ? toAbsoluteUrl(request, exportRecord.url)
          : null,
      error: exportRecord.error ?? null,
      createdAt: exportRecord.createdAt,
      updatedAt: exportRecord.updatedAt,
    };
  });

  app.get('/api/v1/exports/:exportId/download', async (request, reply) => {
    const { exportId } = request.params as { exportId: string };
    const exportRecord = exportRecords.get(exportId);
    if (!exportRecord) {
      return reply.code(404).send({ message: 'export not found' });
    }
    if (isExportExpired(exportRecord)) {
      markExportExpired(exportRecord);
      return reply.code(410).send({
        message: 'export expired',
        exportId: exportRecord.exportId,
        expiresAt: exportRecord.expiresAt ?? null,
      });
    }
    if (exportRecord.status !== 'ready' || !exportRecord.path) {
      return reply.code(409).send({ message: 'export is not ready' });
    }

    const filePath = toFsPathFromPublicDataPath(exportRecord.path);
    if (!filePath) {
      return reply.code(500).send({ message: 'invalid export file path' });
    }

    try {
      await access(filePath);
    } catch {
      return reply.code(404).send({ message: 'export file not found' });
    }

    reply.header('content-type', 'application/zip');
    reply.header('content-disposition', `attachment; filename="${exportRecord.exportId}.zip"`);
    return reply.send(createReadStream(filePath));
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
      item.outputPath = undefined;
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

  app.post('/api/v1/internal/exports/:exportId/status', async (request, reply) => {
    const token = normalizeToken(request.headers['x-internal-token']);
    if (!token || token !== internalToken) {
      return reply.code(401).send({ message: 'unauthorized' });
    }

    const { exportId } = request.params as { exportId: string };
    const exportRecord = exportRecords.get(exportId);
    if (!exportRecord) {
      return reply.code(404).send({ message: 'export not found' });
    }

    const body = request.body as InternalExportStatusBody | undefined;
    if (!body || (body.status !== 'ready' && body.status !== 'failed')) {
      return reply.code(400).send({ message: 'status is required' });
    }
    if (body.status === 'ready' && !body.outputPath) {
      return reply.code(400).send({ message: 'outputPath is required when status is ready' });
    }

    exportRecord.status = body.status;
    exportRecord.updatedAt = nowIso();
    if (body.status === 'ready') {
      exportRecord.path = body.outputPath;
      exportRecord.url = `/api/v1/exports/${exportId}/download`;
      exportRecord.error = undefined;
      exportRecord.expiresAt = computeExportExpiresAt();
    } else {
      exportRecord.path = undefined;
      exportRecord.url = undefined;
      exportRecord.error = body.error ?? 'export failed';
      exportRecord.expiresAt = undefined;
    }

    return {
      ok: true,
      exportId,
      status: exportRecord.status,
      path: exportRecord.path ?? null,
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



