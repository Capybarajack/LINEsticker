<script setup lang="ts">
const props = defineProps<{
  label: string;
  tone?: 'neutral' | 'queued' | 'processing' | 'done' | 'failed';
}>();
</script>

<template>
  <span class="status-badge" :class="`tone-${props.tone ?? 'neutral'}`">
    {{ props.label }}
  </span>
</template>

<style scoped>
.status-badge {
  display: inline-flex;
  align-items: center;
  border-radius: 999px;
  padding: 0.2rem 0.56rem;
  font-size: 0.74rem;
  font-weight: 700;
  letter-spacing: 0.02em;
  text-transform: uppercase;
}

.tone-neutral {
  background: #e5e7eb;
  color: #374151;
}

.tone-queued {
  background: #dbeafe;
  color: #1d4ed8;
}

.tone-processing {
  background: #fef3c7;
  color: #b45309;
}

.tone-done {
  background: #dcfce7;
  color: #166534;
}

.tone-failed {
  background: #fee2e2;
  color: #b91c1c;
}
</style>
