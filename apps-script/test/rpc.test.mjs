import assert from 'node:assert/strict';
import test from 'node:test';
import { createAppsScriptRuntime } from './runtime.mjs';

const token = 'A'.repeat(43);
const rotated = 'B'.repeat(43);
const result = { status: 200, bodyBase64: 'eyJzdWNjZXNzIjp0cnVlfQ==', contentType: 'application/json', disposition: '' };
const id = '160000000000000001';
const columns = ['transaction_id', 'amount', 'currency', 'comment'];

function transactions(amount) {
  return { transaction: { columns, rows: [[id, amount, 'INR', '=2+2']] } };
}

function change({ key = 'first_operation_01', revision = 0, amount = '12345', fingerprint = 'a'.repeat(64) } = {}) {
  return { action: 'commit', token, requestId: key, fingerprint, revision, tables: transactions(amount), result };
}

function receipt({ requestId, fingerprint }) {
  return { action: 'receipt', token, requestId, fingerprint };
}

function read(app, credential = token) {
  const { serverTime, ...snapshot } = app.post({ action: 'read', token: credential });
  assert.ok(Number.isSafeInteger(serverTime));
  return snapshot;
}

test('only the active token can reach the owner-bound sheet', () => {
  const app = createAppsScriptRuntime();
  assert.equal(app.get().code, 'invalid_request');
  assert.equal(app.post({ action: 'read', token }).code, 'unauthorized');
  assert.deepEqual(app.stats(), { sheetReads: 0, writes: 0 });
  assert.match(app.connect(token), /^https:\/\/script\.google\.com\/macros\/s\/[^/]+\/exec#/);
  assert.equal(Object.values(app.properties()).includes(token), false);
  assert.deepEqual(read(app), { ok: true, revision: 0, tables: {} });
  const before = app.stats();

  assert.equal(app.post({ action: 'read', token: rotated }).code, 'unauthorized');
  assert.equal(app.post({ ...change(), token: rotated }).code, 'unauthorized');
  assert.deepEqual(app.stats(), before);

  app.revoke();
  assert.equal(app.post({ action: 'read', token }).code, 'unauthorized');
  assert.equal(app.post(change()).code, 'unauthorized');
  assert.deepEqual(app.stats(), before);

  app.connect(rotated);
  assert.equal(app.post({ action: 'read', token }).code, 'unauthorized');
  assert.deepEqual(read(app, rotated), { ok: true, revision: 0, tables: {} });
});

test('exchanges an INR transaction, fences a stale edit, and stores exact cells', () => {
  const app = createAppsScriptRuntime();
  app.connect(token);
  const a = app.post({ action: 'read', token });
  const b = app.post({ action: 'read', token });

  assert.deepEqual(app.post(change({ revision: a.revision })), { ok: true, revision: 1, result });
  assert.equal(app.post(change({ key: 'second_operation_02', revision: b.revision })).code, 'conflict');
  assert.deepEqual(read(app), { ok: true, revision: 1, tables: transactions('12345') });
  const edited = change({ key: 'second_operation_02', revision: 1, amount: '13250' });
  assert.deepEqual(app.post(edited), { ok: true, revision: 2, result });
  assert.deepEqual(read(app), { ok: true, revision: 2, tables: transactions('13250') });
  const [idCell, amountCell, currencyCell, commentCell] = app.sheet('ezbk_transaction').rows[1].values;
  assert.deepEqual(idCell.userEnteredValue, { stringValue: id });
  assert.deepEqual(amountCell.userEnteredValue, { numberValue: 13250 });
  assert.deepEqual(currencyCell.userEnteredValue, { stringValue: 'INR' });
  assert.deepEqual(commentCell.userEnteredValue, { stringValue: '=2+2' });
  assert.equal(app.sheet('_ezbk_write_receipts').rows.length, 3);
});

test('returns the stored result when a successful save is retried after losing its response', () => {
  const app = createAppsScriptRuntime();
  app.connect(token);
  const save = change();
  app.loseNextBatchResponse();
  app.post(save);

  assert.deepEqual(app.post(receipt(save)), { ok: true, found: true, revision: 1, result });
  assert.deepEqual(app.post(save), { ok: true, revision: 1, result });
  assert.equal(app.post({ ...save, fingerprint: 'b'.repeat(64) }).code, 'request_id_reused');
  assert.deepEqual(read(app), { ok: true, revision: 1, tables: transactions('12345') });
  assert.equal(app.sheet('_ezbk_write_receipts').rows.length, 2);
  assert.equal(app.stats().writes, 2);
});

test('a delayed write rejected by the revision fence cannot overwrite a competing batch', () => {
  const app = createAppsScriptRuntime();
  app.connect(token);
  const delayed = change();
  const competing = change({ key: 'competing_operation', amount: '880' });
  app.delayNextBatch();
  assert.equal(app.post(delayed).code, 'unavailable');
  assert.deepEqual(app.post(receipt(delayed)), { ok: true, found: false });
  assert.deepEqual(app.post(competing), { ok: true, revision: 1, result });
  assert.throws(app.applyDelayedBatch, /Missing sheet ID/);
  assert.equal(app.post(delayed).code, 'conflict');
  assert.deepEqual(read(app), { ok: true, revision: 1, tables: transactions('880') });
  assert.equal(app.sheet('_ezbk_write_receipts').rows.length, 2);
});

test('validates integral amounts and atomically clears removed rows', () => {
  const app = createAppsScriptRuntime();
  app.connect(token);
  assert.equal(app.post(change({ amount: '123.01' })).code, 'invalid_request');
  assert.equal(app.post(change({ amount: 123.01 })).code, 'invalid_request');
  assert.equal(app.stats().writes, 1);
  assert.equal(app.post(change()).ok, true);

  const tables = { transaction: { columns, rows: [] } };
  const cleared = change({ key: 'delete_operation_01', revision: 1 });
  assert.equal(app.post({ ...cleared, tables }).ok, true);
  assert.deepEqual(read(app), { ok: true, revision: 2, tables });
  assert.equal(app.sheet('ezbk_transaction').rows.length, 1);
});

test('round-trips a receipt that spans multiple spreadsheet cells', () => {
  const app = createAppsScriptRuntime();
  app.connect(token);
  const save = { ...change(), result: { comment: 'x'.repeat(35987) + '🙂'.repeat(20000) } };
  assert.deepEqual(app.post(save), { ok: true, revision: 1, result: save.result });
  assert.deepEqual(app.post(receipt(save)), { ok: true, found: true, revision: 1, result: save.result });
  assert.ok(app.sheet('_ezbk_write_receipts').rows.length > 2);
});

test('reads and updates a large ledger without loading its full Advanced Sheets grid', () => {
  const app = createAppsScriptRuntime({ maxAdvancedCells: 2048 });
  app.connect(token);
  const largeColumns = [...columns, 'description', 'hidden', 'optional_value',
    ...Array.from({ length: 18 }, (_, index) => `field_${index + 1}`)];
  const largeRows = Array.from({ length: 3340 }, (_, index) => [
    String(160000000000000001n + BigInt(index)),
    index % 2 === 0 ? String(index + 12345) : index + 12345,
    'INR',
    index % 2 === 0 ? '=2+2' : '',
    index % 2 === 0 ? null : 'a literal description',
    index % 3 === 0,
    index % 2 === 0 ? '' : null,
    ...Array(17).fill('0'),
    index % 2 === 0 ? null : ''
  ]);
  const tables = { transaction: { columns: largeColumns, rows: largeRows } };
  const save = { ...change(), tables };
  assert.deepEqual(app.post(save), { ok: true, revision: 1, result });

  const beforeRotation = app.gridStats();
  assert.match(app.connect(rotated), /#B+$/);
  const afterRotation = app.gridStats();
  assert.equal(afterRotation.nativeRangeReads, beforeRotation.nativeRangeReads);
  assert.ok(afterRotation.advancedGridCells - beforeRotation.advancedGridCells <= 2);
  assert.equal(app.post({ action: 'read', token }).code, 'unauthorized');

  const snapshot = read(app, rotated);
  assert.deepEqual(snapshot, { ok: true, revision: 1, tables });
  assert.ok(app.gridStats().nativeRangeReads > afterRotation.nativeRangeReads);
  const savedCell = app.sheet('ezbk_transaction').rows[1].values[1];
  assert.deepEqual(savedCell, { userEnteredValue: { numberValue: 12345 }, note: 'ezbk:integer' });

  const updatedTables = structuredClone(tables);
  updatedTables.transaction.rows[3300][1] = '98765';
  const reorderedTables = {
    transaction: { columns: largeColumns, rows: [...updatedTables.transaction.rows].reverse() }
  };
  const update = { ...change({ key: 'large_ledger_update_01', revision: 1 }),
    token: rotated, tables: reorderedTables };
  assert.deepEqual(app.post(update), { ok: true, revision: 2, result });
  assert.deepEqual(read(app, rotated), { ok: true, revision: 2, tables: updatedTables });

  app.editCell('ezbk_transaction', 3341, 4, { userEnteredValue: { formulaValue: '=2+2' }, effectiveValue: 4 });
  assert.equal(app.post({ action: 'read', token: rotated }).code, 'unavailable');
});

test('preserves existing keyed row order while accepting additions, removals and edits', () => {
  const app = createAppsScriptRuntime();
  app.connect(token);
  const accountColumns = ['account_id', 'name'];
  const original = { account: { columns: accountColumns, rows: [['3', 'cash'], ['1', 'card'], ['2', 'bank']] } };
  assert.equal(app.post({ ...change(), tables: original }).ok, true);

  const rows = [['1', 'credit card'], ['4', 'savings'], ['3', 'cash']];
  const update = change({ key: 'reordered_account_update', revision: 1 });
  assert.equal(app.post({ ...update, tables: { account: { columns: accountColumns, rows } } }).ok, true);
  assert.deepEqual(read(app).tables.account.rows, [rows[2], rows[0], rows[1]]);

  const duplicateKeys = [['4', 'savings'], ['3', 'cash'], ['3', 'cash duplicate']];
  const duplicates = change({ key: 'duplicate_account_keys', revision: 2 });
  assert.equal(app.post({ ...duplicates, tables: { account: { columns: accountColumns, rows: duplicateKeys } } }).ok, true);
  assert.deepEqual(read(app).tables.account.rows, duplicateKeys);
});

test('keeps raw numeric values when a large ledger contains a date-formatted cell', () => {
  const app = createAppsScriptRuntime({ maxAdvancedCells: 2050 });
  app.connect(token);
  const rows = Array.from({ length: 1026 }, (_, index) => [
    String(160000000000000001n + BigInt(index)), '12345', 'INR', '=2+2'
  ]);
  const tables = { transaction: { columns, rows } };
  assert.deepEqual(app.post({ ...change(), tables }), { ok: true, revision: 1, result });
  app.editCell('ezbk_transaction', 513, 2, {
    userEnteredValue: { numberValue: 12345 },
    effectiveValue: new Date('2023-02-01T00:00:00Z'),
    note: 'ezbk:integer'
  });

  assert.deepEqual(read(app), { ok: true, revision: 1, tables });
  assert.ok(app.gridStats().advancedGridCells > app.gridStats().nativeRangeReads);
});
