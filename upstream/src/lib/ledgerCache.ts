const databaseName = 'ezbookkeeping-ledger-cache';
const storeName = 'ledgers';
let database: Promise<IDBDatabase> | undefined;

export class LedgerCacheConflict extends Error {
    constructor() {
        super('The local ledger changed before this save could finish.');
        this.name = 'LedgerCacheConflict';
    }
}

function openCache(): Promise<IDBDatabase> {
    if (database) {
        return database;
    }

    const opening = new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(databaseName, 1);
        let blocked = false;

        request.onupgradeneeded = () => request.result.createObjectStore(storeName);
        request.onerror = () => reject(request.error);
        request.onblocked = () => {
            blocked = true;
            reject(new Error('Another window is blocking local ledger storage.'));
        };
        request.onsuccess = () => {
            const connection = request.result;
            if (blocked) {
                connection.close();
                return;
            }

            const reset = () => {
                if (database === opening) {
                    database = undefined;
                }
            };
            connection.onversionchange = () => {
                connection.close();
                reset();
            };
            connection.onclose = reset;
            resolve(connection);
        };
    }).catch(error => {
        if (database === opening) {
            database = undefined;
        }
        throw error;
    });
    database = opening;
    return opening;
}

export async function readLedgerCache<T>(deployment: string): Promise<T | undefined> {
    const connection = await openCache();
    return new Promise((resolve, reject) => {
        const transaction = connection.transaction(storeName, 'readonly');
        const request = transaction.objectStore(storeName).get(deployment);
        transaction.oncomplete = () => resolve(request.result as T | undefined);
        transaction.onabort = () => reject(transaction.error ?? new Error('Could not read the local ledger.'));
    });
}

export async function writeLedgerCache<T>(deployment: string, state: T, expectedVersion?: string | null): Promise<void> {
    const connection = await openCache();
    return new Promise((resolve, reject) => {
        let transaction: IDBTransaction;
        try {
            transaction = connection.transaction(storeName, 'readwrite', { durability: 'strict' });
        } catch (error) {
            if (!(error instanceof TypeError)) {
                throw error;
            }
            // Older WebViews do not accept transaction options.
            transaction = connection.transaction(storeName, 'readwrite');
        }
        let failure: unknown;
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(failure ?? transaction.error ?? new Error('Could not save the local ledger.'));

        const store = transaction.objectStore(storeName);
        function put(): void {
            try {
                store.put(state, deployment);
            } catch (error) {
                failure = error;
                transaction.abort();
            }
        }

        if (expectedVersion === undefined) {
            put();
            return;
        }

        const previous = expectedVersion === null ? store.getKey(deployment) : store.get(deployment);
        previous.onsuccess = () => {
            const stored: unknown = previous.result;
            const matches = expectedVersion === null
                ? stored === undefined
                : typeof stored === 'object' && stored !== null && 'version' in stored && stored.version === expectedVersion;
            if (matches) {
                put();
            } else {
                failure = new LedgerCacheConflict();
                transaction.abort();
            }
        };
    });
}
