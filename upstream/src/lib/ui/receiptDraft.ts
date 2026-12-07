import { computed, onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue';
import { ledgerReceiptConnectionEpoch, ledgerReceiptsForTransaction } from '@/lib/ledger.ts';
import { MAX_LEDGER_RECEIPTS, prepareLedgerReceipt, type LedgerReceiptChanges } from '@/lib/receiptPictures.ts';

export type ReceiptPhotoSource = Blob | (() => Promise<Blob | undefined>);

export function useReceiptDraft(transactionId: Readonly<Ref<string>>) {
    const added = shallowRef<LedgerReceiptChanges['add']>([]);
    const removed = ref(new Set<string>());
    const preparing = ref(false);
    let generation = 0;

    const pictures = computed(() => [
        ...ledgerReceiptsForTransaction(transactionId.value).filter(picture => !removed.value.has(picture.id)),
        ...added.value
    ]);
    const changed = computed(() => added.value.length > 0 || removed.value.size > 0);

    async function add(source: ReceiptPhotoSource): Promise<void> {
        if (preparing.value || pictures.value.length >= MAX_LEDGER_RECEIPTS) {
            return;
        }

        const current = generation;
        preparing.value = true;
        try {
            const file = typeof source === 'function' ? await source() : source;
            if (!file || generation !== current) {
                return;
            }
            const photo = await prepareLedgerReceipt(file);
            if (generation === current && pictures.value.length < MAX_LEDGER_RECEIPTS) {
                added.value = [...added.value, { id: crypto.randomUUID(), photo }];
            }
        } catch (error) {
            if (generation === current) {
                throw error;
            }
        } finally {
            if (generation === current) {
                preparing.value = false;
            }
        }
    }

    function remove(id: string): void {
        if (added.value.some(picture => picture.id === id)) {
            added.value = added.value.filter(picture => picture.id !== id);
        } else {
            removed.value.add(id);
        }
    }

    function clear(): void {
        generation++;
        added.value = [];
        removed.value.clear();
        preparing.value = false;
    }

    function changes(): LedgerReceiptChanges | undefined {
        return changed.value ? { add: added.value, remove: [...removed.value] } : undefined;
    }

    watch([transactionId, ledgerReceiptConnectionEpoch], clear, { flush: 'sync' });
    onScopeDispose(clear);

    return { pictures, changed, preparing, add, remove, clear, changes };
}

export type LedgerReceiptDraft = ReturnType<typeof useReceiptDraft>;
