import { Worker } from 'bullmq';
import type { Job } from 'bullmq';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

type CallbackStatus = 'processing' | 'done' | 'failed';
type ExportCallbackStatus = 'ready' | 'failed';
type QueueJobName = 'generate-pack' | 'export-zip';

interface GeneratePackItem {
  seq: number;
  assetId: string;
  sourcePath: string;
}

interface GeneratePackJobData {
  packId: string;
  items: GeneratePackItem[];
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

const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
const rembgServiceUrl = process.env.REMBG_SERVICE_URL ?? 'http://localhost:8008';
const apiBaseUrl = process.env.API_BASE_URL ?? 'http://localhost:8787';
const internalToken = process.env.INTERNAL_TOKEN;
const queueName = process.env.JOB_QUEUE_NAME ?? 'sticker-pack-jobs';
const concurrency = Number(process.env.WORKER_CONCURRENCY ?? 1);

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const dataRoot = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.resolve(moduleDir, '../../../data');
const outputsRoot = path.join(dataRoot, 'outputs');
const exportsRoot = path.join(dataRoot, 'exports');

const workerConnection = { url: redisUrl, maxRetriesPerRequest: null };

const toMessage = (error: unknown): string => {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
};

const readInternalToken = (): string => {
  if (!internalToken) {
    throw new Error('INTERNAL_TOKEN is required');
  }
  return internalToken;
};

const toFsPathFromPublicDataPath = (publicPath: string): string => {
  if (!publicPath.startsWith('/data/')) {
    throw new Error(`invalid public data path: ${publicPath}`);
  }
  const relativePath = publicPath.slice('/data/'.length);
  if (!relativePath || relativePath.includes('..')) {
    throw new Error(`invalid public data path: ${publicPath}`);
  }
  const resolvedPath = path.resolve(dataRoot, relativePath);
  const resolvedRoot = path.resolve(dataRoot);
  if (resolvedPath !== resolvedRoot && !resolvedPath.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`invalid public data path: ${publicPath}`);
  }
  return resolvedPath;
};

const postItemStatus = async (params: {
  packId: string;
  seq: number;
  jobId: string;
  status: CallbackStatus;
  outputPath?: string;
  error?: string;
}): Promise<void> => {
  const response = await fetch(
    `${apiBaseUrl}/api/v1/internal/packs/${params.packId}/items/${params.seq}/status`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-token': readInternalToken(),
      },
      body: JSON.stringify({
        jobId: params.jobId,
        status: params.status,
        outputPath: params.outputPath,
        error: params.error,
      }),
    },
  );

  if (!response.ok) {
    throw new Error(`status callback failed (${response.status})`);
  }
};

const postExportStatus = async (params: {
  exportId: string;
  status: ExportCallbackStatus;
  outputPath?: string;
  error?: string;
}): Promise<void> => {
  const response = await fetch(`${apiBaseUrl}/api/v1/internal/exports/${params.exportId}/status`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-internal-token': readInternalToken(),
    },
    body: JSON.stringify({
      status: params.status,
      outputPath: params.outputPath,
      error: params.error,
    }),
  });

  if (!response.ok) {
    throw new Error(`export status callback failed (${response.status})`);
  }
};

const removeBackground = async (sourcePath: string): Promise<Buffer> => {
  const sourceBuffer = await readFile(sourcePath);
  const form = new FormData();
  form.append('file', new Blob([sourceBuffer]), path.basename(sourcePath));

  const response = await fetch(`${rembgServiceUrl}/remove-bg`, {
    method: 'POST',
    body: form,
  });

  if (!response.ok) {
    throw new Error(`rembg failed (${response.status})`);
  }

  return Buffer.from(await response.arrayBuffer());
};

const renderSticker = async (inputPng: Buffer): Promise<Buffer> => {
  return sharp(inputPng)
    .resize(370, 320, {
      fit: 'contain',
      background: {
        r: 0,
        g: 0,
        b: 0,
        alpha: 0,
      },
    })
    .png()
    .toBuffer();
};

interface ArchiverLike {
  file(source: string, data: { name: string }): ArchiverLike;
  append(source: string | Buffer, data: { name: string }): ArchiverLike;
  pipe(destination: NodeJS.WritableStream): NodeJS.WritableStream;
  finalize(): Promise<void> | void;
  on(event: 'error', listener: (error: Error) => void): ArchiverLike;
}

type ArchiverFactory = (
  format: 'zip',
  options?: {
    zlib?: {
      level?: number;
    };
  },
) => ArchiverLike;

const loadArchiver = async (): Promise<ArchiverFactory> => {
  const moduleName = 'archiver';
  const loaded = (await import(moduleName)) as { default?: unknown };
  const archiverFn = loaded.default;
  if (typeof archiverFn !== 'function') {
    throw new Error('archiver module is unavailable or invalid');
  }
  return archiverFn as ArchiverFactory;
};

