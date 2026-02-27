import { computed, reactive, ref } from 'vue';
import {
  API_BASE_URL,
  ApiError,
  type ExportStatus,
  type GetExportResponse,
  type GetPackResponse,
  type GetPackStickersResponse,
  type JobEvent,
  type JobEventType,
  type PackProgress,
  type PackStatus,
  type StickerItem,
  createPack,
  createPackExport,
  generatePack,
  getExport,
  getJobEventsUrl,
  getPack,
  getPackStickers,
  retryPackItem,
  uploadReference,
} from '../lib/apiClient';

export const COUNT_OPTIONS = [1, 8, 16, 24, 32, 40] as const;
export const STYLE_OPTIONS = [
  'Q版可愛（二頭身）',
  '日系動漫風格',
  '扁平向量插畫',
  '水彩手繪風',
  '美式卡通風格',
  '3D 渲染 / 黏土風',
] as const;
export type StickerCount = (typeof COUNT_OPTIONS)[number];
export type LiveConnectionMode = 'idle' | 'sse' | 'polling';

const activePackStatuses = new Set<PackStatus>(['queued', 'processing']);

const buildRows = (count: number): number[] => {
  return Array.from({ length: count }, (_, index) => index + 1);
};

const emptyProgress: PackProgress = {
  total: 0,
  pending: 0,
  processing: 0,
  done: 0,
  failed: 0,
  percent: 0,
};

const eventTypeToItemStatus: Partial<Record<JobEventType, StickerItem['status']>> = {
  'item-processing': 'processing',
  'item-done': 'done',
  'item-failed': 'failed',
};

const isExportFinal = (status: ExportStatus): boolean => status === 'ready' || status === 'failed';

