import type { Coordinate } from '@/core/coordinate.ts';

export function hasMapLocation(location?: Coordinate): location is Coordinate {
    return !!location && Number.isFinite(location.latitude) && Math.abs(location.latitude) <= 90
        && Number.isFinite(location.longitude) && Math.abs(location.longitude) <= 180
        && (location.latitude !== 0 || location.longitude !== 0);
}

interface Pixel {
    x: number;
    y: number;
}

interface Pin<T> extends Pixel {
    items: T[];
}

// Use the first transaction as the anchor. Check neighboring cells too so that
// labels on opposite sides of a grid line don't cover each other.
export function groupPins<T>(items: T[], project: (item: T) => Pixel): Pin<T>[] {
    const width = 128;
    const height = 44;
    const pins: Pin<T>[] = [];
    const cells = new Map<string, Pin<T>>();

    for (const item of items) {
        const { x, y } = project(item);
        const column = Math.floor(x / width);
        const row = Math.floor(y / height);
        let nearby: Pin<T> | undefined;
        for (let i = column - 1; i <= column + 1 && !nearby; i++) {
            for (let j = row - 1; j <= row + 1; j++) {
                const pin = cells.get(`${i},${j}`);
                if (pin && Math.abs(x - pin.x) < width && Math.abs(y - pin.y) < height) {
                    nearby = pin;
                    break;
                }
            }
        }

        if (nearby) {
            nearby.items.push(item);
        } else {
            const pin = { x, y, items: [item] };
            cells.set(`${column},${row}`, pin);
            pins.push(pin);
        }
    }

    return pins;
}
