import { computed, onMounted, onUnmounted, ref } from 'vue';

import type { ApiResponse } from '@/core/api.ts';
import type { TransactionCategoryCreateBatchRequest } from '@/models/transaction_category.ts';
import type { UserProfileResponse } from '@/models/user.ts';
import { MAX_LEDGER_RECEIPTS, type LedgerReceiptChanges, type LedgerReceiptInfo } from './receiptPictures.ts';
import { clearUserTransactionDraft } from './userstate.ts';

import { LedgerCacheConflict, readLedgerCache, writeLedgerCache } from './ledgerCache.ts';

type Tables = Record<string, { columns: string[]; rows: unknown[][] }>;
type AttachedReceipt = LedgerReceiptInfo & { transactionId: string; mimeType: string; size: number };
type ReceiptCapabilities = { enabled: boolean; maxBytes: number; maxPictures: number };
type ScriptSnapshot = { revision?: number; tables?: Tables; serverTime?: number; attachmentCapabilities?: ReceiptCapabilities; attachments?: AttachedReceipt[] };
type Snapshot = { revision: number; tables: Tables; attachmentCapabilities?: ReceiptCapabilities; attachments?: AttachedReceipt[] };
type EngineOperation = { method: string; path: string; bodyBase64: string; headers: Record<string, string> };
type EngineResult = { status: number; bodyBase64: string; contentType: string; disposition?: string };
type EngineResponse = { tables?: Tables; result?: EngineResult; error?: string };
type ConnectionStatus = { configured: boolean; deployment?: string };
type ScriptResponse =
    | ({ ok: true; found?: boolean; result?: EngineResult; id?: string; mimeType?: string; size?: number; dataBase64?: string } & ScriptSnapshot)
    | { ok: false; code: string; message: string };

interface NativeConnection {
    status(): Promise<ConnectionStatus>;
    configure(args: { link: string }): Promise<ScriptResponse>;
    request(args: { request: Record<string, unknown>; deployment: string }): Promise<ScriptResponse>;
    engine(args: { request: { tables: Tables; operation?: EngineOperation } }): Promise<EngineResponse>;
}

interface CommitKey {
    requestId: string;
    fingerprint: string;
    revision: number;
}

interface Upload extends CommitKey {
    tables: Tables;
    generated: boolean;
}

interface ReceiptSave extends CommitKey {
    tables: Tables;
    result: EngineResult;
    attachments: AttachedReceipt[];
    attachmentChanges: { link: { uploadId: string; transactionId: string }[]; remove: string[] };
}

interface CachedLedger {
    version: string;
    confirmedRevision: number;
    snapshot: Snapshot;
    dirty: false | 'generated' | 'user';
    upload?: Upload;
    receiptSave?: ReceiptSave;
    lastReceiptSave?: { fingerprint: string; result: EngineResult };
    blocked?: string;
}

export class LedgerError extends Error {
    constructor(message: string, readonly status: number, readonly code = '') {
        super(message);
    }
}

export const ledgerConnected = ref(false);
export const showSheetConnection = ref(false);
export const ledgerConnectionError = ref('');
export const ledgerRefreshing = ref(false);
export const ledgerPendingSync = ref(false);
export const ledgerSyncBlocked = ref(false);
export const ledgerReceiptsAvailable = ref(false);
export const ledgerReceiptConnectionEpoch = ref(0);
const receiptMetadata = ref<AttachedReceipt[]>([]);
const receiptsByTransaction = computed(() => {
    const byTransaction = new Map<string, AttachedReceipt[]>();
    for (const receipt of receiptMetadata.value) {
        const receipts = byTransaction.get(receipt.transactionId);
        if (receipts) {
            receipts.push(receipt);
        } else {
            byTransaction.set(receipt.transactionId, [receipt]);
        }
    }
    return byTransaction;
});

const revisions = new Map<string, string>();
const refreshEvent = 'ledger-refresh';
const syncEvent = 'ledger-synced';
const schedulePath = '/api/v1/internal/ledger/schedule.json';
const syncResult = { status: 200, bodyBase64: btoa('{"success":true,"result":true}'), contentType: 'application/json' };
const legacyRequests = new Set<Promise<unknown>>();
const receiptRequests = new Set<Promise<unknown>>();
let ledger: CachedLedger | undefined;
let deployment = '';
let currentRevision = '';
let workQueue = Promise.resolve();
let networkTask: Promise<void> | undefined;
let changingConnection = false;
let syncPaused = false;
let refreshRequested = false;
let retryTimer: number | undefined;
let retryDelay = 3000;
let lastResumeRefresh = 0;
let lastScheduleWindow = -1;

