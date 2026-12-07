<template>
    <section class="ledger-receipt-pictures">
        <div v-if="draft.pictures.value.length" class="receipt-list">
            <div v-for="(picture, index) in draft.pictures.value" :key="picture.id" class="receipt-list-item">
                <button type="button" class="receipt-action" :disabled="disabled" @click="openPreview(picture, index)">
                    {{ tt('Picture') }} {{ index + 1 }}
                </button>
                <button v-if="editable" type="button" class="receipt-action" :disabled="locked"
                        :aria-label="tt('Remove Picture') + ' ' + (index + 1)"
                        @click="confirmRemove(picture.id)">
                    {{ tt('Remove Picture') }}
                </button>
            </div>
        </div>

        <div v-if="editable" class="receipt-controls">
            <template v-if="draft.pictures.value.length < MAX_LEDGER_RECEIPTS">
                <button v-if="mobile" type="button" class="receipt-action" :disabled="locked" @click="capturePhoto">
                    {{ tt('Take Photo') }}
                </button>
                <button type="button" class="receipt-action" :disabled="locked" @click="fileInput?.click()">
                    {{ tt(mobile ? 'Choose Photo' : 'Add Picture') }}
                </button>
            </template>
            <button v-if="draft.changed.value" type="button" class="receipt-action" :disabled="locked" @click="discardChanges">
                {{ tt('Undo Picture Changes') }}
            </button>
        </div>
        <input ref="fileInput" type="file" accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
               hidden @change="chooseFile">
        <input v-if="mobile && !nativeCamera" ref="cameraInput" type="file" accept="image/*" capture="environment"
               hidden @change="chooseFile">
        <p v-if="draft.preparing.value" role="status">{{ tt('Preparing picture…') }}</p>
        <p v-if="selectionError" role="alert">{{ selectionError }}</p>

        <dialog ref="preview" class="receipt-preview" :aria-label="tt('Picture')" @cancel.prevent="closePreview">
            <div class="receipt-preview-header">
                <strong>{{ tt('Picture') }} {{ previewIndex + 1 }}</strong>
                <button type="button" class="receipt-action" autofocus @click="closePreview">{{ tt('Close') }}</button>
            </div>
            <img v-if="previewUrl" :src="previewUrl" :alt="tt('Picture')">
            <p v-else-if="previewError" role="alert">{{ previewError }}</p>
            <p v-else role="status">{{ tt('Loading...') }}</p>
        </dialog>
    </section>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, useTemplateRef, watch } from 'vue';
import { useI18n } from '@/locales/helpers.ts';
import { ledgerReceiptConnectionEpoch, readLedgerReceipt } from '@/lib/ledger.ts';
import { MAX_LEDGER_RECEIPTS, type LedgerReceiptInfo } from '@/lib/receiptPictures.ts';
import type { LedgerReceiptDraft, ReceiptPhotoSource } from '@/lib/ui/receiptDraft.ts';

const props = defineProps<{
    draft: LedgerReceiptDraft;
    active: boolean;
    editable: boolean;
    disabled: boolean;
    mobile?: boolean;
    confirmRemoval: (onConfirm: () => void) => void;
}>();

const { tt } = useI18n();
const nativeWindow = window as Window & {
    Capacitor?: { Plugins?: { LedgerFile?: {
        takeReceiptPhoto?: () => Promise<{ url?: string } | undefined>;
        releaseReceiptPhoto?: () => Promise<void>;
    } } };
};
const nativeCamera = nativeWindow.Capacitor?.Plugins?.LedgerFile;
const fileInput = useTemplateRef<HTMLInputElement>('fileInput');
const cameraInput = useTemplateRef<HTMLInputElement>('cameraInput');
const preview = useTemplateRef<HTMLDialogElement>('preview');
const selectionError = ref('');
const previewError = ref('');
const previewUrl = ref('');
const previewIndex = ref(0);
const locked = computed(() => props.disabled || props.draft.preparing.value);
let previewGeneration = 0;

async function chooseFile(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || locked.value || !props.active) {
        return;
    }
    await preparePhoto(file);
}

async function preparePhoto(source: ReceiptPhotoSource): Promise<void> {
    const epoch = ledgerReceiptConnectionEpoch.value;
    selectionError.value = '';
    try {
        await props.draft.add(source);
    } catch (error) {
        if (props.active && epoch === ledgerReceiptConnectionEpoch.value) {
            selectionError.value = tt(error instanceof Error ? error.message : 'The receipt photo could not be prepared.');
        }
    }
}

