<script setup lang="ts">
import StatusBadge from './StatusBadge.vue';
import StickerItemList from './StickerItemList.vue';
import type { GetExportResponse, StickerItem } from '../lib/apiClient';

const props = defineProps<{
  packId: string | null;
  items: StickerItem[];
  canExport: boolean;
  doneCount: number;
  isExportRequesting: boolean;
  isExportPolling: boolean;
  exportState: GetExportResponse | null;
  retryingSeq: number | null;
}>();

const emit = defineEmits<{
  (event: 'back'): void;
  (event: 'retry', seq: number): void;
  (event: 'create-export'): void;
  (event: 'refresh-export'): void;
}>();

const exportTone = (status: GetExportResponse['status'] | null) => {
  if (!status) {
    return 'neutral';
  }
  if (status === 'ready') {
    return 'done';
  }
  if (status === 'failed') {
    return 'failed';
  }
  return 'processing';
};
</script>

<template>
  <section class="step">
    <h2>Step 4: Retry, Export, Download</h2>

    <p class="hint">
      Pack ID:
      <code>{{ props.packId ?? '-' }}</code>
    </p>

    <StickerItemList
      :items="props.items"
      :show-retry="true"
      :retrying-seq="props.retryingSeq"
      @retry="(seq) => emit('retry', seq)"
    />

    <div class="export-box">
      <div class="export-header">
        <h3>Create ZIP Export</h3>
        <StatusBadge :label="props.exportState?.status ?? 'not started'" :tone="exportTone(props.exportState?.status ?? null)" />
      </div>

      <p class="hint">Export enabled when at least one item is done. Done items: {{ props.doneCount }}</p>

      <div class="actions">
        <button class="create-btn" type="button" :disabled="!props.canExport" @click="emit('create-export')">
          {{ props.isExportRequesting ? 'Requesting export...' : 'Create export zip' }}
        </button>
        <button
          class="ghost-btn"
          type="button"
          :disabled="!props.exportState || props.isExportPolling"
          @click="emit('refresh-export')"
        >
          {{ props.isExportPolling ? 'Polling every 2s...' : 'Refresh export status' }}
        </button>
      </div>

      <p v-if="props.exportState?.error" class="error">{{ props.exportState.error }}</p>
      <a
        v-if="props.exportState?.downloadUrl"
        class="download"
        :href="props.exportState.downloadUrl"
        target="_blank"
        rel="noreferrer"
      >
        Download ZIP
      </a>
    </div>

    <button class="ghost-btn" type="button" @click="emit('back')">Back</button>
  </section>
</template>

<style scoped>
.step {
  display: grid;
  gap: 0.84rem;
}

h2,
h3 {
  margin: 0;
}

h2 {
  font-size: 1.04rem;
}

h3 {
  font-size: 0.96rem;
}

.hint {
  margin: 0;
  color: #4b5563;
  font-size: 0.8rem;
}

.export-box {
  border: 1px solid #d5d9e0;
  border-radius: 0.9rem;
  background: #ffffff;
  padding: 0.8rem;
  display: grid;
  gap: 0.7rem;
}

.export-header {
  display: flex;
  justify-content: space-between;
  gap: 0.5rem;
  align-items: center;
}

.actions {
  display: grid;
  gap: 0.5rem;
}

.create-btn {
  border: none;
  border-radius: 0.8rem;
  padding: 0.62rem 0.9rem;
  background: #0f766e;
  color: #ffffff;
  font-weight: 700;
}

.create-btn:disabled {
  opacity: 0.5;
}

.ghost-btn {
  border: 1px solid #a8b0bd;
  border-radius: 0.8rem;
  background: #ffffff;
  color: #1f2937;
  padding: 0.62rem 0.9rem;
  font-weight: 700;
}

.ghost-btn:disabled {
  opacity: 0.55;
}

.error {
  margin: 0;
  color: #b91c1c;
  font-size: 0.79rem;
}

.download {
  color: #0f766e;
  font-weight: 700;
  text-decoration: underline;
}
</style>