function nativeConnection(): NativeConnection {
    const nativeWindow = window as Window & {
        Capacitor?: { Plugins?: { LedgerConnection?: NativeConnection } };
        __TAURI_INTERNALS__?: { invoke<T>(name: string, args?: object): Promise<T> };
    };
    const android = nativeWindow.Capacitor?.Plugins?.LedgerConnection;
    if (android) {
        return android;
    }

    const windows = nativeWindow.__TAURI_INTERNALS__;
    if (windows) {
        return {
            status: () => windows.invoke('ledger_status'),
            configure: args => windows.invoke('ledger_configure', args),
            request: args => windows.invoke('ledger_request', args),
            engine: args => windows.invoke('ledger_engine', args)
        };
    }

    throw new LedgerError('Open the installed ezBookkeeping app to connect to the ledger.', 503);
}

function serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = workQueue.then(work);
    workQueue = next.then(() => undefined, () => undefined);
    return next;
}

function nativeError(error: unknown, fallback: string): string {
    if (error instanceof Error) {
        return error.message || fallback;
    }
    if (typeof error === 'string') {
        return error || fallback;
    }
    if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
        return error.message || fallback;
    }
    return fallback;
}

function readScriptResponse(reply: ScriptResponse): Extract<ScriptResponse, { ok: true }> {
    if (reply.ok) {
        return reply;
    }

    switch (reply.code) {
        case 'unauthorized':
            throw new LedgerError('The connection link is invalid or has been revoked. Ask the spreadsheet owner for the current link.', 401, reply.code);
        case 'conflict':
            throw new LedgerError('Google Sheets has newer changes. This device still holds your unsynced edits.', 409, reply.code);
        case 'request_id_reused':
            throw new LedgerError('Google Sheets rejected the save identifier. This device still holds your unsynced edits.', 409, reply.code);
        case 'request_too_large':
            throw new LedgerError('The ledger exceeds the Google Sheets sync size limit. This device still holds your unsynced edits.', 413, reply.code);
        case 'invalid_request':
        case 'attachment_invalid':
            throw new LedgerError(reply.message || 'The spreadsheet rejected this request.', 400, reply.code);
        case 'attachment_not_found':
            throw new LedgerError(reply.message || 'This receipt is unavailable.', 404, reply.code);
        default:
            throw new LedgerError(reply.message || 'The spreadsheet is temporarily unavailable. Try again.', 503, reply.code);
    }
}

async function script(request: Record<string, unknown>): Promise<Extract<ScriptResponse, { ok: true }>> {
    let reply: ScriptResponse;
    try {
        reply = await nativeConnection().request({ request, deployment });
    } catch (error) {
        throw new LedgerError(nativeError(error, 'Could not reach the spreadsheet. Try again.'), 503);
    }
    return readScriptResponse(reply);
}

function remoteSnapshot(reply: ScriptSnapshot): Snapshot {
    if (typeof reply.revision !== 'number' || !Number.isSafeInteger(reply.revision) || reply.revision < 0 ||
        !reply.tables || typeof reply.tables !== 'object' || Array.isArray(reply.tables)) {
        throw new LedgerError('The spreadsheet returned an invalid ledger. Ask the owner to check the setup.', 503);
    }
    return {
        revision: reply.revision, tables: reply.tables,
        attachmentCapabilities: reply.attachmentCapabilities,
        attachments: reply.attachments
    };
}

function publishLedger(next: CachedLedger): void {
    ledger = next;
    observeLedgerRevision(String(next.snapshot.revision));
    ledgerPendingSync.value = !!next.dirty || !!next.upload || !!next.receiptSave;
    ledgerSyncBlocked.value = !!next.blocked;
    ledgerReceiptsAvailable.value = next.snapshot.attachmentCapabilities?.enabled === true;
    receiptMetadata.value = next.snapshot.attachments ?? [];
    if (next.blocked) {
        ledgerConnectionError.value = next.blocked;
    }
}

async function saveLedger(next: Omit<CachedLedger, 'version'>): Promise<void> {
    const saved = { ...next, version: crypto.randomUUID() };
    try {
        await writeLedgerCache(deployment, saved, ledger?.version ?? null);
    } catch (error) {
        if (error instanceof LedgerCacheConflict) {
            throw new LedgerError('Another app window changed the local ledger. Close the other window and reopen this one.', 409, 'local_cache_changed');
        }
        throw new LedgerError('The app could not save the local ledger. Free up device storage and try again.', 503);
    }
    publishLedger(saved);
}

function cachedLedger(): CachedLedger {
    if (!ledger) {
        throw new LedgerError('Connect to the spreadsheet to download the ledger to this device.', 503);
    }
    return ledger;
}

export function ledgerRevision(resource?: string, id?: string): string {
    return (id && revisions.get(`${resource}/${id}`)) || (resource && revisions.get(resource)) || currentRevision;
}

