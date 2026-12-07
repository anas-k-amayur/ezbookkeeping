import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createAppsScriptRuntime } from './runtime.mjs';

const enginePath = process.env.EZBK_TEST_ENGINE;
const engineRequired = { skip: !enginePath && 'Set EZBK_TEST_ENGINE to the native ledger engine executable.' };
const token = 'A'.repeat(43);

function runEngine(tables, path, payload, contentType = 'application/json') {
  const operation = {
    method: payload === undefined ? 'GET' : 'POST', path: `/api/v1/${path}`,
    headers: { 'Content-Type': contentType, 'X-Timezone-Offset': '330', 'X-Timezone-Name': 'Asia/Kolkata' },
    bodyBase64: payload === undefined ? '' : Buffer.from(Buffer.isBuffer(payload) ? payload : JSON.stringify(payload)).toString('base64')
  };
  const child = spawnSync(enginePath, [], {
    input: JSON.stringify({ tables, operation }), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30_000
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  const computed = JSON.parse(child.stdout);
  assert.equal(computed.error, undefined, `${path}: ${computed.error} ${child.stderr}`);
  return { operation, ...computed };
}

function resultBody(result) {
  const body = Buffer.from(result.bodyBase64, 'base64').toString('utf8');
  assert.equal(result.status, 200, body);
  return body;
}

function resultData(result) {
  const body = JSON.parse(resultBody(result));
  assert.equal(body.success, true, JSON.stringify(body));
  return body.result;
}

function connectLedger() {
  const app = createAppsScriptRuntime();
  app.connect(token);
  const snapshot = () => {
    const read = app.post({ action: 'read', token });
    assert.equal(read.ok, true, JSON.stringify(read));
    return read;
  };
  const prepare = (path, payload, state = snapshot()) => {
    const { operation, tables, result } = runEngine(state.tables, path, payload);
    assert.ok(tables, `${path} did not produce ledger tables: ${JSON.stringify(result)}`);
    const fingerprint = createHash('sha256').update(JSON.stringify(operation)).digest('hex');
    return { action: 'commit', token, revision: state.revision, requestId: randomUUID(), fingerprint, tables, result };
  };
  const commit = (path, payload) => {
    const result = app.post(prepare(path, payload));
    assert.equal(result.ok, true, JSON.stringify(result));
    return resultData(result.result);
  };
  const account = (name, balance = '0') => commit('accounts/add.json', {
    name, category: 1, type: 1, icon: '1', color: '2196F3', currency: 'INR', balance,
    balanceTime: Math.floor(Date.now() / 1000) - 3600
  });
  const category = (type, name) => {
    const base = { type, parentId: '0', icon: '1', color: '2196F3' };
    const parent = commit('transaction/categories/add.json', { ...base, name });
    return commit('transaction/categories/add.json', { ...base, name: `${name} child`, parentId: parent.id });
  };
  return { app, snapshot, prepare, commit, account, category };
}

function transaction(overrides) {
  return {
    type: 3, time: Math.floor(Date.now() / 1000), utcOffset: 330,
    destinationAccountId: '0', destinationAmount: 0, sourceAmount: 12500, comment: 'Android breakfast',
    ...overrides
  };
}

test('native engine and Apps Script share an INR expense across two snapshots', engineRequired, () => {
  const { app, snapshot, prepare, account, category } = connectLedger();
  assert.equal(resultData(runEngine(snapshot().tables, 'users/profile/get.json').result).defaultCurrency, 'INR');
  const wallet = account('Wallet');
  const food = category(2, 'Food');
  const expense = transaction({ categoryId: food.id, sourceAccountId: wallet.id });
  const create = prepare('transactions/add.json', expense);
  app.loseNextBatchResponse();
  app.post(create);
  const retry = app.post(create);
  assert.equal(retry.ok, true, JSON.stringify(retry));
  const created = resultData(retry.result);

  const android = snapshot();
  const windows = snapshot();
  assert.equal(android.tables.transaction.rows.length, 1);
  const uri = `transactions/get.json?id=${created.id}`;
  assert.equal(resultData(runEngine(windows.tables, uri).result).comment, expense.comment);
  const edit = { ...expense, id: created.id, sourceAmount: 14500, comment: 'Edited on Windows' };
  assert.equal(app.post(prepare('transactions/modify.json', edit, windows)).ok, true);
  assert.equal(app.post(prepare('transactions/modify.json', { ...edit, comment: 'Stale edit' }, android)).code, 'conflict');

  const resumed = snapshot();
  const updated = resultData(runEngine(resumed.tables, uri).result);
  assert.equal(updated.id, created.id);
  assert.equal(updated.sourceAmount, 14500);
  assert.equal(updated.comment, edit.comment);
  const cells = app.sheet('ezbk_transaction').rows[1].values;
  assert.equal(cells[resumed.tables.transaction.columns.indexOf('transaction_id')].userEnteredValue.stringValue, created.id);
  assert.equal(cells[resumed.tables.transaction.columns.indexOf('amount')].userEnteredValue.numberValue, 14500);

  app.revoke();
  assert.equal(app.post({ action: 'read', token }).code, 'unauthorized');
  assert.equal(app.post(create).code, 'unauthorized');
});

test('adding default categories fills missing trees and children without replacing existing categories', engineRequired, () => {
  const { snapshot, commit } = connectLedger();
  const operation = 'transaction/categories/add_batch.json';
  const create = (name, type, parentId = '0') => ({
    name, type, parentId, icon: '1', iconType: 0, color: '2196F3', comment: ''
  });
  const food = commit('transaction/categories/add.json', { ...create('Food & Drink', 2), color: '123456' });
  const restaurants = commit('transaction/categories/add.json', create('Restaurants', 2, food.id));
  const customChild = commit('transaction/categories/add.json', create('Office coffee', 2, food.id));
  const customRoot = commit('transaction/categories/add.json', create('Hobbies', 2));
  commit('transaction/categories/hide.json', { id: food.id, hidden: true });

  const defaults = {
    mergeExisting: true,
    categories: [
      { ...create('  food & drink  ', 2), subCategories: [create('restaurants', 2), create('Groceries', 2)] },
      { ...create('Transportation', 2), subCategories: [create('Public transit', 2)] }
    ]
  };
  assert.equal(commit(operation, defaults)[2].length, 2);
  const afterFirst = snapshot();
  assert.deepEqual(commit(operation, defaults), {});
  const afterRepeat = snapshot();
  assert.deepEqual(afterRepeat.tables.transaction_category, afterFirst.tables.transaction_category);

  const expenses = resultData(runEngine(afterRepeat.tables, 'transaction/categories/list.json').result)[2];
  assert.deepEqual(expenses.map(item => item.name), ['Food & Drink', 'Hobbies', 'Transportation']);
  assert.equal(expenses[0].id, food.id);
  assert.equal(expenses[0].color, food.color);
  assert.equal(expenses[0].hidden, true);
  assert.deepEqual(expenses[0].subCategories.map(item => item.name), ['Restaurants', 'Office coffee', 'Groceries']);
  assert.equal(expenses[0].subCategories[0].id, restaurants.id);
  assert.equal(expenses[0].subCategories[1].id, customChild.id);
  assert.equal(expenses[1].id, customRoot.id);
  assert.equal(expenses[2].subCategories[0].name, 'Public transit');
});

test('native engine transfers money, parses CSV and Excel, imports, exports and reconciles', engineRequired, () => {
  const { snapshot, commit, account, category } = connectLedger();
  const wallet = account('Wallet', '10000');
  const savings = account('Savings');
  const transfer = category(3, 'Transfers');
  const food = category(2, 'Food');
  const moved = commit('transactions/add.json', transaction({
    type: 4, categoryId: transfer.id, sourceAccountId: wallet.id, destinationAccountId: savings.id,
    sourceAmount: 2000, destinationAmount: 2000, comment: 'To savings'
  }));
  assert.equal(moved.destinationAccountId, savings.id);
  const transferState = snapshot().tables;
  const walletUpdated = resultData(runEngine(transferState, `accounts/get.json?id=${wallet.id}`).result);
  const savingsUpdated = resultData(runEngine(transferState, `accounts/get.json?id=${savings.id}`).result);
  assert.equal(Number(walletUpdated.balance), 8000);
  assert.equal(Number(savingsUpdated.balance), 2000);

  for (const [format, data] of [
    ['custom_csv', Buffer.from('Date,Amount\r\n2026-01-01,12.50\r\n')],
    ['custom_xls', readFileSync(new URL('../../upstream/testdata/simple_excel_file.xls', import.meta.url))],
    ['custom_xlsx', readFileSync(new URL('../../upstream/testdata/simple_excel_file.xlsx', import.meta.url))]
  ]) {
    const boundary = `ezbk-${randomUUID()}`;
    const buffer = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="fileType"\r\n\r\n${format}\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="fileEncoding"\r\n\r\nutf-8\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="transactions"\r\n` +
        'Content-Type: application/octet-stream\r\n\r\n'),
      data,
      Buffer.from(`\r\n--${boundary}--\r\n`)
    ]);
    const parsed = runEngine(snapshot().tables, 'transactions/parse_custom_file.json', buffer, `multipart/form-data; boundary=${boundary}`);
    assert.ok(resultData(parsed.result), format);
    assert.equal(parsed.tables, undefined);
  }

  const imported = commit('transactions/import.json', {
    transactions: [transaction({ categoryId: food.id, sourceAccountId: wallet.id, comment: 'Imported lunch' })],
    clientSessionId: randomUUID()
  });
  assert.equal(imported.importedCount, 1);
  const tables = snapshot().tables;
  const exported = runEngine(tables, 'data/export.csv').result;
  const csv = resultBody(exported);
  assert.match(csv, /Imported lunch/);
  assert.match(csv, /To savings/);
  assert.match(exported.disposition, /attachment/);
  assert.ok(resultData(runEngine(tables, `transactions/reconciliation_statements.json?account_id=${wallet.id}`).result));
});

test('the shared recurrence checkpoint deduplicates scheduled transactions', engineRequired, () => {
  const { app, snapshot, prepare, account, category } = connectLedger();
  const wallet = account('Wallet');
  const food = category(2, 'Food');
  const comment = 'Daily lunch';
  const create = prepare('transaction/templates/add.json', {
    ...transaction({ comment, categoryId: food.id, sourceAccountId: wallet.id }),
    templateType: 2, name: 'Lunch', scheduledFrequencyType: 3, scheduledFrequency: '1', timeZone: 'UTC', utcOffset: 0
  });
  resultData(create.result);

  // Make a past scheduled occurrence eligible without waiting for the real clock to advance a day.
  const { columns, rows } = create.tables.transaction_template;
  const slot = 15 * 60;
  const day = 24 * 60 * 60;
  const last = Math.floor(snapshot().serverTime / slot) * slot - slot;
  const due = last - 60 * 60;
  rows[0][columns.indexOf('scheduled_at')] = String(due % day / 60);
  rows[0][columns.indexOf('created_unix_time')] = String(due - 60);
  assert.equal(app.post(create).ok, true);

  const state = snapshot();
  const path = 'internal/ledger/schedule.json';
  const scheduled = runEngine(state.tables, path, Buffer.alloc(0)).tables;
  assert.ok(scheduled);
  const request = {
    action: 'commit', token, revision: state.revision, requestId: randomUUID(), fingerprint: 'a'.repeat(64),
    tables: scheduled, result: { status: 200, bodyBase64: 'dHJ1ZQ==', contentType: 'application/json', disposition: '' }
  };
  assert.equal(app.post(request).ok, true);
  assert.equal(app.post({ ...request, requestId: randomUUID() }).code, 'conflict');

  const after = snapshot();
  const next = runEngine(after.tables, path, Buffer.alloc(0)).tables ?? after.tables;
  const posted = next.transaction.rows.filter(row => row[next.transaction.columns.indexOf('comment')] === comment);
  assert.equal(posted.length, 1);
});
