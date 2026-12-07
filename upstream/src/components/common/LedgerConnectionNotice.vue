<template>
    <aside v-if="ledgerConnectionError || ledgerPendingSync" class="ledger-connection-notice"
           :class="{ 'ledger-sync-error': ledgerConnectionError }"
           :role="ledgerConnectionError ? 'alert' : 'status'">
        <span>{{ ledgerConnectionError || 'Saved on this device. Syncing with Google Sheets…' }}</span>
        <template v-if="ledgerSyncBlocked">
            <button type="button" :disabled="ledgerRefreshing" @click="saveCopy">Save local copy</button>
            <button v-if="!replacing" type="button" :disabled="ledgerRefreshing" @click="replacing = true">
                Use spreadsheet version
            </button>
            <template v-else>
                <span>Switch to the spreadsheet version and archive your local edits?</span>
                <button type="button" :disabled="ledgerRefreshing" @click="replaceLedger">Switch version</button>
                <button type="button" :disabled="ledgerRefreshing" @click="replacing = false">Cancel</button>
            </template>
            <span v-if="actionError">{{ actionError }}</span>
        </template>
        <template v-else-if="ledgerConnectionError">
            <button type="button" :disabled="ledgerRefreshing" @click="refreshLedger()">Retry</button>
            <button type="button" @click="showSheetConnection = true">Change Connection</button>
        </template>
    </aside>
</template>

<script setup lang="ts">
import { ref } from 'vue';

import {
    downloadLocalLedger, ledgerConnectionError, ledgerPendingSync, ledgerRefreshing, ledgerSyncBlocked,
    refreshLedger, showSheetConnection, useSpreadsheetLedger
} from '@/lib/ledger.ts';

const replacing = ref(false);
const actionError = ref('');

async function saveCopy(): Promise<void> {
    actionError.value = '';
    try {
        await downloadLocalLedger();
    } catch {
        actionError.value = 'Could not save the local copy. Try again.';
    }
}

async function replaceLedger(): Promise<void> {
    actionError.value = '';
    try {
        await useSpreadsheetLedger();
        replacing.value = false;
    } catch (error) {
        actionError.value = error instanceof Error ? error.message : 'Could not open the spreadsheet version. Try again.';
    }
}
</script>


<style scoped>
.ledger-connection-notice {
    position: fixed;
    inset-inline: 1rem;
    bottom: max(1rem, env(safe-area-inset-bottom));
    z-index: 11000;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.6rem;
    width: fit-content;
    max-width: calc(100% - 2rem);
    margin: auto;
    padding: 0.6rem 0.9rem;
    box-sizing: border-box;
    border-radius: 0.5rem;
    color: #fff;
    background: #3e4650;
    box-shadow: 0 3px 12px rgba(40, 23, 14, 0.25);
}
.ledger-connection-notice.ledger-sync-error { background: #79301c; }
.ledger-connection-notice button {
    color: inherit;
    font: inherit;
    font-weight: 600;
    text-decoration: underline;
    cursor: pointer;
}
.ledger-connection-notice button:disabled { opacity: 0.7; cursor: wait; }
</style>