export function observeLedgerRevision(revision: string, resource?: string, id?: string): void {
    if (!/^\d+$/.test(revision)) {
        return;
    }
    if (!currentRevision || BigInt(revision) >= BigInt(currentRevision)) {
        currentRevision = revision;
    }
    if (resource) {
        const key = id ? `${resource}/${id}` : resource;
        const previous = revisions.get(key);
        if (!previous || BigInt(revision) >= BigInt(previous)) {
            revisions.set(key, revision);
        }
    }
}

export function connectionStatus(): Promise<ConnectionStatus> {
    return nativeConnection().status();
}

export function ledgerReceiptsForTransaction(transactionId: string): readonly LedgerReceiptInfo[] {
    return receiptsByTransaction.value.get(transactionId) ?? [];
}

export async function readLedgerReceipt(receiptId: string): Promise<Blob> {
    if (changingConnection || !ledgerReceiptsAvailable.value || !receiptMetadata.value.some(receipt => receipt.id === receiptId)) {
        throw new LedgerError('This receipt is unavailable.', 404);
    }
    const epoch = ledgerReceiptConnectionEpoch.value;
    const request = script({ action: 'attachment_preview', attachmentId: receiptId });
    receiptRequests.add(request);
    try {
        const reply = await request;
        if (epoch !== ledgerReceiptConnectionEpoch.value || reply.id !== receiptId ||
            reply.mimeType !== 'image/jpeg' || !reply.dataBase64 || reply.dataBase64.length > 1_398_104) {
            throw new LedgerError('This receipt is unavailable.', 404);
        }
        const bytes = decodeEngineBytes(reply.dataBase64);
        if (bytes.length > 1_048_576 || !bytes.length || reply.size !== bytes.length) {
            throw new LedgerError('The spreadsheet returned an invalid receipt image.', 503);
        }
        return new Blob([bytes], { type: reply.mimeType });
    } finally {
        receiptRequests.delete(request);
    }
}

async function runEngine(tables: Tables, operation?: EngineOperation): Promise<EngineResponse> {
    try {
        const reply = await nativeConnection().engine({ request: { tables, operation } });
        if (!reply.error) {
            return reply;
        }
    } catch {
        // Native diagnostics can contain ledger data. Present an application error instead.
    }
    throw new LedgerError('The app could not process the ledger. Refresh and try again.', 503);
}

export async function connectLedger(link: string, storeProfile: (profile: UserProfileResponse) => void,
                                    getDefaultCategories: () => Promise<TransactionCategoryCreateBatchRequest>): Promise<void> {
    if (changingConnection) {
        throw new LedgerError('The spreadsheet connection is already being changed.', 409);
    }
    changingConnection = true;
    ledgerReceiptConnectionEpoch.value++;
    clearRetry();
    let reloading = false;
    try {
        // A connection change must wait for requests using the previous credentials.
        await Promise.allSettled([networkTask, ...legacyRequests, ...receiptRequests]);
        let verified: Snapshot | undefined;
        if (link.trim()) {
            try {
                verified = remoteSnapshot(readScriptResponse(await nativeConnection().configure({ link: link.trim() })));
            } catch (error) {
                throw new Error(nativeError(error, 'Could not connect to the spreadsheet.'));
            }
        }
        const status = await connectionStatus();
        if (!status.configured || !status.deployment) {
            throw new Error('Enter the connection link from the spreadsheet owner.');
        }
        if (ledgerConnected.value) {
            if (status.deployment !== deployment) {
                clearUserTransactionDraft();
            }
            reloading = true;
            history.replaceState(null, '', location.pathname + location.search + '#/');
            location.reload();
            return;
        }
        deployment = status.deployment;
        ledger = undefined;
        currentRevision = '';
        revisions.clear();
        const stored = await readLedgerCache<CachedLedger>(deployment);
        if (stored) {
            publishLedger(stored);
        } else {
            const downloaded = verified ?? remoteSnapshot(await script({ action: 'read', includeAttachments: true }));
            await saveLedger({ confirmedRevision: downloaded.revision, snapshot: downloaded, dirty: false });
        }

        const active = cachedLedger().snapshot;
        if (!Object.keys(active.tables).length) {
            const defaults = await getDefaultCategories();
            const initialized = await runMutation({
                method: 'POST',
                path: '/api/v1/transaction/categories/add_batch.json',
                headers: { 'Content-Type': 'application/json' },
                bodyBase64: encodeBase64(JSON.stringify(defaults))
            }, String(active.revision), true);
            if (initialized.result.status !== 200 || !parseEngineJSON<ApiResponse<unknown>>(initialized.result.bodyBase64)?.success) {
                throw new LedgerError('The default categories could not be added. Connect again to retry.', 503);
            }
        }

        const opened = cachedLedger().snapshot;
        const result = await runEngine(opened.tables, {
            method: 'GET',
            path: '/api/v1/users/profile/get.json',
            bodyBase64: '',
            headers: {}
        });
        const profile = parseEngineJSON<ApiResponse<UserProfileResponse>>(result.result?.bodyBase64 || '');
        if (result.result?.status !== 200 || !profile?.success || !profile.result) {
            throw new Error('The ledger could not be opened. Ask the spreadsheet owner to check the setup.');
        }
        storeProfile(profile.result);
        observeLedgerRevision(String(opened.revision), 'users/profile');
        ledgerConnected.value = true;
        showSheetConnection.value = false;
    } finally {
        if (!reloading) {
            changingConnection = false;
            if (ledgerConnected.value) {
                void refreshLedger(false);
            }
        }
    }
}

