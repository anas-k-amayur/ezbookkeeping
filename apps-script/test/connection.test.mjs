import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

import { receiptJpeg } from './receipt-drive.mjs';
import { createAppsScriptRuntime } from './runtime.mjs';

const enginePath = process.env.EZBK_TEST_ENGINE;
const engineRequired = { skip: !enginePath && 'Set EZBK_TEST_ENGINE to the native ledger engine executable.' };
const deployment = 'https://script.google.com/macros/s/test-deployment-00000000/exec';
const token = 'C'.repeat(43);
const link = `${deployment}#${token}`;
const categoryRoute = '/api/v1/transaction/categories/add_batch.json';
const categoryStyle = { color: '2196F3', icon: '1', iconType: 0 };
const defaults = {
  categories: [
    { ...categoryStyle, type: 1, name: 'Income', subCategories: [
      { ...categoryStyle, name: 'Salary', type: 1, parentId: '0' }
    ] },
    { ...categoryStyle, type: 2, name: 'खाना', subCategories: [
      { ...categoryStyle, name: 'Breakfast', type: 2, parentId: '0' }
    ] },
    { ...categoryStyle, type: 3, name: 'Transfer', subCategories: [
      { ...categoryStyle, name: 'Between accounts', type: 3, parentId: '0' }
    ] }
  ]
};

