<script setup lang="ts">
import type { LiveConnectionMode } from '../composables/useStickerWorkflow';
import type { PackProgress, PackStatus, StickerItem } from '../lib/apiClient';
import StatusBadge from './StatusBadge.vue';
import StickerItemList from './StickerItemList.vue';

const props = defineProps<{
  canStartGeneration: boolean;
  isGenerating: boolean;
  isRefreshing: boolean;
  connectionMode: LiveConnectionMode;
  lastEventType: string | null;
  packStatus: PackStatus | null;
  progress: PackProgress;
  items: StickerItem[];
}>();

const emit = defineEmits<{
  (event: 'back'): void;
  (event: 'start'): void;
  (event: 'refresh'): void;
  (event: 'next'): void;
}>();

const connectionLabel = (mode: LiveConnectionMode) => {
  if (mode === 'sse') {
    return 'SSE live updates';
  }
  if (mode === 'polling') {
    return 'Polling fallback (3s)';
  }
  return 'Idle';
};

const statusTone = (status: PackStatus | null) => {
  if (!status) {
    return 'neutral';
  }
  if (status === 'completed') {
    return 'done';
  }
  if (status === 'failed') {
    return 'failed';
  }
  if (status === 'processing') {
    return 'processing';
  }
  return 'queued';
};
</script>

<template>
  <section class="step">
    <h2>Step 3: Generate &amp; Track Progress</h2>

    <div class="actions">
      <button class="start-btn" type="button" :disabled="!props.canStartGeneration" @click="emit('start')">
        {{ props.isGenerating ? 'Starting...' : 'Start generation' }}
      </button>
      <button class="ghost-btn" type="button" :disabled="props.isRefreshing" @click="emit('refresh')">
        {{ props.isRefreshing ? 'Refreshing...' : 'Refresh now' }}
      </button>
    </div>

    <div class="meta">
      <StatusBadge :label="connectionLabel(props.connectionMode)" :tone="props.connectionMode === 'sse' ? 'done' : 'neutral'" />
      <StatusBadge :label="props.packStatus ?? 'draft'" :tone="statusTone(props.packStatus)" />
      <span v-if="props.lastEventType" class="event">Last event: {{ props.lastEventType }}</span>
    </div>

    <div class="progress-block">
      <strong>{{ props.progress.percent }}%</strong>
      <div class="progress-track">
        <span :style="{ width: `${props.progress.percent}%` }"></span>
      </div>
      <small>
        {{ props.progress.done }} done / {{ props.progress.failed }} failed / {{ props.progress.pending }} pending /
        {{ props.progress.processing }} processing / {{ props.progress.total }} total
      </small>
    </div>

    <StickerItemList :items="props.items" />

    <div class="footer-actions">
      <button class="ghost-btn" type="button" @click="emit('back')">Back</button>
      <button class="next-btn" type="button" :disabled="props.items.length === 0" @click="emit('next')">
        Go to results actions
      </button>
    </div>
  </section>
</template>

<style scoped>
.step {
  display: grid;
  gap: 0.8rem;
}

h2 {
  margin: 0;
  font-size: 1.04rem;
}

.actions {
  display: flex;
  gap: 0.52rem;
}

.start-btn {
  border: none;
  border-radius: 0.8rem;
  background: #0f766e;
  color: #ffffff;
  padding: 0.62rem 0.9rem;
  font-weight: 700;
}

.start-btn:disabled {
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

.meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.4rem;
}

.event {
  color: #4b5563;
  font-size: 0.77rem;
}

.progress-block {
  border: 1px solid #d5d9e0;
  border-radius: 0.8rem;
  padding: 0.65rem 0.75rem;
  display: grid;
  gap: 0.35rem;
}

.progress-block strong {
  font-size: 1.14rem;
}

.progress-track {
  height: 0.62rem;
  border-radius: 999px;
  background: #e5e7eb;
  overflow: hidden;
}

.progress-track span {
  display: block;
  height: 100%;
  background: linear-gradient(90deg, #0f766e, #22c55e);
}

.progress-block small {
  color: #4b5563;
  font-size: 0.77rem;
}

.footer-actions {
  display: flex;
  justify-content: space-between;
  gap: 0.5rem;
}

.next-btn {
  border: none;
  border-radius: 0.8rem;
  background: #0f766e;
  color: #ffffff;
  padding: 0.62rem 0.9rem;
  font-weight: 700;
}

.next-btn:disabled {
  opacity: 0.5;
}
</style>