export function decodeEngineBytes(base64: string): Uint8Array<ArrayBuffer> {
    const binary = atob(base64);
    return Uint8Array.from(binary, character => character.charCodeAt(0));
}

export function decodeEngineText(base64: string): string {
    return new TextDecoder().decode(decodeEngineBytes(base64));
}

function parseEngineJSON<T>(base64: string): T | undefined {
    try {
        return JSON.parse(decodeEngineText(base64)) as T;
    } catch {
        return undefined;
    }
}

async function operationFingerprint(operation: EngineOperation): Promise<string> {
    let body: unknown = operation.bodyBase64;
    const decodedBody = parseEngineJSON<unknown>(operation.bodyBase64);
    if (decodedBody && typeof decodedBody === 'object' && !Array.isArray(decodedBody)) {
        // Upstream allocates a new form-session ID after an app restart.
        const { clientSessionId: _clientSessionId, ...intent } = decodedBody as Record<string, unknown>;
        body = intent;
    }
    return hashIntent([operation.method, operation.path, body]);
}

async function hashIntent(intent: unknown): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(intent)));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function encodeBase64(text: string): string {
    return encodeReceiptBytes(new TextEncoder().encode(text));
}

function encodeReceiptBytes(bytes: Uint8Array): string {
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 32768) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
    }
    return btoa(binary);
}

function legacyKey(path: string): string {
    return 'ezbk-pending-commit:' + deployment + ':' + path;
}

function readLegacyCommit(key: string): CommitKey | undefined {
    try {
        const stored = JSON.parse(localStorage.getItem(key) || 'null') as CommitKey | null;
        if (stored && /^[A-Za-z0-9_-]{16,100}$/.test(stored.requestId) &&
            /^[a-f0-9]{64}$/.test(stored.fingerprint) && Number.isSafeInteger(stored.revision)) {
            return stored;
        }
    } catch {
        // New saves use IndexedDB. This lookup only handles an older version's retry references.
    }
    return undefined;
}

async function checkLegacyCommit(operation: EngineOperation, pending: CommitKey, key: string): Promise<EngineResult | undefined> {
    const fingerprint = await operationFingerprint(operation);
    const reply = await script({ action: 'receipt', requestId: pending.requestId, fingerprint: pending.fingerprint });
    if (reply.found && !reply.result) {
        throw new LedgerError('The spreadsheet returned an invalid save receipt. Try again.', 503);
    }
    if (fingerprint !== pending.fingerprint && !reply.found) {
        if (cachedLedger().confirmedRevision > pending.revision) {
            localStorage.removeItem(key);
            throw new LedgerError('The earlier save expired after the ledger changed. Review the latest ledger before saving.', 409, 'conflict');
        }
        throw new LedgerError('Retry the earlier save with its original values before submitting different values.', 428);
    }
    localStorage.removeItem(key);
    if (reply.result) {
        await refreshLedger(false);
        if (fingerprint !== pending.fingerprint) {
            throw new LedgerError('The spreadsheet confirmed the earlier save. Review the refreshed ledger before submitting different values.', 428);
        }
    }
    return reply.result;
}

async function runMutation(operation: EngineOperation, expectedRevision: string, generated = false): Promise<{ revision: number; result: EngineResult }> {
    const active = cachedLedger();
    if (active.receiptSave) {
        throw new LedgerError('The app is still confirming a receipt save. Sync the ledger before saving again.', 409);
    }
    if (expectedRevision && String(active.snapshot.revision) !== expectedRevision) {
        throw new LedgerError('The ledger changed while you were editing. Your values are still in the form. Reopen the latest record before saving your changes.', 409, 'conflict');
    }

    const computed = await runEngine(active.snapshot.tables, operation);
    const result = computed.result ?? (operation.path === schedulePath ? syncResult : undefined);
    if (!result) {
        throw new LedgerError('The app could not prepare the save. Your values are still in the form.', 503);
    }
    if (result.status >= 400 || !computed.tables) {
        return { revision: active.snapshot.revision, result };
    }

    const snapshot = { ...active.snapshot, revision: active.snapshot.revision + 1, tables: computed.tables };
    const dirty = generated && active.dirty !== 'user' ? 'generated' : 'user';
    await saveLedger({ ...active, snapshot, dirty });
    startSync();
    return { revision: snapshot.revision, result };
}

