<script setup lang="ts">
export interface WizardStep {
  id: number;
  title: string;
  subtitle: string;
  enabled: boolean;
  complete: boolean;
}

const props = defineProps<{
  steps: WizardStep[];
  activeStep: number;
}>();

const emit = defineEmits<{
  (event: 'select', step: number): void;
}>();
</script>

<template>
  <nav class="wizard-stepper" aria-label="Wizard steps">
    <button
      v-for="step in props.steps"
      :key="step.id"
      class="step"
      :class="{ active: step.id === props.activeStep, complete: step.complete }"
      :disabled="!step.enabled"
      type="button"
      @click="emit('select', step.id)"
    >
      <span class="step-index">{{ step.id }}</span>
      <span class="step-text">
        <strong>{{ step.title }}</strong>
        <small>{{ step.subtitle }}</small>
      </span>
    </button>
  </nav>
</template>

<style scoped>
.wizard-stepper {
  display: grid;
  gap: 0.52rem;
}

.step {
  border: 1px solid #d2d6db;
  border-radius: 0.9rem;
  background: #ffffffcc;
  color: #1f2937;
  text-align: left;
  padding: 0.58rem 0.72rem;
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 0.7rem;
  align-items: center;
  cursor: pointer;
}

.step:disabled {
  opacity: 0.52;
  cursor: not-allowed;
}

.step.active {
  border-color: #0f766e;
  box-shadow: 0 0 0 2px #ccfbf1;
}

.step.complete {
  border-color: #16a34a;
}

.step-index {
  width: 1.65rem;
  height: 1.65rem;
  border-radius: 999px;
  display: grid;
  place-items: center;
  font-weight: 700;
  background: #e5e7eb;
}

.step.active .step-index {
  background: #0f766e;
  color: #ffffff;
}

.step.complete .step-index {
  background: #16a34a;
  color: #ffffff;
}

.step-text {
  display: grid;
  gap: 0.1rem;
}

.step-text strong {
  font-size: 0.92rem;
}

.step-text small {
  color: #6b7280;
  font-size: 0.75rem;
}
</style>
