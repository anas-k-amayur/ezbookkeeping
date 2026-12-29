import { describe, expect, it } from 'vitest';

import { groupPins, hasMapLocation } from '@/lib/map/transactionPins.ts';

describe('transaction map', () => {
    it('accepts either axis at zero but excludes absent, placeholder and invalid coordinates', () => {
        expect(hasMapLocation({ latitude: 0, longitude: 12 })).toBe(true);
        expect(hasMapLocation({ latitude: -20, longitude: 0 })).toBe(true);
        expect(hasMapLocation()).toBe(false);
        expect(hasMapLocation({ latitude: 0, longitude: 0 })).toBe(false);
        expect(hasMapLocation({ latitude: 42, longitude: Infinity })).toBe(false);
        expect(hasMapLocation({ latitude: NaN, longitude: 3 })).toBe(false);
        expect(hasMapLocation({ latitude: -91, longitude: 12 })).toBe(false);
        expect(hasMapLocation({ latitude: 12, longitude: 181 })).toBe(false);
    });

    it('retains every transaction when labels overlap across grid lines', () => {
        const items = [{ x: 127, y: 43 }, { x: 129, y: 45 }, { x: 127, y: 43 }, { x: 360, y: 20 }];
        const pins = groupPins(items, point => point);
        expect(pins.map(pin => pin.items)).toEqual([items.slice(0, 3), items.slice(3)]);
    });

    it('separates nearby pins on zoom and keeps identical coordinates together', () => {
        const items = [1, 2, 1];
        expect(groupPins(items, x => ({ x, y: 0 }))).toHaveLength(1);
        expect(groupPins(items, x => ({ x: x * 256, y: 0 })).map(pin => pin.items)).toEqual([[1, 1], [2]]);
    });
});