export const useStickerWorkflow = () => {
  const currentStep = ref(1);
  const selectedCount = ref<StickerCount>(16);
  const rows = ref<number[]>([]);
  const rowTexts = ref<Record<number, string>>({});
  const selectedStyle = ref<(typeof STYLE_OPTIONS)[number]>(STYLE_OPTIONS[0]);

  const uploadState = reactive({
    fileName: null as string | null,
    assetId: null as string | null,
    path: null as string | null,
    previewUrl: null as string | null,
  });

  const pack = ref<GetPackResponse | null>(null);
  const stickers = ref<GetPackStickersResponse | null>(null);
  const jobId = ref<string | null>(null);
  const exportId = ref<string | null>(null);
  const exportState = ref<GetExportResponse | null>(null);

  const isUploading = ref(false);
  const isGenerating = ref(false);
  const isRefreshing = ref(false);
  const retryingSeq = ref<number | null>(null);
  const isExportRequesting = ref(false);
  const isExportPolling = ref(false);

  const connectionMode = ref<LiveConnectionMode>('idle');
  const lastEventType = ref<JobEventType | null>(null);

  const errorMessage = ref<string | null>(null);
  const infoMessage = ref<string | null>(null);

  let eventSource: EventSource | null = null;
  let subscribedJobId: string | null = null;
  let packPollingTimer: number | null = null;
  let exportPollingTimer: number | null = null;
  let refreshPromise: Promise<void> | null = null;

  const items = computed<StickerItem[]>(() => {
    if (stickers.value) {
      return stickers.value.items;
    }
    if (pack.value) {
      return pack.value.items;
    }
    return [];
  });

  const progress = computed<PackProgress>(() => {
    if (stickers.value) {
      return stickers.value.progress;
    }
    if (pack.value) {
      return pack.value.progress;
    }
    return rows.value.length > 0 ? { ...emptyProgress, total: rows.value.length, pending: rows.value.length } : emptyProgress;
  });

  const doneCount = computed(() => items.value.filter((item) => item.status === 'done').length);
  const failedCount = computed(() => items.value.filter((item) => item.status === 'failed').length);
  const isPackActive = computed(() => Boolean(pack.value?.status && activePackStatuses.has(pack.value.status)));
  const canStartGeneration = computed(() => Boolean(uploadState.assetId) && rows.value.length > 0 && !isGenerating.value);
  const canExport = computed(() => Boolean(pack.value?.packId) && doneCount.value > 0 && !isExportRequesting.value);
  const exportDownloadUrl = computed(() => exportState.value?.downloadUrl ?? null);
  const hasPack = computed(() => Boolean(pack.value?.packId));
  const hasUpload = computed(() => Boolean(uploadState.assetId));
  const hasRows = computed(() => rows.value.length > 0);

  const clearError = () => {
    errorMessage.value = null;
  };

  const setInfo = (message: string | null) => {
    infoMessage.value = message;
  };

  const updateStep = (step: number) => {
    if (step === 1) {
      currentStep.value = 1;
      return;
    }
    if (step === 2 && hasUpload.value) {
      currentStep.value = 2;
      return;
    }
    if (step === 3 && hasUpload.value && hasRows.value) {
      currentStep.value = 3;
      return;
    }
    if (step === 4 && hasPack.value) {
      currentStep.value = 4;
    }
  };

  const setCount = (count: StickerCount) => {
    selectedCount.value = count;
    rows.value = [];
    rowTexts.value = {};
  };

  const generateRows = () => {
    const nextRows = buildRows(selectedCount.value);
    const nextTexts: Record<number, string> = {};
    for (const seq of nextRows) {
      nextTexts[seq] = rowTexts.value[seq] ?? '';
    }
    rows.value = nextRows;
    rowTexts.value = nextTexts;
    setInfo(`${rows.value.length} item rows prepared.`);
  };

  const setRowText = (seq: number, text: string) => {
    rowTexts.value = {
      ...rowTexts.value,
      [seq]: text,
    };
  };

  const upsertItem = (nextItem: StickerItem) => {
    if (stickers.value) {
      stickers.value.items = stickers.value.items.map((item) => (item.seq === nextItem.seq ? nextItem : item));
    }
    if (pack.value) {
      pack.value.items = pack.value.items.map((item) => (item.seq === nextItem.seq ? nextItem : item));
    }
  };

  const patchItemStatus = (seq: number, status: StickerItem['status'], message?: string) => {
    const patchOne = (item: StickerItem): StickerItem => {
      if (item.seq !== seq) {
        return item;
      }
      if (status === 'failed') {
        return { ...item, status, error: message ?? item.error };
      }
      if (status === 'done') {
        return { ...item, status, error: null };
      }
      return { ...item, status };
    };
    if (stickers.value) {
      stickers.value.items = stickers.value.items.map(patchOne);
    }
    if (pack.value) {
      pack.value.items = pack.value.items.map(patchOne);
    }
  };

  const closeEventSource = () => {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    subscribedJobId = null;
  };

  const stopPackPolling = () => {
    if (packPollingTimer !== null) {
      window.clearInterval(packPollingTimer);
      packPollingTimer = null;
    }
    if (connectionMode.value === 'polling') {
      connectionMode.value = 'idle';
    }
  };

  const refreshPackState = async () => {
    if (!pack.value?.packId) {
      return;
    }
    if (refreshPromise) {
      return refreshPromise;
    }

    refreshPromise = (async () => {
      isRefreshing.value = true;
      try {
        const [packData, stickersData] = await Promise.all([getPack(pack.value!.packId), getPackStickers(pack.value!.packId)]);
        pack.value = packData;
        stickers.value = stickersData;
        if (packData.jobId) {
          jobId.value = packData.jobId;
        }
        if (!activePackStatuses.has(packData.status)) {
          stopPackPolling();
          if (!eventSource) {
            connectionMode.value = 'idle';
          }
        }
      } catch (error) {
        errorMessage.value = error instanceof Error ? error.message : String(error);
      } finally {
        isRefreshing.value = false;
        refreshPromise = null;
      }
    })();

    return refreshPromise;
  };

  const startPackPolling = () => {
    if (packPollingTimer !== null) {
      return;
    }
    connectionMode.value = 'polling';
    packPollingTimer = window.setInterval(() => {
      void refreshPackState();
    }, 3000);
  };

  const applyJobEvent = (event: JobEvent) => {
    lastEventType.value = event.type;
    if (event.progress) {
      if (stickers.value) {
        stickers.value.progress = event.progress;
      }
      if (pack.value) {
        pack.value.progress = event.progress;
      }
    }
    if (typeof event.seq === 'number') {
      const status = eventTypeToItemStatus[event.type];
      if (status) {
        patchItemStatus(event.seq, status, event.message);
      }
    }
    if (event.type === 'completed' || event.type === 'failed') {
      closeEventSource();
      stopPackPolling();
      connectionMode.value = 'idle';
      void refreshPackState();
    }
  };

  const connectJobEvents = (nextJobId: string) => {
    jobId.value = nextJobId;
    if (subscribedJobId === nextJobId && eventSource) {
      return;
    }

    closeEventSource();
    stopPackPolling();

    if (typeof window === 'undefined' || typeof EventSource === 'undefined') {
      startPackPolling();
      return;
    }

    const source = new EventSource(getJobEventsUrl(nextJobId));
    subscribedJobId = nextJobId;
    eventSource = source;

    const onEvent = (raw: MessageEvent) => {
      try {
        const payload = JSON.parse(raw.data) as JobEvent;
        applyJobEvent(payload);
      } catch {
        // Ignore malformed events and keep listening.
      }
    };

    source.onopen = () => {
      connectionMode.value = 'sse';
      stopPackPolling();
    };

    source.onerror = () => {
      if (eventSource !== source) {
        return;
      }
      closeEventSource();
      if (isPackActive.value) {
        startPackPolling();
      }
    };

    const eventTypes: JobEventType[] = [
      'snapshot',
      'queued',
      'item-processing',
      'item-done',
      'item-failed',
      'completed',
      'failed',
    ];
    for (const eventType of eventTypes) {
      source.addEventListener(eventType, onEvent as EventListener);
    }
  };

  const uploadFile = async (file: File) => {
    clearError();
    setInfo(null);
    isUploading.value = true;
    try {
      const result = await uploadReference(file);
      uploadState.fileName = file.name;
      uploadState.assetId = result.assetId;
      uploadState.path = result.path;
      uploadState.previewUrl = result.url;
      updateStep(2);
      setInfo('Reference image uploaded.');
    } catch (error) {
      errorMessage.value = error instanceof Error ? error.message : String(error);
    } finally {
      isUploading.value = false;
    }
  };

  const createPackIfNeeded = async () => {
    if (pack.value?.packId) {
      return pack.value.packId;
    }
    if (!uploadState.assetId) {
      throw new Error('Upload a reference image first.');
    }
    if (rows.value.length === 0) {
      throw new Error('Generate item rows first.');
    }

    const createdPack = await createPack({
      name: `mobile-web-${Date.now()}`,
      style: selectedStyle.value,
      items: rows.value.map((seq) => ({
        seq,
        assetId: uploadState.assetId!,
        text: rowTexts.value[seq]?.trim() || undefined,
      })),
    });

    pack.value = {
      ...createdPack,
      jobStatus: null,
    };
    stickers.value = {
      packId: createdPack.packId,
      status: createdPack.status,
      progress: createdPack.progress,
      items: createdPack.items,
    };
    return createdPack.packId;
  };

  const startGeneration = async () => {
    clearError();
    setInfo(null);
    isGenerating.value = true;
    try {
      const packId = await createPackIfNeeded();
      const generation = await generatePack(packId);
      jobId.value = generation.jobId;
      if (pack.value) {
        pack.value.jobId = generation.jobId;
        pack.value.status = 'queued';
      }
      connectJobEvents(generation.jobId);
      await refreshPackState();
      updateStep(3);
      setInfo(`Generation started. Job: ${generation.jobId}`);
    } catch (error) {
      let handledConflict = false;
      if (error instanceof ApiError && error.status === 409) {
        const conflictJobId =
          typeof error.details === 'object' && error.details !== null && 'jobId' in error.details
            ? (error.details as { jobId?: unknown }).jobId
            : null;
        if (typeof conflictJobId === 'string') {
          connectJobEvents(conflictJobId);
          setInfo(`Existing active job resumed: ${conflictJobId}`);
          handledConflict = true;
        }
      }
      if (!handledConflict) {
        errorMessage.value = error instanceof Error ? error.message : String(error);
      }
      await refreshPackState();
    } finally {
      isGenerating.value = false;
    }
  };

  const retryItem = async (seq: number) => {
    if (!pack.value?.packId) {
      return;
    }
    clearError();
    setInfo(null);
    retryingSeq.value = seq;
    try {
      const response = await retryPackItem(pack.value.packId, seq);
      if (pack.value) {
        pack.value = {
          ...pack.value,
          ...response.pack,
          items: pack.value.items,
        };
      }
      upsertItem(response.item);
      if (response.jobId) {
        connectJobEvents(response.jobId);
      }
      await refreshPackState();
      updateStep(4);
      setInfo(`Item #${seq} retried.`);
    } catch (error) {
      errorMessage.value = error instanceof Error ? error.message : String(error);
    } finally {
      retryingSeq.value = null;
    }
  };

  const stopExportPolling = () => {
    if (exportPollingTimer !== null) {
      window.clearInterval(exportPollingTimer);
      exportPollingTimer = null;
    }
    isExportPolling.value = false;
  };

  const pollExportStatus = async () => {
    if (!exportId.value) {
      return;
    }
    try {
      const response = await getExport(exportId.value);
      exportState.value = response;
      if (isExportFinal(response.status)) {
        stopExportPolling();
      }
    } catch (error) {
      errorMessage.value = error instanceof Error ? error.message : String(error);
      stopExportPolling();
    }
  };

  const startExportPolling = (nextExportId: string) => {
    exportId.value = nextExportId;
    stopExportPolling();
    isExportPolling.value = true;
    void pollExportStatus();
    exportPollingTimer = window.setInterval(() => {
      void pollExportStatus();
    }, 2000);
  };

  const createExportJob = async () => {
    if (!pack.value?.packId) {
      return;
    }
    clearError();
    setInfo(null);
    isExportRequesting.value = true;
    try {
      const response = await createPackExport(pack.value.packId);
      startExportPolling(response.exportId);
      setInfo(`Export requested: ${response.exportId}`);
      updateStep(4);
    } catch (error) {
      errorMessage.value = error instanceof Error ? error.message : String(error);
    } finally {
      isExportRequesting.value = false;
    }
  };

  const refreshExport = async () => {
    await pollExportStatus();
  };

  const dispose = () => {
    closeEventSource();
    stopPackPolling();
    stopExportPolling();
  };

  return {
    apiBaseUrl: API_BASE_URL,
    currentStep,
    selectedCount,
    rows,
    rowTexts,
    selectedStyle,
    uploadState,
    pack,
    items,
    progress,
    jobId,
    exportState,
    isUploading,
    isGenerating,
    isRefreshing,
    isPackActive,
    retryingSeq,
    isExportRequesting,
    isExportPolling,
    connectionMode,
    lastEventType,
    errorMessage,
    infoMessage,
    doneCount,
    failedCount,
    canStartGeneration,
    canExport,
    exportDownloadUrl,
    hasPack,
    hasUpload,
    hasRows,
    updateStep,
    setCount,
    generateRows,
    setRowText,
    refreshPackState,
    uploadFile,
    startGeneration,
    retryItem,
    createExportJob,
    refreshExport,
    dispose,
  };
};





