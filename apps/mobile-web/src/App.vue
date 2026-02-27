<script setup lang="ts">
import { computed, onBeforeUnmount } from 'vue';
import StepGeneration from './components/StepGeneration.vue';
import StepPackConfig from './components/StepPackConfig.vue';
import StepResultActions from './components/StepResultActions.vue';
import StepUploadReference from './components/StepUploadReference.vue';
import WizardStepper, { type WizardStep } from './components/WizardStepper.vue';
import { COUNT_OPTIONS, STYLE_OPTIONS, useStickerWorkflow } from './composables/useStickerWorkflow';

const workflow = useStickerWorkflow();
onBeforeUnmount(() => {
  workflow.dispose();
});

const steps = computed<WizardStep[]>(() => {
  return [
    {
      id: 1,
      title: 'Upload',
      subtitle: 'Reference image',
      enabled: true,
      complete: workflow.hasUpload.value,
    },
    {
      id: 2,
      title: 'Configure',
      subtitle: 'Count + seq rows',
      enabled: workflow.hasUpload.value,
      complete: workflow.hasRows.value,
    },
    {
      id: 3,
      title: 'Generate',
      subtitle: 'Progress tracking',
      enabled: workflow.hasUpload.value && workflow.hasRows.value,
      complete: Boolean(workflow.pack.value?.jobId),
    },
    {
      id: 4,
      title: 'Result',
      subtitle: 'Retry + export',
      enabled: workflow.hasPack.value,
      complete: Boolean(workflow.exportDownloadUrl.value),
    },
  ];
});
</script>

<template>
  <main class="app-shell">
    <header class="hero">
      <p class="phase">Phase 3 Frontend Integration</p>
      <h1>LINE Sticker Workflow</h1>
      <p class="subtitle">Mobile-first wizard for upload, pack config, generation, and export actions.</p>
    </header>

    <WizardStepper :steps="steps" :active-step="workflow.currentStep.value" @select="workflow.updateStep" />

    <p v-if="workflow.errorMessage.value" class="message error">
      {{ workflow.errorMessage.value }}
    </p>
    <p v-else-if="workflow.infoMessage.value" class="message info">
      {{ workflow.infoMessage.value }}
    </p>

    <section v-show="workflow.currentStep.value === 1" class="card">
      <StepUploadReference
        :api-base-url="workflow.apiBaseUrl"
        :is-uploading="workflow.isUploading.value"
        :file-name="workflow.uploadState.fileName"
        :asset-id="workflow.uploadState.assetId"
        :preview-url="workflow.uploadState.previewUrl"
        :error-message="null"
        @upload="workflow.uploadFile"
        @next="() => workflow.updateStep(2)"
      />
    </section>

    <section v-show="workflow.currentStep.value === 2" class="card">
      <StepPackConfig
        :has-upload="workflow.hasUpload.value"
        :selected-count="workflow.selectedCount.value"
        :count-options="COUNT_OPTIONS"
        :selected-style="workflow.selectedStyle.value"
        :style-options="STYLE_OPTIONS"
        :rows="workflow.rows.value"
        :row-texts="workflow.rowTexts.value"
        @back="() => workflow.updateStep(1)"
        @set-count="workflow.setCount"
        @set-style="(value) => (workflow.selectedStyle.value = value)"
        @generate-rows="workflow.generateRows"
        @set-row-text="({ seq, text }) => workflow.setRowText(seq, text)"
        @next="() => workflow.updateStep(3)"
      />
    </section>

    <section v-show="workflow.currentStep.value === 3" class="card">
      <StepGeneration
        :can-start-generation="workflow.canStartGeneration.value"
        :is-generating="workflow.isGenerating.value"
        :is-refreshing="workflow.isRefreshing.value"
        :connection-mode="workflow.connectionMode.value"
        :last-event-type="workflow.lastEventType.value"
        :pack-status="workflow.pack.value?.status ?? null"
        :progress="workflow.progress.value"
        :items="workflow.items.value"
        @back="() => workflow.updateStep(2)"
        @start="workflow.startGeneration"
        @refresh="workflow.refreshPackState"
        @next="() => workflow.updateStep(4)"
      />
    </section>

    <section v-show="workflow.currentStep.value === 4" class="card">
      <StepResultActions
        :pack-id="workflow.pack.value?.packId ?? null"
        :items="workflow.items.value"
        :can-export="workflow.canExport.value"
        :done-count="workflow.doneCount.value"
        :is-export-requesting="workflow.isExportRequesting.value"
        :is-export-polling="workflow.isExportPolling.value"
        :export-state="workflow.exportState.value"
        :retrying-seq="workflow.retryingSeq.value"
        @back="() => workflow.updateStep(3)"
        @retry="workflow.retryItem"
        @create-export="workflow.createExportJob"
        @refresh-export="workflow.refreshExport"
      />
    </section>
  </main>
</template>

