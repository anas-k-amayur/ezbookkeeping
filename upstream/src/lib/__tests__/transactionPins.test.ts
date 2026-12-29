import { describe, expect, it } from 'vitest';

import { getNormalizedCoordinate } from '@/core/coordinate.ts';
import { groupPins, hasMapLocation, parseCoordinates } from '@/lib/map/transactionPins.ts';

describe('pasted transaction coordinates', () => {
    it('preserves the exact pasted longitude during display and save', () => {
        const location = parseCoordinates('10.0357, 76.2691')!;
        expect(getNormalizedCoordinate(location)).toEqual({ latitude: 10.0357, longitude: 76.2691 });
        expect(getNormalizedCoordinate({ latitude: 0, longitude: 190 }).longitude).toBe(-170);
    });

    it.each(['9.9675, 76.2425', ' (9.9675,76.2425) ', '9.9675° 76.2425°', '9.9675; +76.2425', '9.9675\t76.2425'])('reads latitude first from %s', text => {
        expect(parseCoordinates(text)).toEqual({ latitude: 9.9675, longitude: 76.2425 });
    });

    it('supports negative values, either axis at zero, and the bounds', () => {
        expect(parseCoordinates('−33.8, -70.6')).toEqual({ latitude: -33.8, longitude: -70.6 });
        expect(parseCoordinates('0,180')).toEqual({ latitude: 0, longitude: 180 });
        expect(parseCoordinates('-90,0')).toEqual({ latitude: -90, longitude: 0 });
    });

    it.each(['', '0,0', '91,2', '1,-181', '1', '1,', ',1', '1,,2', '1,2,3', 'NaN,1', '(.1,2', '1,2x', '4e2,5'])('rejects %s', text => {
        expect(parseCoordinates(text)).toBeUndefined();
    });
});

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
