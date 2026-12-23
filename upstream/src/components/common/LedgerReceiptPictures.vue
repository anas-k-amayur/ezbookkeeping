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
            <div v-if="previewUrl && !previewError" class="receipt-zoom-controls" role="group" :aria-label="tt('Zoom')">
                <button type="button" class="receipt-action" :aria-label="tt('Zoom out')"
                        :disabled="previewZoom === minPreviewZoom" @click="stepPreviewZoom(false)">−</button>
                <button type="button" class="receipt-action" :aria-label="tt('Fit image')"
                        :disabled="previewZoom === minPreviewZoom" @click="setPreviewZoom(minPreviewZoom)">{{ tt('Fit') }}</button>
                <button type="button" class="receipt-action" :aria-label="tt('Zoom in')"
                        :disabled="!previewFitWidth || previewZoom === maxPreviewZoom"
                        @click="stepPreviewZoom(true)">+</button>
            </div>
            <p v-if="previewError" role="alert">{{ previewError }}</p>
            <div v-else ref="previewViewport" class="receipt-preview-viewport"
                 :class="{ 'receipt-preview-zoomed': previewZoom > minPreviewZoom, 'receipt-preview-touch': mobile }"
                 :tabindex="previewZoom > minPreviewZoom ? 0 : undefined" dir="ltr"
                 @wheel="zoomPreviewWithWheel" @pointerdown="startPreviewTouch" @pointermove="movePreviewTouch"
                 @pointerup="endPreviewTouch" @pointercancel="endPreviewTouch" @lostpointercapture="endPreviewTouch">
                <div v-if="previewUrl" v-show="previewFitWidth" class="receipt-preview-canvas">
                    <img ref="previewImage" :src="previewUrl" :alt="tt('Picture')" draggable="false"
                         :style="{ width: `${previewImageWidth}px` }"
                         @load="fitPreviewImage" @error="handlePreviewImageError">
                </div>
                <p v-if="!previewFitWidth" role="status">{{ tt('Loading...') }}</p>
            </div>
        </dialog>
    </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, useTemplateRef, watch } from 'vue';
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
const previewViewport = useTemplateRef<HTMLDivElement>('previewViewport');
const previewImage = useTemplateRef<HTMLImageElement>('previewImage');
const selectionError = ref('');
const previewError = ref('');
const previewUrl = ref('');
const previewIndex = ref(0);
const minPreviewZoom = 1;
const maxPreviewZoom = 4;
const previewZoomLevels = [minPreviewZoom, 1.25, 1.5, 2, 3, maxPreviewZoom];
const previewZoom = ref(minPreviewZoom);
const previewFitWidth = ref(0);
const previewImageWidth = computed(() => previewFitWidth.value * previewZoom.value);
const locked = computed(() => props.disabled || props.draft.preparing.value);
type PreviewPoint = { x: number; y: number };
const previewTouches = new Map<number, PreviewPoint>();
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
    previewTouches.clear();
    previewZoom.value = minPreviewZoom;
    previewFitWidth.value = 0;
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

function fitPreviewImage(): void {
    const viewport = previewViewport.value;
    const image = previewImage.value;
    if (viewport && image?.naturalWidth && image.naturalHeight) {
        // Use the viewport's full size so scrollbars do not move the fit baseline.
        const scale = Math.min(1, viewport.offsetWidth / image.naturalWidth, viewport.offsetHeight / image.naturalHeight);
        previewFitWidth.value = image.naturalWidth * scale;
    }
}

function handlePreviewImageError(): void {
    previewError.value = tt('The receipt photo could not be loaded.');
}

async function setPreviewZoom(scale: number, from?: PreviewPoint, to?: PreviewPoint): Promise<void> {
    const viewport = previewViewport.value;
    const image = previewImage.value;
    if (!viewport || !image || !previewFitWidth.value) {
        return;
    }

    const viewportRect = viewport.getBoundingClientRect();
    const origin = from ?? {
        x: viewportRect.left + viewport.clientWidth / 2,
        y: viewportRect.top + viewport.clientHeight / 2
    };
    const target = to ?? origin;
    const zoom = Math.min(maxPreviewZoom, Math.max(minPreviewZoom, scale));
    if (zoom === previewZoom.value) {
        viewport.scrollBy(origin.x - target.x, origin.y - target.y);
        return;
    }

    // Keep the same point in the image under the cursor or the center of the gesture.
    const imageRect = image.getBoundingClientRect();
    const imageX = (origin.x - imageRect.left) / imageRect.width;
    const imageY = (origin.y - imageRect.top) / imageRect.height;
    const generation = previewGeneration;
    previewZoom.value = zoom;
    await nextTick();
    if (generation !== previewGeneration || zoom !== previewZoom.value) {
        return;
    }

    const zoomedRect = image.getBoundingClientRect();
    viewport.scrollBy(zoomedRect.left + imageX * zoomedRect.width - target.x, zoomedRect.top + imageY * zoomedRect.height - target.y);
}

