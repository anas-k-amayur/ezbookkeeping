import type { Coordinate } from '@/core/coordinate.ts';

export async function openLocationInMaps({ latitude, longitude }: Coordinate): Promise<void> {
    if (!Number.isFinite(latitude) || Math.abs(latitude) > 90 || !Number.isFinite(longitude) || Math.abs(longitude) > 180) {
        throw new Error('Invalid geographic location.');
    }

    const nativeWindow = window as Window & {
        Capacitor?: { Plugins?: { LedgerMap?: { open(location: Coordinate): Promise<void> } } };
        __TAURI_INTERNALS__?: { invoke(name: string, args: Coordinate): Promise<void> };
    };
    const location = { latitude, longitude };
    const android = nativeWindow.Capacitor?.Plugins?.LedgerMap;
    if (android) {
        await android.open(location);
        return;
    }

    const windows = nativeWindow.__TAURI_INTERNALS__;
    if (windows) {
        await windows.invoke('ledger_open_map', location);
        return;
    }

    const url = new URL('https://www.google.com/maps/search/?api=1');
    url.searchParams.set('query', `${latitude},${longitude}`);
    window.open(url.href, '_blank', 'noopener,noreferrer');
}