const buildZipArchive = async (params: {
  outputFsPath: string;
  stickers: Array<{ seq: number; filePath: string }>;
  manifest: {
    packId: string;
    exportId: string;
    createdAt: string;
    totals: {
      done: number;
      failed: number;
      total: number;
    };
  };
}): Promise<void> => {
  const archiver = await loadArchiver();
  await new Promise<void>((resolve, reject) => {
    const output = createWriteStream(params.outputFsPath);
    const archive = archiver('zip', { zlib: { level: 9 } });
    let settled = false;

    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      reject(error);
    };

    output.on('close', () => {
      if (settled) {
        return;
      }
      settled = true;
      resolve();
    });
    output.on('error', fail);
    archive.on('error', fail);

    archive.pipe(output);
    for (const sticker of params.stickers) {
      archive.file(sticker.filePath, { name: `stickers/${sticker.seq}.png` });
    }
    archive.append(JSON.stringify(params.manifest, null, 2), { name: 'manifest.json' });
    void Promise.resolve(archive.finalize()).catch((error) => {
      fail(error instanceof Error ? error : new Error(toMessage(error)));
    });
  });
};

const processGeneratePack = async (job: Job<GeneratePackJobData>): Promise<void> => {
  const packId = job.data.packId;
  if (!packId || !Array.isArray(job.data.items)) {
    throw new Error('invalid generate-pack payload');
  }

  const jobId = String(job.id);
  const outputPackDir = path.join(outputsRoot, packId);
  await mkdir(outputPackDir, { recursive: true });

  const items = [...job.data.items].sort((left, right) => left.seq - right.seq);
  for (const item of items) {
    if (!Number.isInteger(item.seq) || item.seq < 1 || !item.sourcePath) {
      console.error(`[worker] skip invalid item in pack=${packId}`);
      continue;
    }

    try {
      await postItemStatus({
        packId,
        seq: item.seq,
        jobId,
        status: 'processing',
      });

      const removed = await removeBackground(item.sourcePath);
      const rendered = await renderSticker(removed);
      const outputFsPath = path.join(outputPackDir, `${item.seq}.png`);
      await writeFile(outputFsPath, rendered);

      await postItemStatus({
        packId,
        seq: item.seq,
        jobId,
        status: 'done',
        outputPath: `/data/outputs/${packId}/${item.seq}.png`,
      });
    } catch (error) {
      const message = toMessage(error);
      console.error(`[worker] pack=${packId} seq=${item.seq} failed: ${message}`);
      try {
        await postItemStatus({
          packId,
          seq: item.seq,
          jobId,
          status: 'failed',
          error: message,
        });
      } catch (callbackError) {
        console.error(`[worker] callback failed pack=${packId} seq=${item.seq}: ${toMessage(callbackError)}`);
      }
    }
  }
};

const processExportZip = async (job: Job<ExportZipJobData>): Promise<void> => {
  const { packId, exportId, createdAt, totals, items } = job.data;
  if (!packId || !exportId || !createdAt || !totals || !Array.isArray(items)) {
    throw new Error('invalid export-zip payload');
  }

  const exportDir = path.join(exportsRoot, packId);
  await mkdir(exportDir, { recursive: true });

  const outputFsPath = path.join(exportDir, `${exportId}.zip`);
  try {
    const stickers = [...items]
      .filter((item) => Number.isInteger(item.seq) && item.seq > 0 && typeof item.outputPath === 'string')
      .sort((left, right) => left.seq - right.seq)
      .map((item) => ({
        seq: item.seq,
        filePath: toFsPathFromPublicDataPath(item.outputPath),
      }));

    if (stickers.length === 0) {
      throw new Error('export requires at least one sticker');
    }

    await buildZipArchive({
      outputFsPath,
      stickers,
      manifest: {
        packId,
        exportId,
        createdAt,
        totals,
      },
    });

    await postExportStatus({
      exportId,
      status: 'ready',
      outputPath: `/data/exports/${packId}/${exportId}.zip`,
    });
  } catch (error) {
    const message = toMessage(error);
    console.error(`[worker] export failed pack=${packId} export=${exportId}: ${message}`);
    try {
      await postExportStatus({
        exportId,
        status: 'failed',
        error: message,
      });
    } catch (callbackError) {
      console.error(`[worker] export callback failed export=${exportId}: ${toMessage(callbackError)}`);
    }
  }
};

async function bootstrap(): Promise<void> {
  readInternalToken();

  await mkdir(outputsRoot, { recursive: true });
  await mkdir(exportsRoot, { recursive: true });

  const worker = new Worker<QueueJobData, void, QueueJobName>(
    queueName,
    async (job) => {
      if (job.name === 'generate-pack') {
        await processGeneratePack(job as Job<GeneratePackJobData>);
        return;
      }
      if (job.name === 'export-zip') {
        await processExportZip(job as Job<ExportZipJobData>);
        return;
      }
      console.warn(`[worker] ignored unsupported job name: ${job.name}`);
    },
    {
      connection: workerConnection,
      concurrency,
    },
  );

  worker.on('completed', (job) => {
    console.log(`[worker] completed job=${job.id}`);
  });

  worker.on('failed', (job, error) => {
    const jobId = job?.id ?? 'unknown';
    console.error(`[worker] failed job=${jobId}: ${toMessage(error)}`);
  });

  worker.on('error', (error) => {
    console.error(`[worker] runtime error: ${toMessage(error)}`);
  });

  console.log(`[worker] listening queue=${queueName} redis=${redisUrl}`);

  const shutdown = async (): Promise<void> => {
    console.log('[worker] shutting down');
    await worker.close();
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown();
  });
  process.on('SIGTERM', () => {
    void shutdown();
  });
}

bootstrap().catch((error) => {
  console.error(`[worker] boot failed: ${toMessage(error)}`);
  process.exit(1);
});
