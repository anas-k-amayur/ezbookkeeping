export interface LedgerReceiptInfo {
    readonly id: string;
    readonly name?: string;
}

export interface LedgerReceiptChanges {
    readonly add: readonly { readonly id: string; readonly photo: Blob }[];
    readonly remove: readonly string[];
}

export const MAX_LEDGER_RECEIPTS = 5;

const MAX_SOURCE_BYTES = 20 * 1024 * 1024;
const MAX_SOURCE_PIXELS = 32_000_000;
const MAX_UPLOAD_BYTES = 1024 * 1024;
const MAX_LONG_EDGE = 2400;

type Dimensions = { width: number; height: number };

function chunkName(data: DataView, offset: number): string {
    return String.fromCharCode(data.getUint8(offset), data.getUint8(offset + 1), data.getUint8(offset + 2), data.getUint8(offset + 3));
}

function jpegDimensions(data: DataView): Dimensions | undefined {
    let offset = 2;
    while (offset + 4 <= data.byteLength && data.getUint8(offset) === 0xff) {
        do {
            offset++;
        } while (offset < data.byteLength && data.getUint8(offset) === 0xff);

        if (offset + 3 > data.byteLength) {
            break;
        }
        const marker = data.getUint8(offset++);
        const length = data.getUint16(offset);
        if (marker === 0xda || marker === 0xd9 || length < 2 || offset + length > data.byteLength) {
            break;
        }
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && length >= 7) {
            return { width: data.getUint16(offset + 5), height: data.getUint16(offset + 3) };
        }
        offset += length;
    }
    return undefined;
}

function webpDimensions(data: DataView): Dimensions | undefined {
    const end = data.getUint32(4, true) + 8;
    if (end > data.byteLength) {
        return;
    }
    let dimensions: Dimensions | undefined;
    for (let offset = 12; offset + 8 <= end;) {
        const chunk = chunkName(data, offset);
        const size = data.getUint32(offset + 4, true);
        const payload = offset + 8;
        if (payload + size > end || chunk === 'ANIM' || chunk === 'ANMF') {
            return;
        }
        if (chunk === 'VP8X' && size >= 10) {
            if (data.getUint8(payload) & 0x02) {
                return;
            }
            dimensions = {
                width: 1 + (data.getUint32(payload + 3, true) >>> 8),
                height: 1 + (data.getUint32(payload + 6, true) >>> 8)
            };
        } else if (!dimensions && chunk === 'VP8L' && size >= 5 && data.getUint8(payload) === 0x2f) {
            const packed = data.getUint32(payload + 1, true);
            dimensions = { width: 1 + (packed & 0x3fff), height: 1 + ((packed >>> 14) & 0x3fff) };
        } else if (!dimensions && chunk === 'VP8 ' && size >= 10 && data.getUint8(payload + 3) === 0x9d &&
            data.getUint8(payload + 4) === 0x01 && data.getUint8(payload + 5) === 0x2a) {
            dimensions = { width: data.getUint16(payload + 6, true) & 0x3fff, height: data.getUint16(payload + 8, true) & 0x3fff };
        }
        offset = payload + size + (size & 1);
    }
    return dimensions;
}

function imageDimensions(data: DataView): Dimensions | undefined {
    if (data.byteLength < 12) {
        return;
    }
    if (data.getUint16(0) === 0xffd8) {
        return jpegDimensions(data);
    }
    if (data.byteLength >= 33 && data.getUint32(0) === 0x89504e47 && data.getUint32(4) === 0x0d0a1a0a &&
        data.getUint32(8) === 13 && chunkName(data, 12) === 'IHDR') {
        return { width: data.getUint32(16), height: data.getUint32(20) };
    }
    if (chunkName(data, 0) === 'RIFF' && chunkName(data, 8) === 'WEBP') {
        return webpDimensions(data);
    }
    return undefined;
}

async function stripJpegMetadata(encoded: Blob): Promise<Blob | null> {
    const bytes = new Uint8Array(await encoded.arrayBuffer());
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) {
        return null;
    }

    const data = new DataView(bytes.buffer);
    const parts: Blob[] = [];
    let sliceStart = 0;
    let offset = 2;
    let scanning = false;
    while (offset < bytes.length) {
        const segmentStart = offset;
        if (bytes[offset++] !== 0xff) {
            if (scanning) {
                continue;
            }
            return null;
        }
        while (bytes[offset] === 0xff) {
            offset++;
        }
        const marker = bytes[offset++];
        if (marker === undefined) {
            return null;
        }
        if (scanning && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) {
            continue;
        }
        if (marker === 0xd9) {
            if (offset !== bytes.length) {
                return null;
            }
            if (!parts.length) {
                return encoded;
            }
            parts.push(encoded.slice(sliceStart));
            return new Blob(parts, { type: 'image/jpeg' });
        }
        if (offset + 2 > bytes.length) {
            return null;
        }
        const length = data.getUint16(offset);
        if (length < 2 || offset + length > bytes.length) {
            return null;
        }

        const appSegment = marker >= 0xe0 && marker <= 0xef;
        const jfif = marker === 0xe0 && length === 16 && bytes[offset + 14] === 0 && bytes[offset + 15] === 0 &&
            bytes[offset + 2] === 74 && bytes[offset + 3] === 70 && bytes[offset + 4] === 73 && bytes[offset + 5] === 70 && bytes[offset + 6] === 0;
        if ((appSegment && !jfif) || marker === 0xfe) {
            parts.push(encoded.slice(sliceStart, segmentStart));
            sliceStart = offset + length;
        }
        scanning = marker === 0xda;
        offset += length;
    }
    return null;
}

export async function prepareLedgerReceipt(file: Blob): Promise<Blob> {
    if (!file.size || file.size > MAX_SOURCE_BYTES) {
        throw new Error('Choose a receipt photo no larger than 20 MiB.');
    }
    const dimensions = imageDimensions(new DataView(await file.arrayBuffer()));
    if (!dimensions?.width || !dimensions.height) {
        throw new Error('Choose a JPEG, PNG, or static WebP photo.');
    }
    if (dimensions.width * dimensions.height > MAX_SOURCE_PIXELS) {
        throw new Error('Choose a receipt photo no larger than 32 megapixels.');
    }

    const image = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => {
        throw new Error('The receipt photo could not be opened.');
    });
    const canvas = document.createElement('canvas');
    try {
        if (!image.width || !image.height || image.width * image.height > MAX_SOURCE_PIXELS) {
            throw new Error('Choose a receipt photo no larger than 32 megapixels.');
        }
        const scale = Math.min(1, MAX_LONG_EDGE / Math.max(image.width, image.height));
        canvas.width = Math.max(1, Math.round(image.width * scale));
        canvas.height = Math.max(1, Math.round(image.height * scale));
        const context = canvas.getContext('2d', { alpha: false, colorSpace: 'srgb' });
        if (!context) {
            throw new Error('The receipt photo could not be prepared.');
        }
        context.fillStyle = '#fff';
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        // Re-encode the oriented pixels, then remove metadata inserted by the canvas encoder.
        for (const quality of [0.85, 0.75, 0.65, 0.55, 0.45]) {
            const encoded = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
            if (encoded?.type === 'image/jpeg' && encoded.size > 0) {
                const photo = await stripJpegMetadata(encoded);
                if (photo && photo.size <= MAX_UPLOAD_BYTES) {
                    return photo;
                }
            }
        }
        throw new Error('The receipt photo is too large after compression. Try cropping it or choosing a smaller photo.');
    } finally {
        image.close();
        canvas.width = 0;
        canvas.height = 0;
    }
}