async function confirmReceiptSave(save: ReceiptSave): Promise<{ revision: number; result: EngineResult }> {
    let reply: Extract<ScriptResponse, { ok: true }>;
    try {
        const { attachments: _attachments, ...request } = save;
        reply = await script({ action: 'commit', ...request });
        if (reply.revision !== save.revision + 1 || !reply.result) {
            throw new LedgerError('The spreadsheet returned an invalid receipt save confirmation. Sync will retry.', 503);
        }
    } catch (error) {
        if (error instanceof LedgerError && [400, 404, 409, 413].includes(error.status)) {
            await saveLedger({ ...cachedLedger(), receiptSave: undefined });
            if (error.status === 409) {
                refreshRequested = true;
            }
        }
        throw error;
    }

    const active = cachedLedger();
    const snapshot = { ...active.snapshot, revision: active.snapshot.revision + 1, tables: save.tables, attachments: save.attachments };
    await saveLedger({
        ...active, confirmedRevision: reply.revision, snapshot, receiptSave: undefined,
        lastReceiptSave: { fingerprint: save.fingerprint, result: reply.result }
    });
    ledgerConnectionError.value = '';
    refreshRequested = true;
    announceLedgerUpdate();
    queueReceiptTrash(save.attachmentChanges.remove);
    return { revision: snapshot.revision, result: reply.result };
}

function queueReceiptTrash(attachmentIds: string[]): void {
    if (changingConnection || !attachmentIds.length) {
        return;
    }
    const request = script({ action: 'attachment_cleanup', attachmentIds });
    receiptRequests.add(request);
    // The Sheet keeps the cleanup record when Drive is unavailable or the app closes early.
    void request.catch(() => undefined).finally(() => receiptRequests.delete(request));
}

async function runReceiptMutation(
    operation: EngineOperation, expectedRevision: string, changes: LedgerReceiptChanges
): Promise<{ revision: number; result: EngineResult }> {
    const active = cachedLedger();
    const intent = await operationFingerprint(operation);
    const fingerprint = await hashIntent([intent, changes.add.map(photo => photo.id), changes.remove]);
    if (active.lastReceiptSave?.fingerprint === fingerprint) {
        return { revision: active.snapshot.revision, result: active.lastReceiptSave.result };
    }
    if (active.receiptSave) {
        if (active.receiptSave.fingerprint !== fingerprint) {
            throw new LedgerError('The app is still confirming a receipt save. Sync the ledger before saving something else.', 409);
        }
        return confirmReceiptSave(active.receiptSave);
    }
    if (!ledgerReceiptsAvailable.value || !/\/transactions\/(?:add|modify)\.json$/.test(operation.path)) {
        throw new LedgerError('Receipt attachments are unavailable for this transaction.', 400);
    }
    if (active.dirty || active.upload || active.blocked) {
        throw new LedgerError('Sync your pending ledger changes before saving receipt photos.', 409);
    }
    if (expectedRevision && String(active.snapshot.revision) !== expectedRevision) {
        throw new LedgerError('The ledger changed while you were editing. Reopen the latest record before saving your changes.', 409, 'conflict');
    }
    const computed = await runEngine(active.snapshot.tables, operation);
    const result = computed.result;
    if (!result) {
        throw new LedgerError('The app could not prepare the transaction save.', 503);
    }
    if (result.status >= 400 || !computed.tables) {
        return { revision: active.snapshot.revision, result };
    }
    const transactionId = parseEngineJSON<ApiResponse<{ id: string }>>(result.bodyBase64)?.result?.id;
    if (!transactionId || !/^\d+$/.test(transactionId)) {
        throw new LedgerError('The app could not identify the transaction for these receipt photos.', 503);
    }
    const removed = new Set(changes.remove);
    const currentReceipts = ledgerReceiptsForTransaction(transactionId);
    const limits = active.snapshot.attachmentCapabilities;
    const pictureLimit = Math.min(limits?.maxPictures ?? MAX_LEDGER_RECEIPTS, MAX_LEDGER_RECEIPTS);
    const byteLimit = Math.min(limits?.maxBytes ?? 1_048_576, 1_048_576);
    if (changes.remove.some(id => !currentReceipts.some(receipt => receipt.id === id))) {
        throw new LedgerError('A receipt changed while you were editing. Refresh the transaction and try again.', 409, 'conflict');
    }
    if (currentReceipts.length - removed.size + changes.add.length > pictureLimit) {
        throw new LedgerError(`You can attach up to ${pictureLimit} receipt photos per transaction.`, 400);
    }
    if (new Set(changes.add.map(draft => draft.id)).size !== changes.add.length ||
        changes.add.some(draft => draft.photo.type !== 'image/jpeg' || !draft.photo.size || draft.photo.size > byteLimit)) {
        throw new LedgerError('One or more receipt photos could not be prepared. Choose the affected photos again.', 400);
    }
    const attachments = (active.snapshot.attachments ?? []).filter(receipt => !removed.has(receipt.id));
    const link = [];
    for (const draft of changes.add) {
        const reply = await script({
            action: 'attachment_upload', uploadId: draft.id,
            dataBase64: encodeReceiptBytes(new Uint8Array(await draft.photo.arrayBuffer()))
        });
        if (reply.id !== draft.id || reply.mimeType !== 'image/jpeg' || reply.size !== draft.photo.size) {
            throw new LedgerError('The spreadsheet returned an invalid receipt upload confirmation.', 503);
        }
        link.push({ uploadId: draft.id, transactionId });
        attachments.push({ id: draft.id, transactionId, mimeType: reply.mimeType, size: reply.size });
    }

    const receiptSave: ReceiptSave = {
        requestId: crypto.randomUUID(), fingerprint, revision: active.confirmedRevision,
        tables: computed.tables, result, attachments, attachmentChanges: { link, remove: [...removed] }
    };
    await saveLedger({ ...active, receiptSave });
    return confirmReceiptSave(receiptSave);
}

