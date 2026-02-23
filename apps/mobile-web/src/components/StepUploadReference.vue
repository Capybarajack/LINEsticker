<script setup lang="ts">
const props = defineProps<{
  apiBaseUrl: string;
  isUploading: boolean;
  fileName: string | null;
  assetId: string | null;
  previewUrl: string | null;
  errorMessage: string | null;
}>();

const emit = defineEmits<{
  (event: 'upload', file: File): void;
  (event: 'next'): void;
}>();

const onFileInput = (event: Event) => {
  const target = event.target as HTMLInputElement;
  const file = target.files?.[0];
  if (!file) {
    return;
  }
  emit('upload', file);
};
</script>

<template>
  <section class="step">
    <h2>Step 1: Upload Reference Image</h2>
    <p class="hint">
      API base: <code>{{ props.apiBaseUrl }}</code>
    </p>

    <label class="upload">
      <input type="file" accept="image/*" :disabled="props.isUploading" @change="onFileInput" />
      <span>{{ props.isUploading ? 'Uploading...' : 'Choose image' }}</span>
    </label>

    <p v-if="props.fileName" class="meta">Selected: {{ props.fileName }}</p>
    <p v-if="props.assetId" class="meta">
      Uploaded assetId:
      <code>{{ props.assetId }}</code>
    </p>
    <p v-if="props.errorMessage" class="error">{{ props.errorMessage }}</p>

    <img v-if="props.previewUrl" class="preview" :src="props.previewUrl" alt="Uploaded reference preview" />

    <button class="next-btn" type="button" :disabled="!props.assetId" @click="emit('next')">
      Continue to configuration
    </button>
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

.hint {
  margin: 0;
  font-size: 0.8rem;
  color: #4b5563;
}

.upload {
  border: 1px dashed #8aa2bc;
  border-radius: 0.9rem;
  min-height: 6.2rem;
  display: grid;
  place-items: center;
  padding: 0.8rem;
  background: #eff6ff;
  cursor: pointer;
}

.upload input {
  display: none;
}

.upload span {
  font-weight: 700;
}

.meta {
  margin: 0;
  font-size: 0.78rem;
  color: #374151;
}

.error {
  margin: 0;
  color: #b91c1c;
  font-size: 0.8rem;
}

.preview {
  width: 100%;
  max-height: 16rem;
  object-fit: contain;
  border-radius: 0.75rem;
  background: #ffffff;
  border: 1px solid #d5d9e0;
}

.next-btn {
  border: none;
  border-radius: 0.8rem;
  padding: 0.67rem 1rem;
  background: #0f766e;
  color: #ffffff;
  font-weight: 700;
}

.next-btn:disabled {
  opacity: 0.5;
}
</style>
