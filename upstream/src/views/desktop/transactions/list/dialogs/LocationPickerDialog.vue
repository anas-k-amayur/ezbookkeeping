<template>
    <v-card class="location-picker">
        <v-card-title>{{ tt('Geographic Location') }}</v-card-title>
        <v-tabs v-model="mode" color="primary" class="px-2">
            <v-tab value="map" :prepend-icon="mdiMapMarkerOutline">{{ tt('Select on Map') }}</v-tab>
            <v-tab value="paste" :prepend-icon="mdiClipboardTextOutline">{{ tt('Paste Coordinates') }}</v-tab>
        </v-tabs>
        <v-divider />
        <v-card-text>
            <template v-if="mode === 'map'">
                <p class="mb-2">{{ tt('Click the map to place or move the pin.') }}</p>
                <transaction-map-canvas :label="tt('Select on Map')" height="clamp(220px, 43vh, 420px)" @ready="initMap" />
            </template>
            <div class="d-flex align-center gap-2" :class="{ 'mt-4': mode === 'map' }">
                <v-text-field v-model="text" class="coordinate-input" dir="ltr"
                              :label="tt('Latitude') + ', ' + tt('Longitude')"
                              placeholder="9.9675, 76.2425" persistent-placeholder
                              :readonly="mode === 'map'" :autofocus="mode === 'paste'"
                              :error="invalid" autocomplete="off" hide-details
                              @keydown.enter.prevent="apply" />
                <v-btn v-if="mode === 'paste'" variant="tonal" :prepend-icon="mdiClipboardTextOutline" @click="paste">
                    {{ tt('Paste') }}
                </v-btn>
                <v-btn :disabled="!coordinate" variant="outlined" color="default" :prepend-icon="mdiContentCopy" @click="copy">
                    {{ tt('Copy') }}
                </v-btn>
            </div>
            <div v-if="invalid" role="alert" class="text-error mt-2">
                {{ tt('Enter latitude from −90 to 90 and longitude from −180 to 180. The pair 0, 0 means no location.') }}
            </div>
        </v-card-text>
        <v-divider />
        <v-card-actions class="px-4 py-3">
            <v-spacer />
            <v-btn variant="text" color="default" @click="emit('cancel')">{{ tt('Cancel') }}</v-btn>
            <v-btn variant="flat" color="primary" :disabled="!coordinate" @click="apply">{{ tt('Use location') }}</v-btn>
        </v-card-actions>
    </v-card>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { mdiClipboardTextOutline, mdiContentCopy, mdiMapMarkerOutline } from '@mdi/js';
import * as L from 'leaflet';
import { useI18n } from '@/locales/helpers.ts';
import type { Coordinate } from '@/core/coordinate.ts';
import { useTransactionsStore } from '@/stores/transaction.ts';
import { useDesktopPageStore } from '@/stores/desktopPage.ts';
import { hasMapLocation, parseCoordinates } from '@/lib/map/transactionPins.ts';
import TransactionMapCanvas from '../TransactionMapCanvas.vue';

const props = defineProps<{ initialMode: 'map' | 'paste'; location?: Coordinate }>();
const emit = defineEmits<{ apply: [location: Coordinate]; cancel: [] }>();
const { tt } = useI18n();
const desktopPageStore = useDesktopPageStore();
const transactionsStore = useTransactionsStore();
const mode = ref(props.initialMode);
const text = ref(props.location ? formatPair(props.location) : '');
const coordinate = computed(() => parseCoordinates(text.value));
const invalid = computed(() => !!text.value.trim() && !coordinate.value);

function formatPair(location: Coordinate): string {
    // Keep values near either axis in decimal notation so they can be pasted back.
    return [location.latitude, location.longitude].map(value =>
        value.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 15 })
    ).join(', ');
}

async function paste(): Promise<void> {
    try {
        text.value = (await navigator.clipboard.readText()).trim();
    } catch {
        desktopPageStore.addToast('Unable to read clipboard text');
    }
}

async function copy(): Promise<void> {
    if (!coordinate.value) return;
    try {
        await navigator.clipboard.writeText(formatPair(coordinate.value));
        desktopPageStore.addToast('Data copied');
    } catch {
        desktopPageStore.addToast('Unable to copy coordinates');
    }
}

function recentLocation(): Coordinate | undefined {
    for (const month of transactionsStore.transactions) {
        const recent = month.items.find(item => hasMapLocation(item.geoLocation));
        if (recent) return recent.geoLocation;
    }
    return undefined;
}

function initMap(map: L.Map): void {
    const initial = coordinate.value;
    // A previous transaction can guide the viewport but never preselect a new location.
    const center = initial ?? recentLocation();
    if (center) {
        map.setView([center.latitude, center.longitude], initial ? 16 : 12);
    } else {
        map.fitWorld();
    }

    const pin = L.marker([0, 0], {
        interactive: false,
        icon: L.divIcon({ className: 'location-picker-pin', iconSize: [28, 28], iconAnchor: [14, 30] })
    });
    if (initial) {
        pin.setLatLng([initial.latitude, initial.longitude]).addTo(map);
    }
    map.on('click', ({ latlng }) => {
        const point = { latitude: L.Util.formatNum(latlng.lat, 6), longitude: L.Util.formatNum(latlng.lng, 6) };
        text.value = formatPair(point);
        if (hasMapLocation(point)) {
            pin.setLatLng(latlng).addTo(map);
        } else {
            pin.remove();
        }
    });
}

function apply(): void {
    if (coordinate.value) emit('apply', coordinate.value);
}
</script>

<style scoped>
.location-picker :deep(.leaflet-container) {
    cursor: crosshair;
}
.location-picker :deep(.location-picker-pin::before) {
    content: '';
    display: block;
    width: 100%;
    height: 100%;
    transform: rotate(-45deg);
    border-radius: 50% 50% 50% 0;
    background: radial-gradient(circle, white 24%, #bc3524 27%);
    border: 2px solid white;
    box-shadow: 0 2px 6px #0006;
}
</style>