async function capturePhoto(): Promise<void> {
    if (locked.value || !props.active) {
        return;
    }
    if (!nativeCamera) {
        cameraInput.value?.click();
        return;
    }
    const epoch = ledgerReceiptConnectionEpoch.value;
    await preparePhoto(async () => {
        const capture = await nativeCamera.takeReceiptPhoto?.();
        if (!capture?.url) {
            return undefined;
        }
        try {
            if (!props.active || epoch !== ledgerReceiptConnectionEpoch.value) {
                return undefined;
            }
            const response = await fetch(capture.url, { cache: 'no-store', mode: 'same-origin' });
            if (!response.ok) {
                throw new Error('The camera photo could not be opened.');
            }
            return await response.blob();
        } finally {
            await nativeCamera.releaseReceiptPhoto?.().catch(() => undefined);
        }
    });
}

function releasePreview(): void {
    previewGeneration++;
    if (previewUrl.value) {
        URL.revokeObjectURL(previewUrl.value);
        previewUrl.value = '';
    }
    previewError.value = '';
}

function closePreview(): void {
    preview.value?.close();
    releasePreview();
}

async function openPreview(picture: LedgerReceiptInfo | { id: string; photo: Blob }, index: number): Promise<void> {
    if (!preview.value || preview.value.open || !props.active) {
        return;
    }
    const generation = ++previewGeneration;
    previewIndex.value = index;
    preview.value.showModal();
    try {
        const image = 'photo' in picture ? picture.photo : await readLedgerReceipt(picture.id);
        if (generation === previewGeneration && preview.value?.open) {
            previewUrl.value = URL.createObjectURL(image);
        }
    } catch (error) {
        if (generation === previewGeneration && preview.value?.open) {
            previewError.value = tt(error instanceof Error ? error.message : 'The receipt photo could not be loaded.');
        }
    }
}

function confirmRemove(id: string): void {
    const epoch = ledgerReceiptConnectionEpoch.value;
    props.confirmRemoval(() => {
        if (props.active && !locked.value && epoch === ledgerReceiptConnectionEpoch.value) {
            props.draft.remove(id);
        }
    });
}

function discardChanges(): void {
    props.draft.clear();
    selectionError.value = '';
}

function handleBack(event: Event): void {
    if (preview.value?.open) {
        event.stopImmediatePropagation();
        closePreview();
    }
}

watch([() => props.active, ledgerReceiptConnectionEpoch], () => {
    closePreview();
    selectionError.value = '';
});
onMounted(() => document.addEventListener('ledger-system-back', handleBack, true));
onUnmounted(() => {
    document.removeEventListener('ledger-system-back', handleBack, true);
    closePreview();
});
</script>

<style scoped>
.ledger-receipt-pictures {
    padding: 0.75rem;
}
.receipt-list, .receipt-controls {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
}
.receipt-list {
    margin-bottom: 0.75rem;
}
.receipt-list-item {
    display: inline-flex;
    flex-wrap: wrap;
    gap: 0.25rem;
    border: 1px solid var(--f7-list-border-color, rgba(var(--v-border-color, 128, 128, 128), 0.35));
    border-radius: 0.5rem;
    padding: 0.25rem;
}
.receipt-action {
    background: transparent;
    border: 1px solid currentColor;
    border-radius: 0.4rem;
    color: var(--f7-theme-color, rgb(var(--v-theme-primary, 164, 99, 60)));
    min-height: 2.5rem;
    padding: 0.25rem 0.6rem;
    cursor: pointer;
}
.receipt-action:disabled {
    opacity: 0.55;
    cursor: default;
}
.receipt-preview {
    color: var(--f7-text-color, rgb(var(--v-theme-on-surface, 48, 39, 33)));
    background: var(--f7-page-bg-color, rgb(var(--v-theme-surface, 255, 255, 255)));
    border: 1px solid currentColor;
    border-radius: 0.5rem;
    padding: 0.75rem;
    margin: auto;
    width: max-content;
    max-width: min(96vw, 60rem);
    max-height: 94dvh;
    overflow: auto;
}
.receipt-preview::backdrop {
    background: rgb(0 0 0 / 65%);
}
.receipt-preview-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 1rem;
    margin-bottom: 0.5rem;
}
.receipt-preview img {
    display: block;
    max-width: 100%;
    max-height: 78dvh;
    object-fit: contain;
}
</style>
