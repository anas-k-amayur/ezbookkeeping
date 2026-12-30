import { afterEach, describe, expect, it, vi } from 'vitest';
import { searchAddresses } from '@/lib/map/addressSearch.ts';

describe('transaction address search', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('sends just the submitted query and limit and converts longitude-first results', async () => {
        const request = vi.fn().mockResolvedValue(Response.json({ features: [
            { geometry: { type: 'Point', coordinates: [76.338878, 10.039173] },
                properties: { name: 'Corner shop', street: 'Market Road', city: 'Kochi', county: 'Kochi', country: 'India' } },
            { geometry: { type: 'Point', coordinates: [-122.5, 0] }, properties: { housenumber: '20', street: 'High Street' } },
            { geometry: { type: 'Point', coordinates: [0, 0] }, properties: { name: 'Missing location' } },
            { geometry: { type: 'Point', coordinates: [9, 765] }, properties: { name: 'Invalid location' } },
            { geometry: { type: 'Polygon', coordinates: [] } },
            null
        ] }));
        vi.stubGlobal('fetch', request);
        const signal = new AbortController().signal;
        const matches = await searchAddresses('  Coffee & tea  ', signal);
        expect(request).toHaveBeenCalledWith('https://photon.komoot.io/api/?q=Coffee+%26+tea&limit=6',
            { credentials: 'omit', referrerPolicy: 'no-referrer', signal });
        expect(matches).toEqual([
            { title: 'Corner shop', description: 'Market Road, Kochi, India', location: { latitude: 10.039173, longitude: 76.338878 } },
            { title: '20 High Street', description: '', location: { latitude: 0, longitude: -122.5 } }
        ]);
    });

    it('distinguishes no matches from a failed request', async () => {
        const signal = new AbortController().signal;
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ features: [] }))
            .mockResolvedValueOnce(new Response(null, { status: 503 })));
        expect(await searchAddresses('unknown', signal)).toEqual([]);
        await expect(searchAddresses('unknown', signal)).rejects.toThrow();
    });
});
