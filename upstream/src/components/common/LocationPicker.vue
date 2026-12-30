<template>
    <div class="location-picker map-ui" :class="{ mobile, preview: readonly }">
        <nav v-if="!readonly" class="mode-bar" :aria-label="tt('Geographic Location')">
            <button v-for="tab in modes" :key="tab.id" type="button" :aria-pressed="mode === tab.id"
                    @click="mode = tab.id">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="tab.icon" /></svg>
                {{ tt(tab.title) }}
            </button>
        </nav>
        <div class="picker-content">
            <template v-if="mode === 'address'">
                <form class="input-row" @submit.prevent="search">
                    <label class="map-input address-input">
                        <span>{{ tt('Address or place name') }}</span>
                        <input v-model="query" type="search" maxlength="240" autocomplete="off" enterkeyhint="search" />
                    </label>
                    <button class="map-button primary-action" type="submit" :disabled="!query.trim() || searching">
                        {{ tt('Search') }}
                    </button>
                </form>
                <p class="source">{{ tt('Search sends only the text you enter to Photon.') }}
                    <a class="external" href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">© OpenStreetMap contributors</a>
                </p>
                <div aria-live="polite">
                    <progress v-if="searching" />
                    <p v-if="searchError" role="alert">{{ tt('Address search failed. Check your connection and try again.') }}</p>
                    <p v-else-if="results && !results.length">{{ tt('No matches. Try adding a city or postal code.') }}</p>
                </div>
                <div class="results">
                    <button v-for="(result, index) in results" :key="index" type="button" class="address-result" @click="choose(result)">
                        <strong>{{ result.title }}</strong>
                        <small>{{ result.description }}</small>
                    </button>
                </div>
            </template>
            <template v-else>
                <template v-if="mode === 'map' && (!readonly || coordinate)">
                    <p v-if="!readonly" class="map-prompt">{{ tt('Click the map to place or move the pin.') }}</p>
                    <transaction-map-canvas :label="tt(readonly ? 'Location on Map' : 'Select on Map')"
                                            :height="mapHeight" @ready="initMap" />
                </template>
                <p v-if="readonly && !coordinate">{{ tt('No Location') }}</p>
                <div v-else class="input-row">
                    <label class="map-input coordinate-input">
                        <span>{{ tt('Latitude') }}, {{ tt('Longitude') }}</span>
                        <input v-model="text" type="text" dir="ltr" :aria-invalid="invalid" autocomplete="off"
                               :placeholder="mode === 'paste' ? '9.9675, 76.2425' : tt('No Location')"
                               :readonly="mode === 'map'" @keydown.enter.prevent="apply" />
                    </label>
                    <button v-if="mode === 'paste'" type="button" class="map-button" @click="paste">{{ tt('Paste') }}</button>
                    <button type="button" class="map-button" :disabled="!coordinate" @click="copy">{{ tt('Copy') }}</button>
                </div>
                <div v-if="invalid" role="alert">
                    {{ tt('Enter latitude from −90 to 90 and longitude from −180 to 180. The pair 0, 0 means no location.') }}
                </div>
                <div role="status" v-if="message">{{ tt(message) }}</div>
            </template>
        </div>
        <div class="picker-actions" v-if="!readonly">
            <button type="button" class="map-button" @click="emit('cancel')">{{ tt('Cancel') }}</button>
            <button type="button" class="map-button primary-action" :disabled="!coordinate || mode === 'address'" @click="apply">
                {{ tt('Use location') }}
            </button>
        </div>
    </div>
</template>

<script setup lang="ts">
import { computed, ref, watch, onBeforeUnmount } from 'vue';
import { mdiClipboardTextOutline, mdiMapMarkerOutline, mdiMapSearchOutline } from '@mdi/js';
import * as L from 'leaflet';
import { useI18n } from '@/locales/helpers.ts';
import type { Coordinate } from '@/core/coordinate.ts';
import { useTransactionsStore } from '@/stores/transaction.ts';
import { hasMapLocation, parseCoordinates } from '@/lib/map/transactionPins.ts';
import { searchAddresses, type AddressResult } from '@/lib/map/addressSearch.ts';
import TransactionMapCanvas from './TransactionMapCanvas.vue';
import './mapUi.css';