function engine(request) {
  const child = spawnSync(enginePath, [], {
    input: JSON.stringify(request), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30_000
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  const response = JSON.parse(child.stdout);
  assert.equal(response.error, undefined);
  return response;
}

function createLedgerPost() {
  const app = createAppsScriptRuntime();
  app.connect(token);
  return request => app.post({ ...request, token });
}

let ledgerModule;
let receiptPicturesModule;
function nativeClient(post, saved = { configured: false }, platform = 'android') {
  if (!ledgerModule) {
    const require = createRequire(new URL('../../upstream/package.json', import.meta.url));
    const ts = require('typescript');
    const transpile = name => ts.transpileModule(readFileSync(new URL('../../upstream/src/lib/' + name, import.meta.url), 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
    }).outputText;
    ledgerModule = transpile('ledger.ts');
    receiptPicturesModule = {};
    runInNewContext(transpile('receiptPictures.ts'), { exports: receiptPicturesModule });
  }

  const native = {
    status: async () => ({ configured: saved.configured, deployment: saved.configured ? deployment : undefined }),
    configure: async ({ link: pasted }) => {
      assert.equal(pasted, link);
      const snapshot = post({ action: 'read', includeAttachments: true });
      saved.configured = snapshot.ok;
      return snapshot;
    },
    request: async ({ request, deployment: expectedDeployment }) => {
      assert.equal(expectedDeployment, deployment);
      return post(request);
    },
    engine: async ({ request }) => engine(request)
  };
  const window = Object.assign(new EventTarget(), platform === 'android'
    ? { Capacitor: { Plugins: { LedgerConnection: native } } }
    : { __TAURI_INTERNALS__: { invoke: (command, args) => native[command.replace(/^ledger_/, '')](args) } }, {
    // Tests request retries explicitly, so a simulated closed client has no running timer.
    setTimeout: () => 1,
    clearTimeout: () => {}
  });
  const storage = saved.storage ??= new Map();
  const ledgerCache = saved.ledgerCache ??= new Map();
  class LedgerCacheConflict extends Error {}
  const exports = {};
  runInNewContext(ledgerModule, {
    atob, btoa, Blob, URL, TextEncoder, TextDecoder, Event, crypto: webcrypto,
    exports,
    window,
    localStorage: {
      getItem: key => storage.get(key),
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key)
    },
    require(path) {
      if (path === 'vue') {
        return { ref: value => ({ value }), computed: getter => ({ get value() { return getter(); } }) };
      }
      if (path === './userstate.ts') {
        return {};
      }
      if (path === './receiptPictures.ts') {
        return receiptPicturesModule;
      }
      if (path === './ledgerCache.ts') {
        return {
          LedgerCacheConflict,
          readLedgerCache: async key => structuredClone(ledgerCache.get(key)),
          writeLedgerCache: async (key, state, expectedVersion) => {
            const version = ledgerCache.get(key)?.version ?? null;
            if (expectedVersion !== undefined && version !== expectedVersion) {
              throw new LedgerCacheConflict();
            }
            ledgerCache.set(key, structuredClone(state));
          }
        };
      }
      assert.fail(`Unexpected ledger dependency: ${path}`);
    }
  });

  let profile;
  return {
    saved,
    get connected() { return exports.ledgerConnected.value; },
    get profile() { return profile; },
    get pending() { return exports.ledgerPendingSync.value; },
    get connectionError() { return exports.ledgerConnectionError.value; },
    sync: () => exports.refreshLedger(false),
    connect: (pasted, getDefaults = async () => defaults) =>
      exports.connectLedger(pasted, value => { profile = value; }, getDefaults),
    receipts: transactionId => Array.from(exports.ledgerReceiptsForTransaction(transactionId), value => ({ ...value })),
    preview: id => exports.readLedgerReceipt(id),
    async operation(path, body, receiptChanges) {
      const mutation = body !== undefined;
      const request = {
        method: mutation ? 'POST' : 'GET',
        path: '/api/v1/' + path,
        headers: { 'Content-Type': 'application/json', 'X-Timezone-Offset': '330', 'X-Timezone-Name': 'Asia/Kolkata' },
        bodyBase64: mutation ? Buffer.from(JSON.stringify(body)).toString('base64') : ''
      };
      const { result } = await exports.runLedgerOperation(request, mutation, exports.ledgerRevision(), receiptChanges);
      const reply = JSON.parse(Buffer.from(result.bodyBase64, 'base64').toString('utf8'));
      assert.equal(reply.success, true, JSON.stringify(reply));
      return reply.result;
    }
  };
}

function assertCategoryTree(post) {
  const { revision, tables } = post({ action: 'read' });
  const { columns, rows } = tables.transaction_category;
  const categoryNames = rows.map(row => row[columns.indexOf('name')]);
  const sorted = defaults.categories.flatMap(parent => [parent.name, ...parent.subCategories.map(child => child.name)]).sort();
  assert.deepEqual(categoryNames.sort(), sorted);
  const data = rows.map(row => Object.fromEntries(columns.map((column, index) => [column, row[index]])));
  for (const category of defaults.categories) {
    const parent = data.find(row => row.name === category.name);
    assert.equal(parent.parent_category_id, '0');
    for (const child of category.subCategories) {
      assert.equal(data.find(row => row.name === child.name).parent_category_id, parent.category_id);
    }
  }
  assert.equal(revision, 1);
}

test('the first connection writes localized category trees and reconnect preserves them', engineRequired, async () => {
  const post = createLedgerPost();
  const initial = nativeClient(post);
  await initial.connect(link);
  assert.equal(initial.connected, true);
  assert.equal(initial.profile.defaultCurrency, 'INR');
  await initial.sync();
  assert.equal(initial.pending, false);
  assertCategoryTree(post);

  const reopened = nativeClient(post, initial.saved);
  await reopened.connect('', () => assert.fail('A reconnect must not seed defaults again.'));
  assert.equal(reopened.connected, true);
  await reopened.sync();
  assertCategoryTree(post);
});

test('a connection to a sheet with custom categories does not add defaults', engineRequired, async () => {
  const post = createLedgerPost();
  const { tables, result } = engine({
    tables: {},
    operation: {
      method: 'POST', path: categoryRoute,
      headers: { 'Content-Type': 'application/json' },
      bodyBase64: Buffer.from(JSON.stringify({
        categories: [{ ...categoryStyle, type: 2, name: 'My custom category', subCategories: [] }]
      })).toString('base64')
    }
  });
  const commit = post({
    action: 'commit', revision: 0, requestId: randomUUID(), fingerprint: 'a'.repeat(64), tables, result
  });
  assert.equal(commit.ok, true, JSON.stringify(commit));
  const before = post({ action: 'read' });
  const current = nativeClient(post);
  await current.connect(link, () => assert.fail('An existing ledger must not seed defaults.'));
  await current.sync();
  const after = post({ action: 'read' });
  assert.equal(current.connected, true);
  assert.deepEqual(after.tables, before.tables);
  assert.equal(after.revision, before.revision);
});

test('two first connections commit default categories once', engineRequired, async () => {
  const post = createLedgerPost();
  const android = nativeClient(post);
  const windows = nativeClient(post, { configured: false }, 'windows');
  await Promise.all([android.connect(link), windows.connect(link)]);
  assert.equal(android.connected, true);
  assert.equal(windows.connected, true);
  await Promise.all([android.sync(), windows.sync()]);
  assert.equal(android.pending, false);
  assert.equal(windows.pending, false);
  const { lastLoginAt: androidLogin, ...androidProfile } = android.profile;
  const { lastLoginAt: windowsLogin, ...windowsProfile } = windows.profile;
  assert.ok(Number.isSafeInteger(androidLogin) && Number.isSafeInteger(windowsLogin));
  assert.deepEqual(androidProfile, windowsProfile);
  assertCategoryTree(post);
});

test('a lost setup response reconnects to the committed defaults', engineRequired, async () => {
  const post = createLedgerPost();
  const commits = [];
  const interruptedPost = request => {
    const result = post(request);
    if (request.action === 'commit') {
      commits.push(request);
      if (commits.length === 1) {
        assert.equal(result.ok, true);
        throw new Error('The client did not receive the response.');
      }
    }
    return result;
  };
  const client = nativeClient(interruptedPost);
  await client.connect(link);
  await client.sync();
  assert.equal(client.connected, true);
  assert.equal(client.pending, true);
  assert.match(client.connectionError, /Changes are saved on this device/);

  const reopened = nativeClient(interruptedPost, client.saved);
  await reopened.connect('', () => assert.fail('The first connection already committed defaults.'));
  assert.equal(reopened.connected, true);
  await reopened.sync();
  assert.equal(reopened.pending, false);
  assert.equal(commits.length, 2);
  assert.equal(commits[0].requestId, commits[1].requestId);
  assert.equal(commits[0].fingerprint, commits[1].fingerprint);
  assertCategoryTree(post);
});

test('native clients list, preview, and remove a receipt from an INR expense', engineRequired, async () => {
  const app = createAppsScriptRuntime();
  app.connect(token);
  app.setupReceipts();
  const post = request => app.post({ ...request, token });
  const android = nativeClient(post);
  await android.connect(link);
  await android.sync();

  const time = Math.floor(Date.now() / 1000);
  const wallet = await android.operation('accounts/add.json', {
    ...categoryStyle, name: 'Wallet', category: 1, type: 1, currency: 'INR', balance: '0', balanceTime: time - 3600
  });
  const categories = await android.operation('transaction/categories/list.json');
  const expense = {
    type: 3, time, utcOffset: 330, sourceAccountId: wallet.id, destinationAccountId: '0', destinationAmount: 0,
    categoryId: categories[2][0].subCategories[0].id, sourceAmount: 12500, comment: 'Receipt from Android'
  };
  await android.sync();
  const attachmentId = randomUUID();
  const photo = new Blob([Buffer.from(receiptJpeg, 'base64')], { type: 'image/jpeg' });
  const created = await android.operation('transactions/add.json', expense, {
    add: [{ id: attachmentId, photo }], remove: []
  });
  assert.equal(android.receipts(created.id)[0].id, attachmentId);
  const newer = await android.operation('transactions/add.json', { ...expense, time: time + 1, comment: 'Expense without a receipt' });
  await android.sync();

  const windows = nativeClient(post, { configured: false }, 'windows');
  const downloads = app.drive.stats().downloaded;
  await windows.connect(link);
  await windows.sync();
  assert.equal(windows.receipts(created.id)[0].id, attachmentId);
  const galleryPath = 'transactions/list.json?count=1&with_count=true&must_have_pictures=true';
  const gallery = await windows.operation(galleryPath + '&page=1');
  assert.deepEqual([gallery.totalCount, gallery.items[0]?.id, gallery.items[0]?.sourceAmount], [1, created.id, 12500]);
  assert.equal((await windows.operation(galleryPath + '&page=2')).items.length, 0);
  const localDate = new Date((time + 330 * 60) * 1000);
  const month = await windows.operation(`transactions/list/by_month.json?year=${localDate.getUTCFullYear()}&month=${localDate.getUTCMonth() + 1}&must_have_pictures=true`);
  assert.deepEqual(month.items.map(item => item.id), [created.id]);
  const unfiltered = await windows.operation('transactions/list.json?count=1&page=1&with_count=true');
  assert.deepEqual([unfiltered.totalCount, unfiltered.items[0]?.id], [2, newer.id]);
  assert.equal(app.drive.stats().downloaded, downloads);
  const image = await windows.preview(attachmentId);
  assert.equal(image.type, 'image/jpeg');
  assert.equal(Buffer.from(await image.arrayBuffer()).toString('base64'), receiptJpeg);

  const edited = { ...expense, id: created.id, sourceAmount: 14500, comment: 'Edited on Windows' };
  await windows.operation('transactions/modify.json', edited, { add: [], remove: [attachmentId] });
  await android.sync();
  assert.deepEqual(android.receipts(created.id), []);
  assert.equal((await android.operation(galleryPath + '&page=1')).totalCount, 0);
  await assert.rejects(android.preview(attachmentId), /unavailable/);
  const persisted = await android.operation('transactions/get.json?id=' + created.id);
  assert.equal(persisted.sourceAmount, edited.sourceAmount);
  assert.equal(persisted.comment, edited.comment);

  const savings = await android.operation('accounts/add.json', {
    ...categoryStyle, name: 'Savings', category: 1, type: 1, currency: 'INR', balance: '0', balanceTime: time - 3600
  });
  await android.sync();
  const transfer = await android.operation('transactions/add.json', {
    ...expense, type: 4, categoryId: categories[3][0].subCategories[0].id, destinationAccountId: savings.id,
    sourceAmount: 5000, destinationAmount: 5000, comment: 'Transfer with receipts'
  }, { add: [{ id: randomUUID(), photo }, { id: randomUUID(), photo }], remove: [] });
  const destinationGallery = await android.operation(galleryPath + '&page=1&account_ids=' + savings.id);
  assert.deepEqual([destinationGallery.totalCount, destinationGallery.items[0]?.id], [1, transfer.id]);
  assert.equal(app.drive.stats().downloaded, downloads + 1);
});
