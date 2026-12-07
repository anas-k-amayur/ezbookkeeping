<template>
    <section class="sheet-connection" :class="{ 'sheet-connection-overlay': change }">
        <form class="sheet-connection-card" novalidate @submit.prevent="connect">
            <div class="sheet-connection-brand">
                <img alt="" :src="APPLICATION_LOGO_PATH" />
                <h1>{{ change ? 'Change Connection' : 'ezBookkeeping' }}</h1>
            </div>
            <label for="ledger-connection-link">Connection link</label>
            <input id="ledger-connection-link" v-model="link" type="password" inputmode="url" autocomplete="off"
                   autocapitalize="off" :spellcheck="false" :disabled="connecting" :aria-invalid="!!error"
                   :aria-describedby="error ? 'ledger-connect-error' : undefined" />
            <p v-if="error" id="ledger-connect-error" class="sheet-connection-error" role="alert">{{ error }}</p>
            <button class="sheet-connection-primary" type="submit" :disabled="connecting">
                {{ connecting ? 'Connecting…' : 'Connect' }}
            </button>
            <button v-if="change" type="button" class="sheet-connection-cancel" :disabled="connecting" @click="showSheetConnection = false">
                Cancel
            </button>
        </form>
    </section>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue';

import { APPLICATION_LOGO_PATH } from '@/consts/asset.ts';
import { localizedPresetCategoriesToTransactionCategoryCreateWithSubCategories } from '@/lib/category.ts';
import { connectLedger, connectionStatus, showSheetConnection } from '@/lib/ledger.ts';
import { useI18n } from '@/locales/helpers.ts';
import { useUserStore } from '@/stores/user.ts';

const props = defineProps<{ change?: boolean }>();
const userStore = useUserStore();
const { getCurrentLanguageTag, getAllTransactionDefaultCategories, loadLanguageResources } = useI18n();
const link = ref('');
const error = ref('');
const connecting = ref(false);

async function connect(): Promise<void> {
    if (connecting.value) {
        return;
    }
    if (props.change && !link.value.trim()) {
        error.value = 'Enter the connection link from the spreadsheet owner.';
        return;
    }
    connecting.value = true;
    error.value = '';
    try {
        await connectLedger(link.value, userStore.storeUserBasicInfo, async () => {
            const locale = getCurrentLanguageTag();
            await loadLanguageResources(locale);
            const presets = Object.values(getAllTransactionDefaultCategories(0, locale)).flat();
            return { categories: localizedPresetCategoriesToTransactionCategoryCreateWithSubCategories(presets) };
        });
        link.value = '';
    } catch (reason: unknown) {
        error.value = reason instanceof Error ? reason.message : 'Could not connect to the ledger.';
    } finally {
        connecting.value = false;
    }
}

onMounted(async () => {
    if (props.change) {
        return;
    }
    try {
        if ((await connectionStatus()).configured && !link.value) {
            await connect();
        }
    } catch {
        error.value = 'Could not open the saved connection. Enter the connection link to try again.';
    }
});
</script>

<style scoped>
.sheet-connection {
    position: absolute;
    inset: 0;
    display: grid;
    align-items: center;
    justify-items: center;
    overflow: auto;
    box-sizing: border-box;
    padding: 1rem;
    background: rgb(var(--v-theme-background, 250, 248, 244));
    color: rgb(var(--v-theme-on-background, 65, 57, 53));
}
.sheet-connection-overlay { position: fixed; z-index: 12000; background: rgba(34, 26, 22, 0.68); }
.sheet-connection-card {
    box-sizing: border-box;
    width: min(100%, 27rem);
    padding: 1.5rem;
    border-radius: 0.75rem;
    background: rgb(var(--v-theme-surface, 255, 255, 255));
    color: rgb(var(--v-theme-on-surface, 65, 57, 53));
    box-shadow: 0 3px 16px rgba(65, 57, 53, 0.12);
}
.sheet-connection-brand { display: flex; gap: 0.7rem; align-items: center; margin-bottom: 1.4rem; }
.sheet-connection-brand img { width: 2rem; height: 2rem; }
.sheet-connection h1 { font-size: 1.3rem; font-weight: 600; line-height: 1.3; margin: 0; }
.sheet-connection label { display: block; margin-bottom: 0.4rem; font-size: 1rem; }
.sheet-connection input { width: 100%; height: 2.8rem; box-sizing: border-box; padding: 0.5rem 0.7rem; border: 1px solid currentColor; border-radius: 0.35rem; color: inherit; font: inherit; }
.sheet-connection input:focus-visible, .sheet-connection button:focus-visible { outline: 2px solid #c67e48; outline-offset: 2px; }
.sheet-connection button { display: block; width: 100%; min-height: 2.8rem; border-radius: 0.35rem; font: inherit; font-weight: 600; cursor: pointer; }
.sheet-connection button:disabled { opacity: 0.7; cursor: wait; }
.sheet-connection-primary { margin-top: 1rem; background: #a35725; color: #fff; }
.sheet-connection-error { margin-block: 0.5rem 0; color: #b33f26; font-size: 0.95rem; }
.dark .sheet-connection:not(.sheet-connection-overlay) { background: #141210; color: #fcf0e3; }
.dark .sheet-connection-card { background: #26211e; color: #fcf0e3; }
.dark .sheet-connection-error { color: #ff9e87; }
</style>
