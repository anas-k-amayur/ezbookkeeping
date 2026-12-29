<template>
    <div v-if="!transactions.length" class="text-body-medium">{{ tt('No transaction data') }}</div>
    <template v-else>
        <div class="d-flex align-center flex-wrap gap-2 mb-3">
            <v-icon :icon="mdiMapMarkerOutline" color="primary" />
            <span>{{ tt('On map') }} · {{ locations.length }}</span>
            <v-btn v-if="missing.length" size="small" variant="tonal" color="default" @click="select(missing)">
                {{ tt('Without location') }} · {{ missing.length }}
            </v-btn>
            <v-spacer />
            <v-btn v-if="locations.length" size="small" variant="outlined" color="default"
                   :prepend-icon="mdiFitToScreenOutline" @click="fitAll">{{ tt('Fit all pins') }}</v-btn>
            <v-btn size="small" variant="outlined" color="default" :prepend-icon="mdiMapOutline"
                   @click="draftKey = apiKey; settingsOpen = true">
                {{ apiKey ? 'Google Maps' : tt('Set up Google Maps') }}
            </v-btn>
        </div>
        <transaction-map-canvas :key="mapRevision" :empty="!locations.length" :label="tt('Transaction Map')"
                                height="max(360px, calc(100vh - 285px))" @ready="initMap">
            <div v-if="!locations.length" class="d-flex flex-column align-center justify-center h-100 text-center gap-2 pa-4">
                <v-icon size="48" :icon="mdiMapMarkerOffOutline" color="primary" />
                <span>{{ tt('No transactions in this selection have a saved location.') }}</span>
                <v-btn variant="tonal" @click="select(missing)">{{ tt('View transactions') }}</v-btn>
            </div>
            <aside v-if="selected.length" class="map-details bg-surface rounded-lg elevation-4">
                <div class="d-flex align-center ps-4 pe-1 py-2">
                    <strong>{{ tt('Transactions') }} · {{ selected.length }}</strong>
                    <v-spacer />
                    <v-btn v-if="canZoom" size="small" variant="text" @click="zoomGroup">{{ tt('Zoom in') }}</v-btn>
                    <v-btn variant="text" color="default" size="small" :icon="mdiClose" :aria-label="tt('Close')" @click="selected = []" />
                </div>
                <v-divider />
                <v-virtual-scroll :items="selected" :item-height="88" :height="Math.min(selected.length * 88, 352)">
                    <template #default="{ item }">
                        <div class="d-flex align-center pe-2">
                            <button class="map-row text-start px-4" @click="emit('show', item)">
                                <span class="d-flex justify-space-between gap-2">
                                    <strong class="text-truncate">{{ item.category?.name || tt('Modify Balance') }}</strong>
                                    <span class="text-no-wrap" :class="{ 'text-expense': item.type === TransactionType.Expense, 'text-income': item.type === TransactionType.Income }">
                                        {{ getAmount(item) }}
                                    </span>
                                </span>
                                <span class="d-block text-truncate">{{ item.comment || item.sourceAccount?.name }}</span>
                                <small class="text-medium-emphasis">{{ getDate(item) }} · {{ getTime(item) }}</small>
                            </button>
                            <v-btn v-if="hasMapLocation(item.geoLocation)" variant="text" size="small" :icon="mdiOpenInNew"
                                   :aria-label="tt('Open in Maps')" @click="openMap(item.geoLocation)">
                                <v-icon :icon="mdiOpenInNew" />
                                <v-tooltip activator="parent">{{ tt('Open in Maps') }}</v-tooltip>
                            </v-btn>
                        </div>
                    </template>
                </v-virtual-scroll>
            </aside>
        </transaction-map-canvas>
    </template>
    <v-dialog v-model="settingsOpen" max-width="470">
        <v-card>
            <v-card-title>{{ tt('Set up Google Maps') }}</v-card-title>
            <v-card-text>
                <p>{{ tt('Use a browser key restricted to the Google Map Tiles API. The key is saved on this device. Leave it blank to use OpenStreetMap.') }}</p>
                <v-text-field v-model="draftKey" type="password" autocomplete="off" clearable
                              :label="tt('Map Tiles API key')" @keydown.enter="saveKey" />
            </v-card-text>
            <v-card-actions>
                <v-spacer />
                <v-btn color="default" @click="settingsOpen = false">{{ tt('Cancel') }}</v-btn>
                <v-btn @click="saveKey">{{ tt('Save') }}</v-btn>
            </v-card-actions>
        </v-card>
    </v-dialog>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue';
import { VVirtualScroll } from 'vuetify/components/VVirtualScroll';
import { mdiClose, mdiFitToScreenOutline, mdiMapMarkerOffOutline, mdiMapMarkerOutline, mdiMapOutline, mdiOpenInNew } from '@mdi/js';
import * as L from 'leaflet';
import TransactionMapCanvas from './TransactionMapCanvas.vue';
import { useI18n } from '@/locales/helpers.ts';
import { useDesktopPageStore } from '@/stores/desktopPage.ts';
import type { Coordinate } from '@/core/coordinate.ts';
import { TransactionType } from '@/core/transaction.ts';
import type { Transaction } from '@/models/transaction.ts';
import { openLocationInMaps } from '@/lib/map/external.ts';
import { groupPins, hasMapLocation } from '@/lib/map/transactionPins.ts';
import { TRANSACTION_MAP_KEY } from '@/lib/map/transactionTiles.ts';

