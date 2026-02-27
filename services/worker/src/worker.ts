import { Worker } from 'bullmq';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

type CallbackStatus = 'processing' | 'done' | 'failed';
type ExportCallbackStatus = 'ready' | 'failed';
type QueueJobName = 'generate-pack' | 'export-zip';
type QueueMode = 'redis' | 'local';

interface GeneratePackItem {
  seq: number;
  assetId: string;
  text?: string;
  style?: string;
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

interface QueueJobLike<TData> {
  id: string | number;
  data: TData;
}

interface LocalQueueJobFile {
  id: string;
  name: QueueJobName;
  data: QueueJobData;
  createdAt: string;
}

const readEnvInt = (name: string, fallback: number, minValue: number): number => {
  const rawValue = process.env[name];
  if (rawValue === undefined) {
    return fallback;
  }
  const parsed = Number.parseInt(rawValue, 10);
  if (Number.isNaN(parsed) || parsed < minValue) {
    return fallback;
  }
  return parsed;
};

const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
const rembgServiceUrl = process.env.REMBG_SERVICE_URL ?? 'http://localhost:8008';
const apiBaseUrl = process.env.API_BASE_URL ?? 'http://localhost:8787';
const internalToken = process.env.INTERNAL_TOKEN;
const queueName = process.env.JOB_QUEUE_NAME ?? 'sticker-pack-jobs';
const queueMode: QueueMode = process.env.QUEUE_MODE?.toLowerCase() === 'local' ? 'local' : 'redis';
const concurrency = readEnvInt('WORKER_CONCURRENCY', 1, 1);
const localQueuePollMs = readEnvInt('LOCAL_QUEUE_POLL_MS', 1000, 1);
const geminiApiKey = process.env.GEMINI_API_KEY;
const nanoBananaModel = process.env.NANO_BANANA_MODEL ?? 'gemini-3-pro-image-preview';
const nanoBananaResolution = process.env.NANO_BANANA_RESOLUTION ?? '1K';
const nanoBananaTimeoutMs = readEnvInt('NANO_BANANA_TIMEOUT_MS', 60000, 1000);

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const dataRoot = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.resolve(moduleDir, '../../../data');
const outputsRoot = path.join(dataRoot, 'outputs');
const exportsRoot = path.join(dataRoot, 'exports');
const localQueueRoot = path.join(dataRoot, 'local-queue', queueName);
const localQueuePendingDir = path.join(localQueueRoot, 'pending');
const localQueueProcessingDir = path.join(localQueueRoot, 'processing');
const localQueueFailedDir = path.join(localQueueRoot, 'failed');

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


const stylizeWithNanoBanana = async (inputPng: Buffer, style: string, text?: string): Promise<Buffer> => {
  if (!geminiApiKey) {
    throw new Error('GEMINI_API_KEY is required for nano-banana stylization');
  }

  const promptText = [
    `Transform this transparent sticker image into style: ${style}.`,
    'Keep the main subject composition clear and sticker-friendly.',
    'Preserve transparency where possible and output PNG-like result.',
    text?.trim() ? `Also incorporate this sticker text concept: ${text.trim()}` : '',
  ]
    .filter(Boolean)
    .join(' ');

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(nanoBananaModel)}:generateContent?key=${encodeURIComponent(geminiApiKey)}`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [
              { text: promptText },
              {
                inlineData: {
                  mimeType: 'image/png',
                  data: inputPng.toString('base64'),
                },
              },
            ],
          },
        ],
        generationConfig: {
          responseModalities: ['TEXT', 'IMAGE'],
          imageConfig: {
            imageSize: nanoBananaResolution,
          },
        },
      }),
      signal: AbortSignal.timeout(nanoBananaTimeoutMs),
    },
  );

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`nano-banana request failed (${response.status}): ${body.slice(0, 300)}`);
  }

  const payload = (await response.json()) as {
    candidates?: Array<{
      content?: {
        parts?: Array<{
          inlineData?: { data?: string; mimeType?: string };
        }>;
      };
    }>;
  };

  const encoded = payload.candidates
    ?.flatMap((candidate) => candidate.content?.parts ?? [])
    .map((part) => part.inlineData?.data)
    .find((data) => typeof data === 'string' && data.length > 0);

  if (!encoded) {
    throw new Error('nano-banana response missing image payload');
  }

  return Buffer.from(encoded, 'base64');
};
const renderSticker = async (inputPng: Buffer, text?: string): Promise<Buffer> => {
  const base = sharp(inputPng)
    .resize(370, 320, {
      fit: 'contain',
      background: {
        r: 0,
        g: 0,
        b: 0,
        alpha: 0,
      },
    });

  const caption = text?.trim();
  if (!caption) {
    return base.png().toBuffer();
  }

  const escaped = caption
    .slice(0, 40)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  const overlaySvg = `
<svg width="370" height="320" xmlns="http://www.w3.org/2000/svg">
  <rect x="12" y="266" width="346" height="42" rx="14" fill="rgba(0,0,0,0.5)" />
  <text x="185" y="293" text-anchor="middle" dominant-baseline="middle"
    font-size="22" font-family="'Noto Sans TC','PingFang TC','Microsoft JhengHei',sans-serif"
    font-weight="700" fill="#ffffff">${escaped}</text>
</svg>`;

  return base
    .composite([{ input: Buffer.from(overlaySvg), top: 0, left: 0 }])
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

const processGeneratePack = async (job: QueueJobLike<GeneratePackJobData>): Promise<void> => {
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
      const stylized = item.style ? await stylizeWithNanoBanana(removed, item.style, item.text) : removed;
      const rendered = await renderSticker(stylized, item.text);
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

const processExportZip = async (job: QueueJobLike<ExportZipJobData>): Promise<void> => {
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

const isQueueJobName = (value: unknown): value is QueueJobName => {
  return value === 'generate-pack' || value === 'export-zip';
};

const parseLocalQueueJobFile = (jsonPayload: string): LocalQueueJobFile => {
  const parsed = JSON.parse(jsonPayload) as Partial<LocalQueueJobFile>;
  if (typeof parsed.id !== 'string' || parsed.id.length === 0) {
    throw new Error('invalid local queue job id');
  }
  if (!isQueueJobName(parsed.name)) {
    throw new Error('invalid local queue job name');
  }
  if (parsed.data === undefined || parsed.data === null || typeof parsed.data !== 'object') {
    throw new Error('invalid local queue job data');
  }

  return {
    id: parsed.id,
    name: parsed.name,
    data: parsed.data as QueueJobData,
    createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : new Date().toISOString(),
  };
};

const dispatchQueueJob = async (name: QueueJobName, job: QueueJobLike<QueueJobData>): Promise<void> => {
  if (name === 'generate-pack') {
    await processGeneratePack(job as QueueJobLike<GeneratePackJobData>);
    return;
  }
  await processExportZip(job as QueueJobLike<ExportZipJobData>);
};

const runLocalQueuePass = async (): Promise<void> => {
  const pendingEntries = await readdir(localQueuePendingDir, { withFileTypes: true });
  const pendingFiles = pendingEntries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name)
    .sort();

  for (const fileName of pendingFiles) {
    const pendingPath = path.join(localQueuePendingDir, fileName);
    const processingPath = path.join(localQueueProcessingDir, fileName);
    try {
      await rename(pendingPath, processingPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'EEXIST') {
        continue;
      }
      throw error;
    }

    try {
      const payload = await readFile(processingPath, 'utf8');
      const localJob = parseLocalQueueJobFile(payload);
      await dispatchQueueJob(localJob.name, {
        id: localJob.id,
        data: localJob.data,
      });
      await unlink(processingPath);
      console.log(`[worker] completed local job=${localJob.id}`);
    } catch (error) {
      const message = toMessage(error);
      const failedPath = path.join(localQueueFailedDir, `${path.parse(fileName).name}-${Date.now()}.json`);
      console.error(`[worker] failed local job file=${fileName}: ${message}`);
      try {
        await rename(processingPath, failedPath);
      } catch (moveError) {
        const moveCode = (moveError as NodeJS.ErrnoException).code;
        if (moveCode !== 'ENOENT') {
          console.error(`[worker] failed moving local job file=${fileName} to failed: ${toMessage(moveError)}`);
        }
      }
    }
  }
};

const startLocalQueueWorker = (): { shutdown: () => Promise<void> } => {
  let stopping = false;
  let polling = false;
  let idleResolver: (() => void) | undefined;

  const poll = async (): Promise<void> => {
    if (stopping || polling) {
      return;
    }

    polling = true;
    try {
      await runLocalQueuePass();
    } catch (error) {
      console.error(`[worker] local queue poll failed: ${toMessage(error)}`);
    } finally {
      polling = false;
      if (stopping && idleResolver) {
        idleResolver();
        idleResolver = undefined;
      }
    }
  };

  void poll();
  const timer = setInterval(() => {
    void poll();
  }, localQueuePollMs);

  return {
    shutdown: async () => {
      stopping = true;
      clearInterval(timer);
      if (polling) {
        await new Promise<void>((resolve) => {
          idleResolver = resolve;
        });
      }
    },
  };
};

async function bootstrap(): Promise<void> {
  readInternalToken();

  await mkdir(outputsRoot, { recursive: true });
  await mkdir(exportsRoot, { recursive: true });
  let shutdownRuntime: () => Promise<void>;

  if (queueMode === 'local') {
    await mkdir(localQueuePendingDir, { recursive: true });
    await mkdir(localQueueProcessingDir, { recursive: true });
    await mkdir(localQueueFailedDir, { recursive: true });

    const localWorker = startLocalQueueWorker();
    console.log(`[worker] listening local queue=${queueName} pollMs=${localQueuePollMs}`);
    shutdownRuntime = async () => {
      await localWorker.shutdown();
    };
  } else {
    const workerConnection = { url: redisUrl, maxRetriesPerRequest: null };
    const worker = new Worker<QueueJobData, void, QueueJobName>(
      queueName,
      async (job) => {
        if (job.id === undefined) {
          throw new Error('queue job id is missing');
        }
        await dispatchQueueJob(job.name, {
          id: job.id,
          data: job.data,
        });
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
    shutdownRuntime = async () => {
      await worker.close();
    };
  }

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log('[worker] shutting down');
    await shutdownRuntime();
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