const modes = [
    { id: 'map', title: 'Select on Map', icon: mdiMapMarkerOutline },
    { id: 'paste', title: 'Paste Coordinates', icon: mdiClipboardTextOutline },
    { id: 'address', title: 'Search Address', icon: mdiMapSearchOutline }
] as const;
const props = defineProps<{
    initialMode: typeof modes[number]['id'];
    location?: Coordinate;
    readonly?: boolean;
    mobile?: boolean;
}>();
const emit = defineEmits<{ apply: [location: Coordinate]; cancel: [] }>();
const { tt } = useI18n();
const transactionsStore = useTransactionsStore();
const mode = ref(props.initialMode);
const mapHeight = computed(() => props.mobile ? 'clamp(230px, 48dvh, 600px)' :
    props.readonly ? 'clamp(230px, 40vh, 380px)' : 'clamp(220px, 43vh, 420px)');
const message = ref('');
const query = ref('');
const results = ref<AddressResult[] | null>(null);
const searchError = ref(false);
const searching = ref(false);
let pending: AbortController | undefined;

function stopSearch(): void {
    pending?.abort();
    searching.value = false;
    searchError.value = false;
}
watch(query, () => {
    stopSearch();
    results.value = null;
});
watch(mode, () => {
    stopSearch();
    message.value = '';
});
onBeforeUnmount(stopSearch);

async function search(): Promise<void> {
    if (!query.value.trim() || searching.value) return;
    const request = new AbortController();
    pending = request;
    searching.value = true;
    searchError.value = false;
    results.value = null;
    const timer = setTimeout(() => request.abort(), 12000);
    try {
        const matches = await searchAddresses(query.value, request.signal);
        if (!request.signal.aborted) results.value = matches;
    } catch {
        if (pending === request && searching.value) searchError.value = true;
    } finally {
        clearTimeout(timer);
        if (pending === request) searching.value = false;
    }
}

function choose(result: AddressResult): void {
    text.value = formatPair(result.location);
    mode.value = 'map';
}

const text = ref(props.location ? formatPair(props.location) : '');
const coordinate = computed(() => parseCoordinates(text.value));
const invalid = computed(() => !!text.value.trim() && !coordinate.value);

watch(text, () => message.value = '');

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
        message.value = 'Unable to read clipboard text';
    }
}

async function copy(): Promise<void> {
    if (!coordinate.value) return;
    try {
        await navigator.clipboard.writeText(formatPair(coordinate.value));
        message.value = 'Data copied';
    } catch {
        message.value = 'Unable to copy coordinates';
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
    if (props.readonly) return;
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
    if (!props.readonly && coordinate.value) emit('apply', coordinate.value);
}
</script>

<style scoped>
.mode-bar, .input-row, .picker-actions {
    display: flex;
    align-items: center;
    gap: 8px;
}
.mode-bar {
    padding-inline: 8px;
    border-bottom: 1px solid var(--map-line);
}
.mode-bar button {
    display: flex;
    gap: 6px;
    align-items: center;
    justify-content: center;
    padding: 10px 12px;
    min-height: 46px;
    border-bottom: 2px solid transparent;
}
.mode-bar button[aria-pressed="true"] {
    color: var(--map-accent);
    border-color: currentColor;
}
.picker-content {
    padding: 16px;
}
.preview .picker-content {
    padding: 0;
}
.mobile .picker-content { padding: 12px; }
.mobile .mode-bar { gap: 0; padding: 0; }
.mobile .mode-bar button {
    padding: 10px 4px;
    flex: 1;
    font-size: 13px;
    line-height: 1.2;
    flex-direction: column;
}
.picker-actions {
    justify-content: flex-end;
    padding: 12px 16px;
    border-top: 1px solid var(--map-line);
}
.map-prompt { margin: 0 0 8px; }
.input-row:not(:first-child) { margin-top: 16px; }
.mobile .input-row { flex-wrap: wrap; }
.mobile .coordinate-input { flex-basis: 100%; }
.mobile .input-row .map-button { flex-grow: 1; }
.source, .address-result small {
    display: block;
    font-size: 12px;
    line-height: 1.5;
    opacity: .8;
}
.source a { color: inherit; text-decoration: underline; }
.source { margin-block: 8px; }
.results { max-height: 40dvh; overflow-y: auto; }
.address-result {
    display: block;
    width: 100%;
    text-align: start;
    padding: 10px;
    border-top: 1px solid var(--map-line);
}
.address-result:hover { background: var(--map-hover); }
[role="status"], [role="alert"] { margin-top: 8px; }
progress { width: 100%; accent-color: var(--map-accent); }
.location-picker:not(.preview) :deep(.leaflet-container) {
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