const props = defineProps<{
    transactions: Transaction[];
    getAmount: (item: Transaction) => string;
    getDate: (item: Transaction) => string;
    getTime: (item: Transaction) => string;
}>();
const emit = defineEmits<{ show: [item: Transaction] }>();
const { tt } = useI18n();
const desktopPageStore = useDesktopPageStore();
const mapRevision = ref(0);
const apiKey = ref(localStorage.getItem(TRANSACTION_MAP_KEY) || '');
const draftKey = ref('');
const settingsOpen = ref(false);
const selected = shallowRef<Transaction[]>([]);
const canZoom = ref(false);
const locations = computed(() => props.transactions.filter(item => hasMapLocation(item.geoLocation)));
const missing = computed(() => props.transactions.filter(item => !hasMapLocation(item.geoLocation)));
const markers = L.layerGroup();
let map: L.Map | undefined;

function saveKey(): void {
    apiKey.value = draftKey.value?.trim() || '';
    if (apiKey.value) {
        localStorage.setItem(TRANSACTION_MAP_KEY, apiKey.value);
    } else {
        localStorage.removeItem(TRANSACTION_MAP_KEY);
    }
    settingsOpen.value = false;
    mapRevision.value++;
}

async function openMap(location: Coordinate): Promise<void> {
    try {
        await openLocationInMaps(location);
    } catch {
        desktopPageStore.addToast('Could not open the map.');
    }
}

function position(item: Transaction): L.LatLng {
    const { latitude, longitude } = item.geoLocation!;
    return L.latLng(latitude, longitude);
}

function fitAll(): void {
    selected.value = [];
    map?.fitBounds(L.latLngBounds(locations.value.map(position)), { padding: [85, 55], maxZoom: 16, animate: false });
}

function select(items: Transaction[]): void {
    selected.value = items;
    canZoom.value = !!map && map.getZoom() < map.getMaxZoom() && items.length > 1 &&
        hasMapLocation(items[0]?.geoLocation) && items.some(item => !position(item).equals(position(items[0]!)));
}

function zoomGroup(): void {
    map?.fitBounds(L.latLngBounds(selected.value.map(position)), { padding: [85, 55], maxZoom: 19 });
    selected.value = [];
}

function drawPins(): void {
    const instance = map;
    if (!instance) return;
    markers.clearLayers();
    const groups = groupPins(locations.value, item => instance.project(position(item)));
    for (const { items } of groups) {
        const item = items[0]!;
        const amount = props.getAmount(item);
        const label = document.createElement('span');
        label.textContent = amount;
        label.className = 'transaction-map-pin';
        if (item.type === TransactionType.Expense) label.classList.add('expense');
        if (item.type === TransactionType.Income) label.classList.add('income');
        if (items.length > 1) {
            const badge = document.createElement('b');
            badge.textContent = `+${items.length - 1}`;
            label.appendChild(badge);
        }
        const title = items.length > 1 ? `${tt('Transactions')} · ${items.length}` : amount;
        L.marker(position(item), {
            title,
            icon: L.divIcon({ html: label, className: 'transaction-pin-anchor', iconSize: [0, 0] })
        }).on('click', () => select(items)).addTo(markers);
    }
}

function initMap(instance: L.Map): void {
    map = instance;
    fitAll();
    markers.addTo(map);
    drawPins();
    map.on('zoomend', drawPins);
    map.on('click', () => selected.value = []);
}

watch(() => locations.value.map(item => props.getAmount(item)), drawPins);
</script>

<style scoped>
.map-details {
    position: absolute;
    inset-block-start: 12px;
    inset-inline-end: 12px;
    width: min(360px, 85%);
    max-height: calc(100% - 24px);
    overflow: auto;
}
.map-row {
    width: 100%;
    min-width: 0;
    height: 88px;
}
.map-row:hover {
    background: rgba(var(--v-theme-on-surface), .06);
}
:global(.transaction-map-pin) {
    --pin-color: #46415b;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 10px;
    transform: translate(-50%, calc(-100% - 7px));
    background: var(--pin-color);
    border: 2px solid white;
    border-radius: 18px;
    box-shadow: 0 2px 7px #0005;
    color: white;
    font: 600 13px/18px system-ui, sans-serif;
    white-space: nowrap;
}
:global(.transaction-map-pin::after) {
    content: '';
    position: absolute;
    top: 100%;
    left: calc(50% - 6px);
    width: 12px;
    height: 12px;
    transform: translateY(-50%) rotate(45deg);
    background: var(--pin-color);
    border: solid white;
    border-width: 0 2px 2px 0;
}
:global(.transaction-map-pin.expense) { --pin-color: #b63226; }
:global(.transaction-map-pin.income) { --pin-color: #007565; }
:global(.transaction-map-pin b) {
    padding: 0 5px;
    border-radius: 12px;
    background: #ffffff35;
    font-size: 11px;
}
:global(.transaction-pin-anchor:is(:focus-visible, :hover) .transaction-map-pin) {
    outline: 3px solid #382418;
}
</style>
