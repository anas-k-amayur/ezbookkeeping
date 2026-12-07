import { useAccountsStore } from './account.ts';
import { useExplorersStore } from './explorer.ts';
import { useImportPresetsStore } from './importPreset.ts';
import { useOverviewStore } from './overview.ts';
import { useStatisticsStore } from './statistics.ts';
import { useTransactionsStore } from './transaction.ts';
import { useTransactionCategoriesStore } from './transactionCategory.ts';
import { useTransactionTagsStore } from './transactionTag.ts';
import { useTransactionTemplatesStore } from './transactionTemplate.ts';

export function useLedgerStoreRefresh(): () => void {
    const accounts = useAccountsStore();
    const explorers = useExplorersStore();
    const importPresets = useImportPresetsStore();
    const overview = useOverviewStore();
    const statistics = useStatisticsStore();
    const transactions = useTransactionsStore();
    const categories = useTransactionCategoriesStore();
    const tags = useTransactionTagsStore();
    const templates = useTransactionTemplatesStore();

    return () => {
        accounts.updateAccountListInvalidState(true);
        explorers.updateTransactionExplorerInvalidState(true);
        explorers.updateInsightsExplorerListInvalidState(true);
        importPresets.updateImportPresetListInvalidState(true);
        overview.updateTransactionOverviewInvalidState(true);
        statistics.updateTransactionStatisticsInvalidState(true);
        transactions.updateTransactionListInvalidState(true);
        transactions.updateTransactionReconciliationStatementInvalidState(true);
        categories.updateTransactionCategoryListInvalidState(true);
        tags.updateTransactionTagListInvalidState(true);
        templates.updateNormalTransactionTemplateListInvalidState(true);
    };
}
