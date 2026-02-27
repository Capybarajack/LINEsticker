export type ItemStatus = 'pending' | 'processing' | 'done' | 'failed';
export type PackStatus = 'draft' | 'queued' | 'processing' | 'completed' | 'failed';
export type JobStatus = 'queued' | 'processing' | 'completed' | 'failed';
export type ExportStatus = 'building' | 'ready' | 'failed';
export type JobEventType =
  | 'snapshot'
  | 'queued'
  | 'item-processing'
  | 'item-done'
  | 'item-failed'
  | 'completed'
  | 'failed';

export interface PackProgress {
  total: number;
  pending: number;
  processing: number;
  done: number;
  failed: number;
  percent: number;
}

export interface StickerItem {
  seq: number;
  assetId: string;
  text: string | null;
  status: ItemStatus;
  outputPath: string | null;
  error: string | null;
  updatedAt: string;
}

export interface PackSummary {
  packId: string;
  name: string | null;
  status: PackStatus;
  jobId: string | null;
  progress: PackProgress;
  createdAt: string;
  updatedAt: string;
}

export interface CreatePackResponse extends PackSummary {
  items: StickerItem[];
}

export interface GetPackResponse extends PackSummary {
  jobStatus: JobStatus | null;
  items: StickerItem[];
}

export interface GetPackStickersResponse {
  packId: string;
  status: PackStatus;
  progress: PackProgress;
  items: StickerItem[];
}

export interface JobEvent {
  jobId: string;
  packId: string;
  type: JobEventType;
  seq?: number;
  message?: string;
  progress?: PackProgress;
  timestamp: string;
}

export interface UploadReferenceResponse {
  assetId: string;
  path: string;
  url: string;
}

export interface GeneratePackResponse {
  packId: string;
  jobId: string;
  status: 'queued';
}

export interface RetryItemResponse {
  jobId: string | null;
  pack: PackSummary;
  item: StickerItem;
}

export interface CreateExportResponse {
  exportId: string;
  packId: string;
  jobId: string;
  status: ExportStatus;
}

export interface GetExportResponse {
  exportId: string;
  packId: string;
  jobId: string;
  status: ExportStatus;
  expiresAt: string | null;
  path: string | null;
  url: string | null;
  downloadUrl: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export class ApiError extends Error {
  status: number;
  details: unknown;

  constructor(message: string, status: number, details: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.details = details;
  }
}

export const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:8787').replace(/\/+$/, '');

const toApiUrl = (path: string): string => `${API_BASE_URL}${path}`;

const defaultHeaders = {
  'content-type': 'application/json',
};

const toApiError = async (response: Response): Promise<ApiError> => {
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    const body = await response.json();
    const message = typeof body?.message === 'string' ? body.message : `HTTP ${response.status}`;
    return new ApiError(message, response.status, body);
  }
  const text = await response.text();
  return new ApiError(text || `HTTP ${response.status}`, response.status, null);
};

const requestJson = async <T>(path: string, init?: RequestInit): Promise<T> => {
  const controller = new AbortController();
  const timeoutMs = 15000;
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(toApiUrl(path), {
      ...init,
      signal: controller.signal,
    });

    if (!response.ok) {
      throw await toApiError(response);
    }
    if (response.status === 204) {
      return undefined as T;
    }
    return (await response.json()) as T;
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new ApiError('Request timeout (15s). Please check API connectivity and retry.', 408, null);
    }
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
};

export const uploadReference = async (file: File): Promise<UploadReferenceResponse> => {
  const formData = new FormData();
  formData.append('file', file);
  return requestJson<UploadReferenceResponse>('/api/v1/uploads/reference', {
    method: 'POST',
    body: formData,
  });
};

export const createPack = async (payload: {
  name?: string;
  style?: string;
  items: Array<{ seq: number; assetId: string; text?: string }>;
}): Promise<CreatePackResponse> => {
  return requestJson<CreatePackResponse>('/api/v1/packs', {
    method: 'POST',
    headers: defaultHeaders,
    body: JSON.stringify(payload),
  });
};

export const generatePack = async (packId: string): Promise<GeneratePackResponse> => {
  return requestJson<GeneratePackResponse>(`/api/v1/packs/${packId}/generate`, {
    method: 'POST',
  });
};

export const getPack = async (packId: string): Promise<GetPackResponse> => {
  return requestJson<GetPackResponse>(`/api/v1/packs/${packId}`);
};

export const getPackStickers = async (packId: string): Promise<GetPackStickersResponse> => {
  return requestJson<GetPackStickersResponse>(`/api/v1/packs/${packId}/stickers`);
};

export const retryPackItem = async (packId: string, seq: number): Promise<RetryItemResponse> => {
  return requestJson<RetryItemResponse>(`/api/v1/packs/${packId}/items/${seq}/retry`, {
    method: 'POST',
  });
};

export const createPackExport = async (packId: string): Promise<CreateExportResponse> => {
  return requestJson<CreateExportResponse>(`/api/v1/packs/${packId}/export`, {
    method: 'POST',
  });
};

export const getExport = async (exportId: string): Promise<GetExportResponse> => {
  return requestJson<GetExportResponse>(`/api/v1/exports/${exportId}`);
};

export const getJobEventsUrl = (jobId: string): string => toApiUrl(`/api/v1/jobs/${jobId}/events`);



