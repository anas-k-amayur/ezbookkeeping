<template>
    <div class="map-ui transaction-map" :class="{ mobile }">
        <div class="map-toolbar">
            <span v-if="transactions.length">{{ tt('On map') }} · {{ locations.length }}</span>
            <button type="button" v-if="missing.length" class="map-button" @click="select(missing)">
                {{ tt('Without location') }} · {{ missing.length }}
            </button>
            <button type="button" v-if="locations.length" class="map-button fit-all" @click="fitAll" :aria-label="tt('Fit all pins')">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="mdiFitToScreenOutline" /></svg>
                <span v-if="!mobile">{{ tt('Fit all pins') }}</span>
            </button>
            <button type="button" class="map-button" :aria-label="tt('Set up Google Maps')"
                    :aria-expanded="settingsOpen" @click="draftKey = apiKey; settingsOpen = !settingsOpen">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="mdiMapOutline" /></svg>
                <span v-if="!mobile">{{ apiKey ? 'Google Maps' : tt('Set up Google Maps') }}</span>
            </button>
        </div>
        <form v-if="settingsOpen" class="map-settings" @submit.prevent="saveKey">
            <strong>{{ tt('Set up Google Maps') }}</strong>
            <p>{{ tt('Use a browser key restricted to the Google Map Tiles API. The key is saved on this device. Leave it blank to use OpenStreetMap.') }}</p>
            <label class="map-input">
                <span>{{ tt('Map Tiles API key') }}</span>
                <input v-model="draftKey" type="password" autocomplete="off" />
            </label>
            <div class="map-toolbar">
                <button class="map-button" type="button" @click="settingsOpen = false">{{ tt('Cancel') }}</button>
                <button class="map-button primary-action" type="submit">{{ tt('Save') }}</button>
            </div>
        </form>
        <div role="alert" v-if="openFailed">{{ tt('Could not open the map.') }}</div>
        <div v-if="!transactions.length" class="empty-map">{{ tt('No transaction data') }}</div>
        <transaction-map-canvas v-else :key="mapRevision" :empty="!locations.length" :label="tt('Transaction Map')"
                                :height="mobile ? 'max(310px, calc(100dvh - 280px))' : 'max(360px, calc(100vh - 285px))'"
                                @ready="initMap">
            <div v-if="!locations.length" class="empty-map">
                <span>{{ tt('No transactions in this selection have a saved location.') }}</span>
                <button type="button" class="map-button" @click="select(missing)">{{ tt('View transactions') }}</button>
            </div>
            <aside v-if="selected.length" class="map-details ptr-ignore">
                <div class="details-heading">
                    <strong>{{ tt('Transactions') }} · {{ selected.length }}</strong>
                    <button class="map-button" type="button" v-if="canZoom" @click="zoomGroup">{{ tt('Zoom in') }}</button>
                    <button class="map-button" type="button" :aria-label="tt('Close')" @click="selected = []">
                        <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="mdiClose" /></svg>
                    </button>
                </div>
                <div class="map-rows" :key="selected[0]?.id">
                    <div class="item" v-for="item in selected.slice(0, rowCount)" :key="item.id">
                        <button type="button" class="map-row" @click="emit('show', item)">
                            <span class="item-summary">
                                <strong>{{ item.category?.name || tt('Modify Balance') }}</strong>
                                <span :class="{ 'text-expense': item.type === TransactionType.Expense, 'text-income': item.type === TransactionType.Income }">
                                    {{ getAmount(item) }}
                                </span>
                            </span>
                            <span>{{ item.comment || item.sourceAccount?.name }}</span>
                            <small>{{ getDate(item) }} · {{ getTime(item) }}</small>
                        </button>
                        <button type="button" class="map-button" v-if="hasMapLocation(item.geoLocation)" :title="tt('Open in Maps')"
                                :aria-label="tt('Open in Maps')" @click="openMap(item.geoLocation)">
                            <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="mdiOpenInNew" /></svg>
                        </button>
                    </div>
                    <button type="button" v-if="rowCount < selected.length" class="map-button" @click="rowCount += 50">{{ tt('Load More') }}</button>
                </div>
            </aside>
        </transaction-map-canvas>
    </div>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue';