async function runLocalSchedules(serverTime?: number): Promise<void> {
    const active = cachedLedger().snapshot;
    const scheduleWindow = Math.floor((serverTime ?? Date.now() / 1000) / (15 * 60));
    const templates = active.tables['transaction_template'];
    const typeColumn = templates?.columns.indexOf('template_type') ?? -1;
    if (scheduleWindow === lastScheduleWindow || !templates?.rows.some(row => Number(row[typeColumn]) === 2)) {
        return;
    }

    const headers: Record<string, string> = {};
    if (serverTime) {
        headers['X-Ledger-Server-Time'] = String(serverTime);
    }
    await runMutation({ method: 'POST', path: schedulePath, bodyBase64: '', headers }, String(active.revision), true);
    lastScheduleWindow = scheduleWindow;
}

function announceLedgerUpdate(): void {
    window.dispatchEvent(new Event(syncEvent));
    window.dispatchEvent(new Event(refreshEvent));
}

async function prepareUpload(): Promise<Upload | undefined> {
    const active = cachedLedger();
    if (active.upload || !active.dirty) {
        return active.upload;
    }
    // Freeze the exact payload before sending; later local saves can build on it in parallel.
    const fingerprint = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('');
    const upload: Upload = {
        requestId: crypto.randomUUID(),
        fingerprint,
        revision: active.confirmedRevision,
        tables: active.snapshot.tables,
        generated: active.dirty === 'generated'
    };
    await saveLedger({ ...active, upload, dirty: false });
    return upload;
}

async function uploadLedger(upload: Upload): Promise<void> {
    const { generated, ...request } = upload;
    const confirmedRevision = upload.revision + 1;
    try {
        const reply = await script({ action: 'commit', ...request, result: syncResult });
        if (reply.revision !== confirmedRevision || !reply.result) {
            throw new LedgerError('The spreadsheet returned an invalid save receipt. Sync will retry.', 503);
        }
    } catch (error) {
        if (error instanceof LedgerError && [400, 409, 413].includes(error.status)) {
            // Regenerate automatic changes when no user edit depends on them.
            const newer = error.code === 'conflict' && generated && !cachedLedger().dirty
                ? remoteSnapshot(await script({ action: 'read', includeAttachments: true }))
                : undefined;
            const regenerated = await serialize(async () => {
                const active = cachedLedger();
                if (newer && newer.revision > upload.revision && !active.dirty) {
                    await acceptRemoteSnapshot(newer);
                    lastScheduleWindow = -1;
                    refreshRequested = true;
                    announceLedgerUpdate();
                    return true;
                }
                await saveLedger({ ...active, blocked: error.message });
                return false;
            });
            if (regenerated) {
                return;
            }
        }
        throw error;
    }
    await serialize(() => saveLedger({ ...cachedLedger(), confirmedRevision, upload: undefined }));
    ledgerConnectionError.value = '';
}

async function acceptRemoteSnapshot(remote: Snapshot): Promise<void> {
    const active = cachedLedger();
    await saveLedger({
        confirmedRevision: remote.revision,
        snapshot: { ...remote, revision: Math.max(remote.revision, active.snapshot.revision + 1) },
        dirty: false,
        lastReceiptSave: active.lastReceiptSave
    });
}

