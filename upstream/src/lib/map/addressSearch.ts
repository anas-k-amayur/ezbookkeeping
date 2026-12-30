import type { Coordinate } from '@/core/coordinate.ts';
import { hasMapLocation } from './transactionPins.ts';

export interface AddressResult {
    title: string;
    description: string;
    location: Coordinate;
}

interface PhotonFeature {
    geometry?: { type?: string; coordinates?: number[] };
    properties?: Record<string, unknown>;
}

export async function searchAddresses(query: string, signal: AbortSignal): Promise<AddressResult[]> {
    const params = new URLSearchParams({ q: query.trim(), limit: '6' });
    const response = await fetch(`https://photon.komoot.io/api/?${params}`, {
        credentials: 'omit', referrerPolicy: 'no-referrer', signal
    });
    if (!response.ok) throw new Error('Address search failed');
    const data: { features: PhotonFeature[] } = await response.json();
    if (!Array.isArray(data?.features)) throw new Error('Invalid address response');

    const results: AddressResult[] = [];
    for (const feature of data.features) {
        if (feature?.geometry?.type !== 'Point' || !Array.isArray(feature.geometry.coordinates)) continue;
        // GeoJSON places longitude first, while transaction coordinates start with latitude.
        const [longitude, latitude] = feature.geometry.coordinates;
        if (latitude === undefined || longitude === undefined) continue;
        const location = { latitude, longitude };
        if (!hasMapLocation(location)) continue;

        const field = (name: string) => {
            const value = feature.properties?.[name];
            return typeof value === 'string' ? value.trim() : '';
        };
        const street = [field('housenumber'), field('street')].filter(Boolean).join(' ');
        const parts = [field('name'), street, field('locality'), field('district'), field('city'),
            field('county'), field('state'), field('postcode'), field('country')];
        const [title, ...details] = new Set(parts.filter(Boolean));
        if (title) results.push({ title, description: details.join(', '), location });
    }
    return results;
}
