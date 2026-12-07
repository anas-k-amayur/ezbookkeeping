import { afterEach, describe, expect, it, vi } from 'vitest';
import { prepareLedgerReceipt } from '@/lib/receiptPictures.ts';

const soi = [0xff, 0xd8];
const jfif = [0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0];
const frame = [0xff, 0xc0, 0, 11, 8, 0, 2, 0, 1, 1, 1, 0x11, 0];
const scan = [0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 0x5e, 0xff, 0, 0x38];
const eoi = [0xff, 0xd9];
const pixels = [...soi, ...jfif, ...frame, ...scan, ...eoi];

function jpeg(bytes: number[]): Blob {
    return new Blob([Uint8Array.from(bytes)], { type: 'image/jpeg' });
}

describe('receipt picture normalization', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('preserves oriented image pixels and strips embedded metadata from the canvas encoder', async () => {
        const exif = [0xff, 0xe1, 0, 8, 69, 120, 105, 102, 0, 0];
        const icc = [0xff, 0xe2, 0, 5, 73, 67, 67];
        const comment = [0xff, 0xfe, 0, 5, 111, 108, 100];
        const encoded = jpeg([...soi, ...jfif, ...exif, ...icc, ...frame, ...scan, ...comment, ...eoi]);
        const image = { width: 900, height: 3000, close: vi.fn() };
        const drawImage = vi.fn();
        const decode = vi.fn().mockResolvedValue(image);
        vi.stubGlobal('createImageBitmap', decode);
        vi.stubGlobal('document', { createElement: () => ({
            getContext: () => ({ fillRect: vi.fn(), drawImage }),
            toBlob: (callback: (blob: Blob) => void) => callback(encoded)
        }) });

        const source = jpeg(pixels);
        const photo = await prepareLedgerReceipt(source);

        expect(decode).toHaveBeenCalledWith(source, { imageOrientation: 'from-image' });
        expect(drawImage).toHaveBeenCalledWith(image, 0, 0, 720, 2400);
        expect(photo.type).toBe('image/jpeg');
        expect([...new Uint8Array(await photo.arrayBuffer())]).toEqual(pixels);
        expect(image.close).toHaveBeenCalledOnce();
    });

    it('validates the byte format and rejects an oversized PNG before decoding', async () => {
        const decode = vi.fn();
        vi.stubGlobal('createImageBitmap', decode);
        const pngHeader = Uint8Array.from([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
            0, 0, 0, 13, 73, 72, 68, 82,
            0, 0, 0x20, 0, 0, 0, 0x20, 0,
            8, 2, 0, 0, 0, 0, 0, 0, 0
        ]);
        await expect(prepareLedgerReceipt(new Blob([pngHeader], { type: 'image/jpeg' }))).rejects.toThrow('32 megapixels');
        expect(decode).not.toHaveBeenCalled();
    });

    it('rejects animated WebP before decoding', async () => {
        const decode = vi.fn();
        vi.stubGlobal('createImageBitmap', decode);
        const webp = Uint8Array.from([
            82, 73, 70, 70, 22, 0, 0, 0, 87, 69, 66, 80,
            86, 80, 56, 88, 10, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0
        ]);
        await expect(prepareLedgerReceipt(new Blob([webp]))).rejects.toThrow('static WebP');
        expect(decode).not.toHaveBeenCalled();
    });
});