async function downloadLedger(): Promise<void> {
    const reply = await script({ action: 'read', includeAttachments: true });
    const remote = remoteSnapshot(reply);
    await serialize(async () => {
        const active = cachedLedger();
        if (active.dirty || active.upload || active.receiptSave) {
            // A local save happened while Google Sheets was responding.
            refreshRequested = true;
            return;
        }
        if (remote.revision < active.confirmedRevision) {
            throw new LedgerError('The spreadsheet returned an older ledger. Sync will retry.', 503);
        }
        const changed = remote.revision > active.confirmedRevision;
        if (changed) {
            await acceptRemoteSnapshot(remote);
        } else if (JSON.stringify(active.snapshot.attachmentCapabilities) !== JSON.stringify(remote.attachmentCapabilities) ||
            JSON.stringify(active.snapshot.attachments) !== JSON.stringify(remote.attachments)) {
            await saveLedger({
                ...active, snapshot: { ...active.snapshot, attachments: remote.attachments, attachmentCapabilities: remote.attachmentCapabilities }
            });
        }
        const beforeSchedules = cachedLedger().snapshot.revision;
        try {
            await runLocalSchedules(reply.serverTime);
        } finally {
            if (changed || cachedLedger().snapshot.revision !== beforeSchedules) {
                announceLedgerUpdate();
            }
        }
        ledgerConnectionError.value = '';
    });
}

function clearRetry(): void {
    window.clearTimeout(retryTimer);
    retryTimer = undefined;
}

function startSync(): void {
    if (!ledgerConnected.value || networkTask || changingConnection || syncPaused || ledgerSyncBlocked.value ||
        retryTimer !== undefined || (!ledgerPendingSync.value && !refreshRequested)) {
        return;
    }
    networkTask = syncLedger().finally(() => {
        networkTask = undefined;
        ledgerRefreshing.value = false;
        startSync();
    });
}

async function syncLedger(): Promise<void> {
    try {
        while (!changingConnection && !ledgerSyncBlocked.value) {
            const pendingReceipt = await serialize(async () => {
                const pending = cachedLedger().receiptSave;
                if (pending) {
                    await confirmReceiptSave(pending);
                }
                return !!pending;
            });
            if (pendingReceipt) {
                retryDelay = 3000;
                continue;
            }
            const upload = await serialize(prepareUpload);
            if (upload) {
                await uploadLedger(upload);
            } else if (refreshRequested) {
                refreshRequested = false;
                ledgerRefreshing.value = true;
                try {
                    await downloadLedger();
                } catch (error) {
                    refreshRequested = true;
                    throw error;
                } finally {
                    ledgerRefreshing.value = false;
                }
            } else {
                break;
            }
            retryDelay = 3000;
        }
    } catch (error) {
        if (error instanceof LedgerError && (error.status === 401 || error.code === 'local_cache_changed')) {
            syncPaused = true;
        }
        const message = nativeError(error, 'Could not sync the spreadsheet. Try again.');
        if (cachedLedger().receiptSave) {
            ledgerConnectionError.value = 'The receipt save has not been confirmed. ' + message;
        } else {
            ledgerConnectionError.value = ledgerPendingSync.value && !ledgerSyncBlocked.value
                ? 'Changes are saved on this device. ' + message
                : message;
        }
        if (!changingConnection && !syncPaused && !ledgerSyncBlocked.value) {
            retryTimer = window.setTimeout(() => {
                retryTimer = undefined;
                startSync();
            }, retryDelay);
            retryDelay = Math.min(retryDelay * 2, 60000);
        }
    }
}

function runLedgerRead(snapshot: Snapshot, operation: EngineOperation): Promise<EngineResponse> {
    const url = new URL(operation.path, 'https://ledger.invalid');
    const transactions = snapshot.tables['transaction'];
    if (operation.method !== 'GET' || !transactions ||
        !/^\/api\/v1\/transactions\/list(?:\/by_month)?\.json$/.test(url.pathname) ||
        url.searchParams.get('must_have_pictures') !== 'true') {
        return runEngine(snapshot.tables, operation);
    }

    // The native gallery uses receipt metadata. Filter only this read's input so the
    // engine still applies its ordinary filters, transfer handling, counts and paging.
    const receiptIds = new Set(snapshot.attachments?.map(receipt => receipt.transactionId));
    const idColumn = transactions.columns.indexOf('transaction_id');
    const relatedIdColumn = transactions.columns.indexOf('related_id');
    const rows = transactions.rows.filter(row => receiptIds.has(String(row[idColumn])) || receiptIds.has(String(row[relatedIdColumn])));
    url.searchParams.delete('must_have_pictures');
    return runEngine(
        { ...snapshot.tables, transaction: { ...transactions, rows } },
        { ...operation, path: url.pathname + url.search }
    );
}