function stepPreviewZoom(zoomIn: boolean): void {
    const current = previewZoom.value;
    const next = zoomIn
        ? previewZoomLevels.find(level => level > current)
        : previewZoomLevels.filter(level => level < current).at(-1);
    if (next !== undefined) {
        void setPreviewZoom(next);
    }
}

function zoomPreviewWithWheel(event: WheelEvent): void {
    const deltaMode = event.deltaMode;
    if (props.mobile || !previewFitWidth.value || event.shiftKey || !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
        return;
    }

    event.preventDefault();
    let delta = event.deltaY;
    if (deltaMode === WheelEvent.DOM_DELTA_LINE) {
        delta *= 16;
    } else if (deltaMode === WheelEvent.DOM_DELTA_PAGE) {
        delta *= previewViewport.value?.clientHeight ?? 1;
    }
    void setPreviewZoom(previewZoom.value * Math.exp(-delta / 400), { x: event.clientX, y: event.clientY });
}

function startPreviewTouch(event: PointerEvent): void {
    const viewport = previewViewport.value;
    if (!props.mobile || !viewport || event.pointerType !== 'touch' || !previewFitWidth.value || previewTouches.size === 2) {
        return;
    }

    previewTouches.set(event.pointerId, { x: event.clientX, y: event.clientY });
    viewport.setPointerCapture(event.pointerId);
}

function movePreviewTouch(event: PointerEvent): void {
    const previous = previewTouches.get(event.pointerId);
    if (!previous) {
        return;
    }

    const point = { x: event.clientX, y: event.clientY };
    previewTouches.set(event.pointerId, point);
    const other = [...previewTouches].find(([id]) => id !== event.pointerId)?.[1];
    if (!other) {
        previewViewport.value?.scrollBy(previous.x - point.x, previous.y - point.y);
        return;
    }

    const previousDistance = Math.hypot(previous.x - other.x, previous.y - other.y);
    const distance = Math.hypot(point.x - other.x, point.y - other.y);
    if (previousDistance > 0 && distance > 0) {
        const from = { x: (previous.x + other.x) / 2, y: (previous.y + other.y) / 2 };
        const to = { x: (point.x + other.x) / 2, y: (point.y + other.y) / 2 };
        void setPreviewZoom(previewZoom.value * distance / previousDistance, from, to);
    }
}

function endPreviewTouch(event: PointerEvent): void {
    previewTouches.delete(event.pointerId);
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
watch(previewViewport, (viewport, _, onCleanup) => {
    if (viewport) {
        const observer = new ResizeObserver(fitPreviewImage);
        observer.observe(viewport);
        onCleanup(() => observer.disconnect());
    }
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
    box-sizing: border-box;
    padding: 0.75rem;
    margin: auto;
    width: min(96vw, 60rem);
    height: 92dvh;
}
.receipt-preview[open] {
    display: flex;
    flex-direction: column;
}
.receipt-preview::backdrop {
    background: rgb(0 0 0 / 65%);
}
.receipt-preview-header {
    display: flex;
    flex: none;
    justify-content: space-between;
    align-items: center;
    gap: 1rem;
    margin-bottom: 0.5rem;
}
.receipt-zoom-controls {
    display: flex;
    flex: none;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-bottom: 0.5rem;
}
.receipt-zoom-controls .receipt-action {
    min-width: 2.75rem;
    min-height: 2.75rem;
}
.receipt-preview-viewport {
    flex: 1;
    min-height: 0;
    overflow: hidden;
}
.receipt-preview-touch {
    touch-action: none;
}
.receipt-preview-zoomed {
    overflow: auto;
    overscroll-behavior: contain;
}
.receipt-preview-canvas {
    display: grid;
    place-items: center;
    width: max-content;
    min-width: 100%;
    min-height: 100%;
}
.receipt-preview-canvas img {
    display: block;
    max-width: none;
    height: auto;
}
</style>
