import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const cache = vi.hoisted(() => ({
    records: new Map<string, { version: string }>(),
    LedgerCacheConflict: class LedgerCacheConflict extends Error {}
}));

vi.mock('../ledgerCache.ts', () => ({
    LedgerCacheConflict: cache.LedgerCacheConflict,
    readLedgerCache: async (deployment: string) => structuredClone(cache.records.get(deployment)),
    writeLedgerCache: async (deployment: string, state: { version: string }, expectedVersion?: string | null) => {
        const version = cache.records.get(deployment)?.version ?? null;
        if (expectedVersion !== undefined && version !== expectedVersion) {
            throw new cache.LedgerCacheConflict();
        }
        cache.records.set(deployment, structuredClone(state));
    }
}));

vi.mock('../userstate.ts', () => ({ clearUserTransactionDraft: vi.fn() }));

type Tables = Record<string, { columns: string[]; rows: string[][] }>;
type Request = Record<string, unknown>;

const deployment = 'test-ledger';
const link = 'test-connection-link';
const mutation = { method: 'POST', path: '/api/v1/transactions/add.json', bodyBase64: '', headers: {} };
const read = { method: 'GET', path: '/api/v1/transactions/list.json', bodyBase64: '', headers: {} };

function table(description = 'Shared transaction'): Tables {
    return { transaction: { columns: ['transaction_id', 'comment'], rows: [['1', description]] } };
}

function result(payload: unknown) {
    return { status: 200, contentType: 'application/json', bodyBase64: btoa(JSON.stringify({ success: true, result: payload })) };
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(accept => { resolve = accept; });
    return { promise, resolve };
}

function createNative(enableAttachments = false) {
    let revision = 4;
    let tables = table();
    let attachments: { id: string; transactionId: string; mimeType: string; size: number }[] = [];
    const staged = new Map<string, string>();
    const confirmed = new Map<unknown, unknown>();
    const snapshot = () => ({
        ok: true, revision, tables: structuredClone(tables),
        ...(enableAttachments ? {
            attachmentCapabilities: { enabled: true, maxBytes: 1_048_576, maxPictures: 5 },
            attachments: structuredClone(attachments)
        } : {})
    });
    const commits: Request[] = [];
    const write = vi.fn(async (request: Request): Promise<unknown> => {
        if (confirmed.has(request['requestId'])) {
            return confirmed.get(request['requestId']);
        }
        const changes = request['attachmentChanges'] as { link: { uploadId: string; transactionId: string }[]; remove: string[] } | undefined;
        if (changes) {
            attachments = attachments.filter(receipt => !changes.remove.includes(receipt.id));
            for (const { uploadId, transactionId } of changes.link) {
                attachments.push({ id: uploadId, transactionId, mimeType: 'image/jpeg', size: atob(staged.get(uploadId)!).length });
            }
        }
        tables = structuredClone(request['tables'] as Tables);
        const reply = { ok: true, revision: ++revision, result: request['result'] };
        confirmed.set(request['requestId'], reply);
        return reply;
    });
    const request = vi.fn(async ({ request }: { request: Request }) => {
        if (request['action'] === 'commit') {
            commits.push(request);
            return write(request);
        }
        if (request['action'] === 'receipt') {
            return { ok: true, found: false };
        }
        if (request['action'] === 'attachment_upload') {
            const id = request['uploadId'] as string;
            const dataBase64 = request['dataBase64'] as string;
            staged.set(id, dataBase64);
            return { ok: true, id, mimeType: 'image/jpeg', size: atob(dataBase64).length };
        }
        if (request['action'] === 'attachment_preview') {
            const receipt = attachments.find(receipt => receipt.id === request['attachmentId'])!;
            return { ok: true, ...receipt, dataBase64: staged.get(receipt.id) };
        }
        return snapshot();
    });
    const engine = vi.fn(async ({ request }: { request: { tables: Tables; operation?: { method: string; path: string } } }) => {
        const { tables, operation } = request;
        if (operation?.path === '/api/v1/users/profile/get.json') {
            return { result: result({ username: 'ledger' }) };
        }
        if (operation?.method === 'POST') {
            return { tables: table('Local transaction'), result: result(enableAttachments ? { id: '1' } : true) };
        }
        return { result: result(tables['transaction']?.rows[0]?.[1]) };
    });

    return {
        configure: vi.fn(async () => snapshot()),
        status: vi.fn(async () => ({ configured: true, deployment })),
        engine,
        request,
        write,
        commits,
        setRemote(description: string) {
            ++revision;
            tables = table(description);
        }
    };
}