export async function runLedgerOperation(operation: EngineOperation, mutation: boolean, revision: string, receipts?: LedgerReceiptChanges): Promise<{ revision: number; result: EngineResult }> {
    if (mutation) {
        if (changingConnection) {
            throw new LedgerError('Finish changing the spreadsheet connection before saving.', 409);
        }
        if (receipts && (receipts.add.length || receipts.remove.length)) {
            const request = serialize(() => runReceiptMutation(operation, revision, receipts));
            receiptRequests.add(request);
            try {
                return await request;
            } finally {
                receiptRequests.delete(request);
                startSync();
            }
        }
        const key = legacyKey(operation.path);
        const pending = readLegacyCommit(key);
        if (pending) {
            const request = checkLegacyCommit(operation, pending, key);
            legacyRequests.add(request);
            try {
                const result = await request;
                if (result) {
                    return { revision: cachedLedger().snapshot.revision, result };
                }
            } finally {
                legacyRequests.delete(request);
            }
        }
        return serialize(() => runMutation(operation, revision));
    }

    // Readers can use an immutable snapshot even while a local save is being calculated.
    const active = cachedLedger().snapshot;
    const reply = await runLedgerRead(active, operation);
    if (!reply.result) {
        throw new LedgerError('The app could not load this ledger view. Refresh and try again.', 503);
    }
    return { revision: active.revision, result: reply.result };
}

export function refreshLedger(reloadViews = true): Promise<void> {
    if (!ledgerConnected.value || ledgerSyncBlocked.value) {
        return Promise.resolve();
    }
    refreshRequested = true;
    if (reloadViews) {
        announceLedgerUpdate();
    }
    syncPaused = false;
    clearRetry();
    startSync();
    // A few dialogs explicitly reload their contents after a fresh sheet read.
    return reloadViews ? Promise.resolve() : networkTask ?? Promise.resolve();
}

export async function downloadLocalLedger(): Promise<void> {
    const active = cachedLedger();
    const name = 'ezbookkeeping-local-ledger-' + new Date().toISOString().slice(0, 10) + '.json';
    const mime = 'application/json';
    const content = JSON.stringify(active.snapshot.tables);
    const nativeWindow = window as Window & {
        Capacitor?: { Plugins?: { LedgerFile?: { save(options: { name: string; mime: string; base64: string }): Promise<void> } } };
    };
    const nativeFile = nativeWindow.Capacitor?.Plugins?.LedgerFile;
    if (nativeFile) {
        await nativeFile.save({ name, mime, base64: encodeBase64(content) });
        return;
    }
    const link = document.createElement('a');
    const url = URL.createObjectURL(new Blob([content], { type: mime }));
    link.href = url;
    link.download = name;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function useSpreadsheetLedger(): Promise<void> {
    if (!ledgerSyncBlocked.value || changingConnection) {
        return;
    }
    changingConnection = true;
    ledgerRefreshing.value = true;
    try {
        await networkTask;
        const remote = remoteSnapshot(await script({ action: 'read', includeAttachments: true }));
        await serialize(async () => {
            const active = cachedLedger();
            await writeLedgerCache('recovery:' + deployment + ':' + Date.now(), active);
            await acceptRemoteSnapshot(remote);
            lastScheduleWindow = -1;
        });
        ledgerConnectionError.value = '';
        announceLedgerUpdate();
    } finally {
        changingConnection = false;
        ledgerRefreshing.value = false;
        startSync();
    }
}

export function announceLedgerResume(): void {
    if (ledgerConnected.value && !document.hidden && Date.now() - lastResumeRefresh > 1000) {
        lastResumeRefresh = Date.now();
        void refreshLedger(false);
    }
}

export function useLedgerRefresh(refresh: () => void): void {
    function refreshCurrentPage(): void {
        if (!document.querySelector('.v-dialog.v-overlay--active, .popup.modal-in, .sheet-modal.modal-in, .dialog.modal-in')) {
            refresh();
        }
    }

    onMounted(() => window.addEventListener(refreshEvent, refreshCurrentPage));
    onUnmounted(() => window.removeEventListener(refreshEvent, refreshCurrentPage));
}

export function useLedgerResume(invalidateViews: () => void): void {
    let scheduledRefresh: number | undefined;
    function onPullToRefresh(): void {
        void refreshLedger(false);
    }

    onMounted(() => {
        document.addEventListener('visibilitychange', announceLedgerResume);
        document.addEventListener('resume', announceLedgerResume);
        window.addEventListener('focus', announceLedgerResume);
        window.addEventListener('online', announceLedgerResume);
        window.addEventListener(syncEvent, invalidateViews);
        document.addEventListener('ptr:refresh', onPullToRefresh, true);
        scheduledRefresh = window.setInterval(announceLedgerResume, 60 * 1000);
    });
    onUnmounted(() => {
        document.removeEventListener('visibilitychange', announceLedgerResume);
        document.removeEventListener('resume', announceLedgerResume);
        window.removeEventListener('focus', announceLedgerResume);
        window.removeEventListener('online', announceLedgerResume);
        window.removeEventListener(syncEvent, invalidateViews);
        document.removeEventListener('ptr:refresh', onPullToRefresh, true);
        window.clearInterval(scheduledRefresh);
    });
}
