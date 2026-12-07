import type { Router } from 'framework7/types';

import HomePage from '@/views/mobile/HomePage.vue';

import TransactionListPage from '@/views/mobile/transactions/ListPage.vue';
import TransactionEditPage from '@/views/mobile/transactions/EditPage.vue';
import TransactionAmountFilterPage from '@/views/mobile/transactions/AmountFilterPage.vue';

import AccountListPage from '@/views/mobile/accounts/ListPage.vue';
import AccountEditPage from '@/views/mobile/accounts/EditPage.vue';
import AccountReconciliationStatementPage from '@/views/mobile/accounts/ReconciliationStatementPage.vue';
import AccountMoveAllTransactionsPage from '@/views/mobile/accounts/MoveAllTransactionsPage.vue';

import StatisticsTransactionPage from '@/views/mobile/statistics/TransactionPage.vue';
import StatisticsSettingsPage from '@/views/mobile/statistics/SettingsPage.vue';

import TextSizeSettingsPage from '@/views/mobile/settings/TextSizeSettingsPage.vue';
import PreferencesSettingsPage from '@/views/mobile/settings/PreferencesSettingsPage.vue';
import OverviewLayoutEditorPage from '@/views/mobile/overview/LayoutEditorPage.vue';
import ChartColorSchemeSettingsPage from '@/views/mobile/settings/ChartColorSchemeSettingsPage.vue';
import AccountCategoryDisplayOrderSettingsPage from '@/views/mobile/settings/AccountCategoryDisplayOrderSettingsPage.vue';
import ApplicationCloudSyncSettingsPage from '@/views/mobile/settings/ApplicationCloudSyncSettingsPage.vue';
import BrowserCacheSettingPage from '@/views/mobile/settings/BrowserCacheSettingPage.vue';
import AccountFilterSettingsPage from '@/views/mobile/settings/AccountFilterSettingsPage.vue';
import CategoryFilterSettingsPage from '@/views/mobile/settings/CategoryFilterSettingsPage.vue';
import TransactionTagFilterSettingsPage from '@/views/mobile/settings/TransactionTagFilterSettingsPage.vue';

import SettingsPage from '@/views/mobile/SettingsPage.vue';
import ExchangeRatesListPage from '@/views/mobile/exchangerates/ListPage.vue';
import ExchangeRatesUpdatePage from '@/views/mobile/exchangerates/UpdatePage.vue';
import AboutPage from '@/views/mobile/AboutPage.vue';

import UserProfilePage from '@/views/mobile/users/UserProfilePage.vue';
import DataManagementPage from '@/views/mobile/users/DataManagementPage.vue';

import CategoryAllPage from '@/views/mobile/categories/AllPage.vue';
import CategoryListPage from '@/views/mobile/categories/ListPage.vue';
import CategoryEditPage from '@/views/mobile/categories/EditPage.vue';
import CategoryPresetPage from '@/views/mobile/categories/PresetPage.vue';

import TagListPage from '@/views/mobile/tags/ListPage.vue';
import TagGroupListPage from '@/views/mobile/tags/GroupListPage.vue';

import TemplateListPage from '@/views/mobile/templates/ListPage.vue';
import ScheduledTransactionListPage from '@/views/mobile/schedules/ListPage.vue';

function asyncResolve(component: unknown): (ctx: Router.RouteCallbackCtx) => void {
    return function({ resolve }: { resolve: ({ component }: { component: unknown }) => void }): void {
        return resolve({
            component: component
        });
    } as unknown as (ctx: Router.RouteCallbackCtx) => void;
}