type Native = ReturnType<typeof createNative>;
type Ledger = typeof import('../ledger.ts');

function stubWindow(native: Native): void {
    const storage = new Map<string, string>();
    const localStorage = {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => { storage.set(key, value); },
        removeItem: (key: string) => { storage.delete(key); },
        get length() { return storage.size; },
        key: (index: number) => [...storage.keys()][index] ?? null
    };
    const window = Object.assign(new EventTarget(), {
        Capacitor: { Plugins: { LedgerConnection: native } },
        localStorage,
        setTimeout: globalThis.setTimeout,
        clearTimeout: globalThis.clearTimeout
    });
    vi.stubGlobal('window', window);
    vi.stubGlobal('localStorage', localStorage);
}

async function connect(ledger: Ledger, connectionLink = link): Promise<void> {
    await ledger.connectLedger(connectionLink, vi.fn(), vi.fn());
}

async function readDescription(ledger: Ledger): Promise<string> {
    const response = await ledger.runLedgerOperation(read, false, '');
    const { result } = JSON.parse(atob(response.result.bodyBase64)) as { result: string };
    return result;
}

describe('native ledger background sync', () => {
    let native: Native;

    beforeEach(() => {
        cache.records.clear();
        vi.resetModules();
        vi.useFakeTimers();
        native = createNative();
        stubWindow(native);
    });

    afterEach(() => {
        vi.clearAllTimers();
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it('saves and reads the local ledger while the sheet write is pending', async () => {
        const response = deferred<unknown>();
        native.write.mockReturnValueOnce(response.promise);
        const ledger = await import('../ledger.ts');
        await connect(ledger);

        await expect(ledger.runLedgerOperation(mutation, true, '')).resolves.toMatchObject({ result: { status: 200 } });
        await vi.waitFor(() => expect(native.commits).toHaveLength(1));
        expect(ledger.ledgerPendingSync.value).toBe(true);
        await expect(readDescription(ledger)).resolves.toBe('Local transaction');

        response.resolve({ ok: true, revision: 5, result: result(true) });
        await vi.waitFor(() => expect(ledger.ledgerPendingSync.value).toBe(false));
    });

    it('continues saving locally during a sheet refresh and keeps the newer local state', async () => {
        const ledger = await import('../ledger.ts');
        await connect(ledger);
        await ledger.refreshLedger(false);

        const response = deferred<unknown>();
        native.request.mockReturnValueOnce(response.promise);
        const requestCount = native.request.mock.calls.length;
        void ledger.refreshLedger();
        await vi.waitFor(() => expect(native.request.mock.calls).toHaveLength(requestCount + 1));

        await ledger.runLedgerOperation(mutation, true, '');
        expect(native.commits).toHaveLength(0);
        await expect(readDescription(ledger)).resolves.toBe('Local transaction');

        response.resolve({ ok: true, revision: 4, tables: table() });
        await vi.waitFor(() => expect(native.commits).toHaveLength(1));
        await vi.waitFor(() => expect(ledger.ledgerPendingSync.value).toBe(false));
        await expect(readDescription(ledger)).resolves.toBe('Local transaction');
    });

    it('reopens the local ledger offline and retries the same durable write after restart', async () => {
        native.write.mockRejectedValueOnce(new Error('Offline'));
        const ledger = await import('../ledger.ts');
        await connect(ledger);
        await ledger.runLedgerOperation(mutation, true, '');
        await vi.waitFor(() => expect(ledger.ledgerConnectionError.value).toContain('Offline'));
        expect(native.commits).toHaveLength(1);

        vi.clearAllTimers();
        vi.resetModules();
        const response = deferred<unknown>();
        native.write.mockReturnValueOnce(response.promise);
        const restarted = await import('../ledger.ts');
        await connect(restarted, '');
        await expect(readDescription(restarted)).resolves.toBe('Local transaction');

        void restarted.refreshLedger();
        await vi.waitFor(() => expect(native.commits).toHaveLength(2));
        expect(native.commits[1]).toEqual(native.commits[0]);
        response.resolve({ ok: true, revision: 5, result: result(true) });
        await vi.waitFor(() => expect(restarted.ledgerPendingSync.value).toBe(false));
    });

    it('prevents a second window from overwriting the first window’s local save', async () => {
        const first = await import('../ledger.ts');
        await connect(first);
        await first.refreshLedger(false);

        vi.resetModules();
        const second = await import('../ledger.ts');
        await connect(second, '');
        await second.refreshLedger(false);

        const response = deferred<unknown>();
        native.write.mockReturnValueOnce(response.promise);
        await first.runLedgerOperation(mutation, true, '');
        await vi.waitFor(() => expect(native.commits).toHaveLength(1));

        await expect(second.runLedgerOperation(mutation, true, '')).rejects.toMatchObject({ code: 'local_cache_changed' });
        await expect(readDescription(first)).resolves.toBe('Local transaction');
        await expect(readDescription(second)).resolves.toBe('Shared transaction');
        expect(native.commits).toHaveLength(1);

        response.resolve({ ok: true, revision: 5, result: result(true) });
        await vi.waitFor(() => expect(first.ledgerPendingSync.value).toBe(false));
    });

    it('keeps a conflicting save on the device and waits for explicit conflict resolution', async () => {
        native.write.mockResolvedValueOnce({ ok: false, code: 'conflict', message: 'Revision changed' });
        const ledger = await import('../ledger.ts');
        await connect(ledger);
        native.setRemote('Other device transaction');

        await ledger.runLedgerOperation(mutation, true, '');
        await vi.waitFor(() => expect(ledger.ledgerSyncBlocked.value).toBe(true));
        expect(ledger.ledgerPendingSync.value).toBe(true);
        await expect(readDescription(ledger)).resolves.toBe('Local transaction');

        await ledger.refreshLedger();
        expect(native.commits).toHaveLength(1);
        await expect(readDescription(ledger)).resolves.toBe('Local transaction');

        await ledger.useSpreadsheetLedger();
        expect(native.commits).toHaveLength(1);
        expect(ledger.ledgerSyncBlocked.value).toBe(false);
        expect(ledger.ledgerPendingSync.value).toBe(false);
        await expect(readDescription(ledger)).resolves.toBe('Other device transaction');
        const archive = [...cache.records].find(([key]) => key.startsWith('recovery:'))?.[1];
        expect(archive).toMatchObject({ snapshot: { tables: table('Local transaction') } });
    });
});

describe('transaction receipt saves', () => {
    let native: Native;
    const receiptId = '411dc1dc-2b98-4c94-b351-59ba604324b0';
    const photoBytes = new Uint8Array([255, 216, 255, 224, 1, 2, 255, 217]);
    const receiptChanges = { add: [{ id: receiptId, photo: new Blob([photoBytes], { type: 'image/jpeg' }) }], remove: [] };

    beforeEach(() => {
        cache.records.clear();
        vi.resetModules();
        vi.useFakeTimers();
        native = createNative(true);
        stubWindow(native);
    });

    afterEach(() => {
        vi.clearAllTimers();
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    function requests(action: string): Request[] {
        return native.request.mock.calls.map(([args]) => args.request).filter(request => request['action'] === action);
    }

    it('links staged bytes in the transaction commit and downloads them only on preview', async () => {
        const ledger = await import('../ledger.ts');
        await connect(ledger);
        await ledger.refreshLedger(false);

        await ledger.runLedgerOperation(mutation, true, '4', receiptChanges);
        await ledger.refreshLedger(false);
        expect(requests('attachment_upload')).toHaveLength(1);
        expect(native.commits).toHaveLength(1);
        expect(native.commits[0]).toMatchObject({
            revision: 4,
            tables: table('Local transaction'),
            attachmentChanges: { link: [{ uploadId: receiptId, transactionId: '1' }], remove: [] }
        });
        expect(JSON.stringify(cache.records.get(deployment))).not.toContain(requests('attachment_upload')[0]?.['dataBase64']);
        expect(JSON.stringify(native.commits[0])).not.toContain('dataBase64');
        expect(ledger.ledgerReceiptsForTransaction('1')).toMatchObject([{ id: receiptId }]);
        expect(requests('attachment_preview')).toHaveLength(0);

        const photo = await ledger.readLedgerReceipt(receiptId);
        expect(photo.type).toBe('image/jpeg');
        expect(new Uint8Array(await photo.arrayBuffer())).toEqual(photoBytes);
        expect(requests('attachment_preview')).toEqual([{ action: 'attachment_preview', attachmentId: receiptId }]);
    });

    it('replays the same commit after a restart without staging the photo again', async () => {
        const ledger = await import('../ledger.ts');
        await connect(ledger);
        await ledger.refreshLedger(false);
        const commit = native.write.getMockImplementation()!;
        native.write.mockImplementationOnce(async request => {
            await commit(request);
            throw new Error('Response lost');
        });
        const lostRetry = deferred<unknown>();
        native.write.mockReturnValueOnce(lostRetry.promise);
        await expect(ledger.runLedgerOperation(mutation, true, '4', receiptChanges)).rejects.toThrow('Response lost');
        expect(ledger.ledgerPendingSync.value).toBe(true);
        expect(JSON.stringify(cache.records.get(deployment))).not.toContain(requests('attachment_upload')[0]?.['dataBase64']);
        await expect(readDescription(ledger)).resolves.toBe('Shared transaction');
        await vi.waitFor(() => expect(native.commits).toHaveLength(2));

        vi.clearAllTimers();
        vi.resetModules();
        const restarted = await import('../ledger.ts');
        await connect(restarted, '');
        await restarted.refreshLedger(false);
        expect(native.commits).toHaveLength(3);
        expect(native.commits.every(request => JSON.stringify(request) === JSON.stringify(native.commits[0]))).toBe(true);
        await expect(readDescription(restarted)).resolves.toBe('Local transaction');
        expect(restarted.ledgerPendingSync.value).toBe(false);
        await expect(restarted.runLedgerOperation(mutation, true, '4', receiptChanges)).resolves.toMatchObject({ result: { status: 200 } });
        expect(native.commits).toHaveLength(3);
        expect(requests('attachment_upload')).toHaveLength(1);
    });

    it('keeps a conflicting receipt save out of the local ledger and refreshes the newer transaction', async () => {
        const ledger = await import('../ledger.ts');
        await connect(ledger);
        await ledger.refreshLedger(false);
        native.setRemote('Other device transaction');
        native.write.mockResolvedValueOnce({ ok: false, code: 'conflict', message: 'Revision changed' });

        await expect(ledger.runLedgerOperation(mutation, true, '4', receiptChanges)).rejects.toMatchObject({ code: 'conflict' });
        await ledger.refreshLedger(false);
        expect(ledger.ledgerPendingSync.value).toBe(false);
        expect(ledger.ledgerReceiptsForTransaction('1')).toEqual([]);
        await expect(readDescription(ledger)).resolves.toBe('Other device transaction');
        await expect(ledger.readLedgerReceipt(receiptId)).rejects.toMatchObject({ status: 404 });
        expect(requests('attachment_preview')).toHaveLength(0);
    });
});
