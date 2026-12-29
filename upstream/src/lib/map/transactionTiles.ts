import { tileLayer, type Map as LeafletMap } from 'leaflet';

const GOOGLE_TILES = 'https://tile.googleapis.com';
export const TRANSACTION_MAP_KEY = 'ezbookkeeping.googleMapTilesKey';

// Fetch imagery only. Pin labels, transaction details and the ledger connection
// stay in the app, outside the requests to the tile provider.
export async function addTransactionTiles(map: LeafletMap, key: string, signal: AbortSignal,
                                          onCopyright: (text: string) => void, onError: () => void): Promise<void> {
    let url = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
    if (key) {
        const locale = new Intl.Locale(navigator.language).maximize();
        const response = await fetch(`${GOOGLE_TILES}/v1/createSession?key=${encodeURIComponent(key)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mapType: 'roadmap', language: locale.language, region: locale.region }),
            signal
        });
        if (!response.ok) throw new Error('Could not start Google Maps session');
        const { session } = await response.json();
        if (signal.aborted) return;
        if (!session) throw new Error('Missing Google Maps session');
        const params = new URLSearchParams({ key, session });
        url = `${GOOGLE_TILES}/v1/2dtiles/{z}/{x}/{y}?${params}`;

        // Google supplies attribution for the current viewport, not a static credit.
        let pending: AbortController | undefined;
        const updateCopyright = async () => {
            pending?.abort();
            pending = new AbortController();
            const requestSignal = pending.signal;
            const bounds = map.getBounds();
            const wholeWorld = bounds.getEast() - bounds.getWest() >= 360;
            const viewport = new URLSearchParams(params);
            viewport.set('zoom', String(map.getZoom()));
            viewport.set('north', String(Math.min(bounds.getNorth(), 89.999999)));
            viewport.set('south', String(Math.max(bounds.getSouth(), -89.999999)));
            viewport.set('west', String(wholeWorld ? -179.999999 : bounds.getSouthWest().wrap().lng));
            viewport.set('east', String(wholeWorld ? 179.999999 : bounds.getNorthEast().wrap().lng));
            try {
                const result = await fetch(`${GOOGLE_TILES}/tile/v1/viewport?${viewport}`, { signal: requestSignal });
                if (!result.ok) throw new Error('Missing map credits');
                const { copyright } = await result.json();
                if (typeof copyright !== 'string') throw new Error('Missing map credits');
                if (!requestSignal.aborted) onCopyright(copyright);
            } catch {
                if (!requestSignal.aborted) onError();
            }
        };
        map.on('moveend', updateCopyright);
        signal.addEventListener('abort', () => {
            pending?.abort();
            map.off('moveend', updateCopyright);
        }, { once: true });
        void updateCopyright();
    }

    const tiles = tileLayer(url, { maxZoom: 19, noWrap: true });
    tiles.once('tileerror', onError);
    tiles.addTo(map);
    signal.addEventListener('abort', () => tiles.remove(), { once: true });
}