const routes: Router.RouteParameters[] = [
    {
        path: '/',
        async: asyncResolve(HomePage),
        options: {
            animate: false,
        }
    },
    {
        path: '/transaction/list',
        async: asyncResolve(TransactionListPage)
    },
    {
        path: '/transaction/filter/amount',
        async: asyncResolve(TransactionAmountFilterPage)
    },
    {
        path: '/transaction/add',
        async: asyncResolve(TransactionEditPage)
    },
    {
        path: '/transaction/edit',
        async: asyncResolve(TransactionEditPage)
    },
    {
        path: '/transaction/detail',
        async: asyncResolve(TransactionEditPage)
    },
    {
        path: '/account/list',
        async: asyncResolve(AccountListPage)
    },
    {
        path: '/account/add',
        async: asyncResolve(AccountEditPage)
    },
    {
        path: '/account/edit',
        async: asyncResolve(AccountEditPage)
    },
    {
        path: '/account/reconciliation_statements',
        async: asyncResolve(AccountReconciliationStatementPage)
    },
    {
        path: '/account/move_all_transactions',
        async: asyncResolve(AccountMoveAllTransactionsPage)
    },
    {
        path: '/statistic/transaction',
        async: asyncResolve(StatisticsTransactionPage)
    },
    {
        path: '/statistic/settings',
        async: asyncResolve(StatisticsSettingsPage)
    },
    {
        path: '/settings/textsize',
        async: asyncResolve(TextSizeSettingsPage)
    },
    {
        path: '/settings/filter/account',
        async: asyncResolve(AccountFilterSettingsPage)
    },
    {
        path: '/settings/filter/category',
        async: asyncResolve(CategoryFilterSettingsPage)
    },
    {
        path: '/settings/filter/tag',
        async: asyncResolve(TransactionTagFilterSettingsPage)
    },
    {
        path: '/settings/preferences',
        async: asyncResolve(PreferencesSettingsPage)
    },
    {
        path: '/settings/overview_layout',
        async: asyncResolve(OverviewLayoutEditorPage)
    },
    {
        path: '/settings/chart_color_scheme',
        async: asyncResolve(ChartColorSchemeSettingsPage)
    },
    {
        path: '/settings/account_category_display_order',
        async: asyncResolve(AccountCategoryDisplayOrderSettingsPage)
    },
    {
        path: '/settings/sync',
        async: asyncResolve(ApplicationCloudSyncSettingsPage)
    },
    {
        path: '/settings/browser_caches',
        async: asyncResolve(BrowserCacheSettingPage)
    },
    {
        path: '/settings',
        async: asyncResolve(SettingsPage)
    },
    {
        path: '/exchange_rates',
        async: asyncResolve(ExchangeRatesListPage)
    },
    {
        path: '/exchange_rates/update',
        async: asyncResolve(ExchangeRatesUpdatePage)
    },
    {
        path: '/about',
        async: asyncResolve(AboutPage)
    },
    {
        path: '/user/profile',
        async: asyncResolve(UserProfilePage)
    },
    {
        path: '/user/data/management',
        async: asyncResolve(DataManagementPage)
    },
    {
        path: '/category/all',
        async: asyncResolve(CategoryAllPage)
    },
    {
        path: '/category/list',
        async: asyncResolve(CategoryListPage)
    },
    {
        path: '/category/add',
        async: asyncResolve(CategoryEditPage)
    },
    {
        path: '/category/edit',
        async: asyncResolve(CategoryEditPage)
    },
    {
        path: '/category/preset',
        async: asyncResolve(CategoryPresetPage)
    },
    {
        path: '/tag/list',
        async: asyncResolve(TagListPage)
    },
    {
        path: '/tag/group/list',
        async: asyncResolve(TagGroupListPage)
    },
    {
        path: '/template/list',
        async: asyncResolve(TemplateListPage)
    },
    {
        path: '/schedule/list',
        async: asyncResolve(ScheduledTransactionListPage)
    },
    {
        path: '/template/add',
        async: asyncResolve(TransactionEditPage)
    },
    {
        path: '/template/edit',
        async: asyncResolve(TransactionEditPage)
    },
    {
        path: '(.*)',
        redirect: '/'
    }
];

export default routes;
