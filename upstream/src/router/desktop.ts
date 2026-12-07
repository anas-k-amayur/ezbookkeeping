import { createRouter, createWebHashHistory } from 'vue-router';


import HomePage from '@/views/desktop/HomePage.vue';

import TransactionListPage from '@/views/desktop/transactions/ListPage.vue';

import StatisticsTransactionPage from '@/views/desktop/statistics/TransactionPage.vue';

import InsightsExplorerPage from '@/views/desktop/insights/ExplorerPage.vue';

import AccountListPage from '@/views/desktop/accounts/ListPage.vue';

import TransactionCategoryListPage from '@/views/desktop/categories/ListPage.vue';

import TransactionTagListPage from '@/views/desktop/tags/ListPage.vue';

import TransactionTemplateListPage from '@/views/desktop/templates/ListPage.vue';
import ScheduledTransactionListPage from '@/views/desktop/schedules/ListPage.vue';

import UserCustomIconListPage from '@/views/desktop/customicons/ListPage.vue';

import ImportPresetsListPage from '@/views/desktop/presets/ImportPresetsListPage.vue';

import OverviewLayoutEditorPage from '@/views/desktop/overview/LayoutEditorPage.vue';

import SettingsPageLayout from '@/views/desktop/settings/SettingsPageLayout.vue';
import UserBasicSettingPage from '@/views/desktop/users/UserBasicSettingPage.vue';
import DataManagementPage from '@/views/desktop/users/DataManagementPage.vue';
import PreferencesSettingsPage from '@/views/desktop/settings/PreferencesSettingsPage.vue';
import StatisticsSettingPage from '@/views/desktop/settings/StatisticsSettingPage.vue';
import ApplicationCloudSyncSettingsPage from '@/views/desktop/settings/ApplicationCloudSyncSettingsPage.vue';
import BrowserCacheSettingPage from '@/views/desktop/settings/BrowserCacheSettingPage.vue';
import DeveloperToolsPage from '@/views/desktop/settings/DeveloperToolsPage.vue';

import ExchangeRatesListPage from '@/views/desktop/exchangerates/ListPage.vue';

const router = createRouter({
    history: createWebHashHistory(),
    routes: [
        {
            path: '/',
            component: HomePage
        },
        {
            path: '/transaction/list',
            component: TransactionListPage,
            props: route => ({
                initPageType: route.query['pageType'],
                initDateType: route.query['dateType'],
                initMaxTime: route.query['maxTime'],
                initMinTime: route.query['minTime'],
                initType: route.query['type'],
                initCategoryIds: route.query['categoryIds'],
                initAccountIds: route.query['accountIds'],
                initTagFilter: route.query['tagFilter'],
                initAmountFilter: route.query['amountFilter'],
                initKeyword: route.query['keyword'],
                initMatchMode: route.query['matchMode']
            })
        },
        {
            path: '/statistics/transaction',
            component: StatisticsTransactionPage,
            props: route => ({
                initAnalysisType: route.query['analysisType'],
                initChartDataType: route.query['chartDataType'],
                initChartType: route.query['chartType'],
                initChartDateType: route.query['chartDateType'],
                initStartTime: route.query['startTime'],
                initEndTime: route.query['endTime'],
                initFilterAccountIds: route.query['filterAccountIds'],
                initFilterCategoryIds: route.query['filterCategoryIds'],
                initTagFilter: route.query['tagFilter'],
                initKeyword: route.query['keyword'],
                initMatchMode: route.query['matchMode'],
                initSortingType: route.query['sortingType'],
                initTrendDateAggregationType: route.query['trendDateAggregationType'],
                initAssetTrendsDateAggregationType: route.query['assetTrendsDateAggregationType']
            })
        },
        {
            path: '/insights/explorer',
            component: InsightsExplorerPage,
            props: route => ({
                initId: route.query['id'],
                initActiveTab: route.query['activeTab'],
                initDateRangeType: route.query['dateRangeType'],
                initStartTime: route.query['startTime'],
                initEndTime: route.query['endTime']
            })
        },
        {
            path: '/account/list',
            component: AccountListPage
        },
        {
            path: '/',
            component: SettingsPageLayout,
            children: [
                {
                    path: '/category/list',
                    component: TransactionCategoryListPage
                },
                {
                    path: '/tag/list',
                    component: TransactionTagListPage
                },
                {
                    path: '/template/list',
                    component: TransactionTemplateListPage
                },
                {
                    path: '/schedule/list',
                    component: ScheduledTransactionListPage
                },
                {
                    path: '/custom_icon/list',
                    component: UserCustomIconListPage
                },
                {
                    path: '/presets/import/list',
                    component: ImportPresetsListPage
                },
                {
                    path: '/settings/user/basic',
                    component: UserBasicSettingPage
                },
                {
                    path: '/settings/user/data_management',
                    component: DataManagementPage
                },
                {
                    path: '/settings/preferences',
                    component: PreferencesSettingsPage
                },
                {
                    path: '/settings/statistics',
                    component: StatisticsSettingPage
                },
                {
                    path: '/settings/cloud_sync',
                    component: ApplicationCloudSyncSettingsPage
                },
                {
                    path: '/settings/browser_cache',
                    component: BrowserCacheSettingPage
                },
                {
                    path: '/settings/developer_tools',
                    component: DeveloperToolsPage
                },
                {
                    path: '/exchange_rate',
                    component: ExchangeRatesListPage
                }
            ]
        },
        {
            path: '/overview/edit',
            component: OverviewLayoutEditorPage
        },
        { path: '/:pathMatch(.*)*', redirect: '/' }
    ],
})

export default router;
