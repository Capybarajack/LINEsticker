<script setup lang="ts">
import type { StickerCount } from '../composables/useStickerWorkflow';

const props = defineProps<{
  hasUpload: boolean;
  selectedCount: StickerCount;
  countOptions: readonly StickerCount[];
  rows: number[];
  stickerText: string;
}>();

const emit = defineEmits<{
  (event: 'back'): void;
  (event: 'set-count', value: StickerCount): void;
  (event: 'generate-rows'): void;
  (event: 'set-text', value: string): void;
  (event: 'next'): void;
}>();
</script>

<template>
  <section class="step">
    <h2>Step 2: Configure Count &amp; Item Rows</h2>

    <div class="count-grid">
      <button
        v-for="count in props.countOptions"
        :key="count"
        class="count-btn"
        :class="{ active: count === props.selectedCount }"
        type="button"
        :disabled="!props.hasUpload"
        @click="emit('set-count', count)"
      >
        {{ count }}
      </button>
    </div>

    <button class="generate-btn" type="button" :disabled="!props.hasUpload" @click="emit('generate-rows')">
      Generate seq rows
    </button>

    <label class="text-input-wrap">
      <span>Sticker text (optional)</span>
      <input
        class="text-input"
        type="text"
        maxlength="40"
        :value="props.stickerText"
        :disabled="!props.hasUpload"
        placeholder="例如：謝謝、加油、收到"
        @input="emit('set-text', ($event.target as HTMLInputElement).value)"
      />
    </label>

    <p class="hint">Rows are mapped to <code>seq</code> + uploaded <code>assetId</code>.</p>

    <div v-if="props.rows.length > 0" class="rows">
      <span v-for="seq in props.rows" :key="seq">{{ seq }}</span>
    </div>
    <p v-else class="hint">No rows yet.</p>

    <div class="actions">
      <button class="ghost-btn" type="button" @click="emit('back')">Back</button>
      <button class="next-btn" type="button" :disabled="props.rows.length === 0" @click="emit('next')">
        Continue to generation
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

.count-grid {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 0.48rem;
}

.count-btn {
  border: 1px solid #c4ccd8;
  border-radius: 0.7rem;
  background: #ffffff;
  min-height: 2.1rem;
  font-weight: 700;
}

.count-btn.active {
  border-color: #0f766e;
  color: #0f766e;
}

.count-btn:disabled {
  opacity: 0.52;
}

.generate-btn {
  border: none;
  border-radius: 0.8rem;
  padding: 0.65rem 0.8rem;
  background: #115e59;
  color: #ffffff;
  font-weight: 700;
}

.generate-btn:disabled {
  opacity: 0.5;
}

.text-input-wrap {
  display: grid;
  gap: 0.35rem;
}

.text-input-wrap span {
  font-size: 0.78rem;
  color: #334155;
  font-weight: 600;
}

.text-input {
  border: 1px solid #c4ccd8;
  border-radius: 0.7rem;
  padding: 0.52rem 0.65rem;
  font-size: 0.9rem;
}

.text-input:disabled {
  opacity: 0.55;
}

.hint {
  margin: 0;
  color: #4b5563;
  font-size: 0.8rem;
}

.rows {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
}

.rows span {
  border-radius: 999px;
  background: #ccfbf1;
  color: #0f766e;
  font-size: 0.75rem;
  font-weight: 700;
  padding: 0.2rem 0.52rem;
}

.actions {
  display: flex;
  justify-content: space-between;
  gap: 0.6rem;
}

.ghost-btn {
  border: 1px solid #a8b0bd;
  border-radius: 0.8rem;
  background: #ffffff;
  color: #1f2937;
  padding: 0.62rem 0.9rem;
  font-weight: 700;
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