import { mdiClose, mdiFitToScreenOutline, mdiMapOutline, mdiOpenInNew } from '@mdi/js';
import './mapUi.css';
import * as L from 'leaflet';
import TransactionMapCanvas from './TransactionMapCanvas.vue';
import { useI18n } from '@/locales/helpers.ts';
import type { Coordinate } from '@/core/coordinate.ts';
import { TransactionType } from '@/core/transaction.ts';
import type { Transaction } from '@/models/transaction.ts';
import { openLocationInMaps } from '@/lib/map/external.ts';
import { groupPins, hasMapLocation } from '@/lib/map/transactionPins.ts';
import { TRANSACTION_MAP_KEY } from '@/lib/map/transactionTiles.ts';

const props = defineProps<{
    mobile?: boolean;
    transactions: Transaction[];
    getAmount: (item: Transaction) => string;
    getDate: (item: Transaction) => string;
    getTime: (item: Transaction) => string;
}>();
const emit = defineEmits<{ show: [item: Transaction] }>();
const { tt } = useI18n();
const openFailed = ref(false);
const rowCount = ref(50);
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
    openFailed.value = false;
    try {
        await openLocationInMaps(location);
    } catch {
        openFailed.value = true;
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
    rowCount.value = 50;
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
    markers.clearLayers().addTo(map);
    drawPins();
    map.on('zoomend', drawPins);
    map.on('click', () => selected.value = []);
}

watch(() => props.transactions, () => {
    selected.value = [];
    if (locations.value.length && map) fitAll();
});
watch(() => locations.value.map(item => props.getAmount(item)), drawPins);
</script>

<style scoped>
.map-toolbar, .details-heading, .item, .item-summary {
    display: flex;
    align-items: center;
    gap: 8px;
}
.map-toolbar {
    flex-wrap: wrap;
    margin-bottom: 10px;
}
.map-toolbar .map-button { min-height: 30px; font-size: 13px; }
.mobile .map-toolbar { gap: 5px; font-size: 13px; }
.mobile .map-toolbar .map-button { padding-inline: 8px; min-height: 40px; }
.fit-all { margin-inline-start: auto; }
.map-settings {
    max-width: 580px;
    margin: 0 0 12px auto;
    border: 1px solid var(--map-line);
    border-radius: 10px;
    padding: 14px;
}
.map-settings .map-toolbar { margin: 12px 0 0; justify-content: flex-end; }
.map-settings p { margin: 8px 0 12px; }
.empty-map {
    display: flex;
    height: 100%;
    gap: 12px;
    align-items: center;
    flex-direction: column;
    justify-content: center;
    padding: 24px;
    text-align: center;
}
.map-details {
    position: absolute;
    inset-block-start: 12px;
    inset-inline-end: 12px;
    width: min(360px, 90%);
    display: flex;
    flex-direction: column;
    max-height: calc(100% - 24px);
    background: var(--map-surface);
    border-radius: 12px;
    box-shadow: 0 3px 15px #0004;
    overflow: hidden;
}
.mobile .map-details {
    inset: auto 6px 6px;
    width: auto;
    max-height: 65%;
}
.details-heading { padding: 6px 8px 6px 14px; }
.details-heading strong { margin-inline-end: auto; }
.map-rows { overflow: auto; overscroll-behavior: contain; max-height: 352px; }
.item {
    padding-inline-end: 8px;
    border-top: 1px solid var(--map-line);
}
.map-row {
    flex: 1;
    min-width: 0;
    padding: 12px 14px;
    text-align: start;
    white-space: nowrap;
}
.map-row:hover { background: var(--map-hover); }
.map-row > span, .item-summary strong, .map-row small {
    overflow: hidden;
    text-overflow: ellipsis;
}
.map-row > span:not(.item-summary), .map-row small { display: block; }
.map-row small { opacity: .75; margin-top: 4px; }
.item-summary { justify-content: space-between; }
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
