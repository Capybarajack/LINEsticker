<script setup lang="ts">
import StatusBadge from './StatusBadge.vue';
import type { StickerItem } from '../lib/apiClient';

const props = withDefaults(
  defineProps<{
    items: StickerItem[];
    showRetry?: boolean;
    retryingSeq?: number | null;
  }>(),
  {
    showRetry: false,
    retryingSeq: null,
  },
);

const emit = defineEmits<{
  (event: 'retry', seq: number): void;
}>();

const toTone = (status: StickerItem['status']) => {
  if (status === 'done') {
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

const canRetry = (item: StickerItem) => item.status === 'done' || item.status === 'failed';
</script>

<template>
  <ul class="item-list">
    <li v-for="item in props.items" :key="item.seq" class="item-row">
      <div class="item-main">
        <strong>#{{ item.seq }}</strong>
        <StatusBadge :label="item.status" :tone="toTone(item.status)" />
      </div>

      <p v-if="item.text" class="item-text">文字：{{ item.text }}</p>
      <p v-if="item.error" class="item-error">
        {{ item.error }}
      </p>

      <div class="item-actions">
        <a
          v-if="item.outputPath"
          class="item-link"
          :href="item.outputPath"
          target="_blank"
          rel="noreferrer"
        >
          Open output
        </a>
        <button
          v-if="props.showRetry && canRetry(item)"
          class="ghost-btn"
          type="button"
          :disabled="props.retryingSeq === item.seq"
          @click="emit('retry', item.seq)"
        >
          {{ props.retryingSeq === item.seq ? 'Retrying...' : 'Retry item' }}
        </button>
      </div>
    </li>
  </ul>
</template>

<style scoped>
.item-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 0.58rem;
}

.item-row {
  border-radius: 0.78rem;
  border: 1px solid #dbe0e8;
  background: #ffffff;
  padding: 0.65rem 0.76rem;
  display: grid;
  gap: 0.36rem;
}

.item-main {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.item-main strong {
  font-size: 0.9rem;
}

.item-text {
  margin: 0;
  color: #0f766e;
  font-size: 0.78rem;
}

.item-error {
  margin: 0;
  color: #b91c1c;
  font-size: 0.77rem;
}

.item-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 0.5rem;
}

.item-link {
  color: #0f766e;
  font-size: 0.79rem;
  text-decoration: underline;
}

.ghost-btn {
  border: 1px solid #a8b0bd;
  border-radius: 0.68rem;
  background: #ffffff;
  color: #1f2937;
  padding: 0.3rem 0.58rem;
  font-size: 0.78rem;
}

.ghost-btn:disabled {
  opacity: 0.55;
}
</style>
