<template>
    <div v-if="tileError" role="alert" class="map-warning">
        {{ apiKey ? tt('Google Maps could not load. Check your connection and Map Tiles API key.') :
            tt('Map tiles could not load. Check your connection.') }}
    </div>
    <div class="map-frame ptr-ignore no-swipeback" :style="{ height }">
        <div v-if="!empty" ref="container" class="map-canvas" :aria-label="label" />
        <slot />
    </div>
    <div v-if="!empty" class="map-credits">
        <template v-if="apiKey">
            <span translate="no">Google Maps</span>
            <span>{{ copyright }}</span>
        </template>
        <a v-else href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">© OpenStreetMap contributors</a>
    </div>
</template>

<script setup lang="ts">
import { ref, useTemplateRef, watch } from 'vue';
import * as L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { useI18n } from '@/locales/helpers.ts';
import { addTransactionTiles, TRANSACTION_MAP_KEY } from '@/lib/map/transactionTiles.ts';

defineProps<{ label: string; height: string; empty?: boolean }>();
const emit = defineEmits<{ ready: [map: L.Map] }>();
const { tt } = useI18n();
const container = useTemplateRef<HTMLElement>('container');
const apiKey = localStorage.getItem(TRANSACTION_MAP_KEY) || '';
const tileError = ref(false);
const copyright = ref('');

watch(container, (element, _, onCleanup) => {
    if (!element) return;
    const map = L.map(element, {
        minZoom: 1, maxZoom: 19, attributionControl: false,
        maxBounds: [[-85.0511, -180], [85.0511, 180]]
    });
    emit('ready', map);
    const resize = new ResizeObserver(() => map.invalidateSize());
    resize.observe(element);
    const tiles = new AbortController();
    const failed = () => {
        if (!tiles.signal.aborted) tileError.value = true;
    };
    addTransactionTiles(map, apiKey, tiles.signal, text => copyright.value = text, failed).catch(failed);
    onCleanup(() => {
        tiles.abort();
        resize.disconnect();
        map.remove();
    });
}, { flush: 'post' });
</script>

<style scoped>
.map-warning {
    padding: 8px;
    font-size: 14px;
}
.map-frame {
    border-radius: 12px;
    position: relative;
    isolation: isolate;
    overflow: hidden;
    background: rgba(var(--v-theme-on-surface), .04);
}
.map-canvas {
    height: 100%;
    z-index: 0;
    touch-action: none;
}
.map-credits {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    padding-top: 6px;
    font-size: 12px;
}
.map-credits a {
    margin-inline-start: auto;
    color: inherit;
}
.map-credits span:first-child {
    font: 500 14px/20px Roboto, sans-serif;
    white-space: nowrap;
}
</style>
