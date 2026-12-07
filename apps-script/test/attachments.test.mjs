import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { receiptJpeg as jpeg } from './receipt-drive.mjs';
import { createAppsScriptRuntime } from './runtime.mjs';

// A different synthetic 2 x 2 JPEG without EXIF.
const differentJpeg = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABQf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCOgLkCf//Z';
const token = 'A'.repeat(43);
const revokedToken = 'B'.repeat(43);
const uploadId = 'receipt_upload_key_1';
const transactionId = '8273541827471234567';
const secondTransactionId = '8273541827471234568';
const result = { status: 200, bodyBase64: 'eyJzdWNjZXNzIjp0cnVlfQ==', contentType: 'application/json' };
const transactionColumns = ['transaction_id', 'uid', 'deleted', 'amount'];
const fingerprint = value => createHash('sha256').update(value).digest('hex');
const jpegSize = Buffer.from(jpeg, 'base64').length;

function transactions({ deleted = '0', amount = '12000' } = {}) {
  return { transaction: { columns: transactionColumns, rows: [[transactionId, '12', deleted, amount]] } };
}

function read(app, includeAttachments = true) {
  const request = includeAttachments ? { includeAttachments: true } : {};
  const reply = app.post({ action: 'read', token, ...request });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply;
}

function upload(app, id = uploadId, dataBase64 = jpeg) {
  return app.post({ action: 'attachment_upload', uploadId: id, dataBase64, token });
}

function preview(app, attachmentId) {
  return app.post({ action: 'attachment_preview', attachmentId, token });
}

function operation(requestId, revision, tables, attachmentChanges) {
  return {
    action: 'commit', token, requestId, revision, tables, fingerprint: fingerprint(requestId), result,
    ...(attachmentChanges !== undefined ? { attachmentChanges } : {})
  };
}

function commit(app, requestId, revision, tables, attachmentChanges) {
  const reply = app.post(operation(requestId, revision, tables, attachmentChanges));
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply;
}

function setup() {
  const app = createAppsScriptRuntime();
  app.connect(token);
  app.setupReceipts();
  return app;
}

function link(id = uploadId, transaction = transactionId) {
  return { link: [{ uploadId: id, transactionId: transaction }], remove: [] };
}

test('Drive authorization only adds app-file scope and fixed-endpoint fetching', () => {
  const manifest = JSON.parse(readFileSync(new URL('../appsscript.json', import.meta.url)));
  assert.deepEqual(manifest.oauthScopes.filter(scope => scope.includes('/auth/drive')), [
    'https://www.googleapis.com/auth/drive.file'
  ]);
  assert.ok(manifest.oauthScopes.includes('https://www.googleapis.com/auth/script.external_request'));
  assert.ok(manifest.dependencies.enabledAdvancedServices.some(service =>
    service.userSymbol === 'Drive' && service.version === 'v3' && service.serviceId === 'drive'
  ));
});

test('only the spreadsheet owner enables receipts and invalid credentials cannot access storage', () => {
  const app = createAppsScriptRuntime();
  app.connect(token);
  assert.equal(read(app).attachmentCapabilities.enabled, false);
  const beforeSetup = app.drive.stats();
  assert.throws(app.setupReceiptsAsVisitor, /owner/);
  assert.deepEqual(app.drive.stats(), beforeSetup);
  assert.equal(upload(app).ok, false);
  app.setupReceipts();
  const capabilities = read(app).attachmentCapabilities;
  assert.deepEqual(capabilities, { enabled: true, maxBytes: 1048576, maxPictures: 5 });
  const before = app.drive.stats();
  const sheetStats = app.stats();
  for (const rpc of [
    { action: 'read', includeAttachments: true },
    { action: 'attachment_upload', uploadId, dataBase64: jpeg },
    { action: 'attachment_preview', attachmentId: uploadId },
    { action: 'attachment_cleanup', attachmentIds: [uploadId] },
    operation('unauthorized_commit', 0, transactions(), link())
  ]) {
    assert.equal(app.post({ ...rpc, token: revokedToken }).code, 'unauthorized');
  }
  app.revoke();
  assert.equal(upload(app).code, 'unauthorized');
  assert.equal(preview(app, uploadId).code, 'unauthorized');
  assert.deepEqual(app.drive.stats(), before);
  assert.deepEqual(app.stats(), sheetStats);
});

test('an interrupted upload recovers without creating another private receipt', () => {
  const app = setup();
  const beforeUpload = app.drive.stats();
  app.drive.loseNextCreateResponse();
  upload(app);

  const retried = upload(app);
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.equal(retried.mimeType, 'image/jpeg');
  assert.equal(retried.size, jpegSize);
  assert.deepEqual(upload(app), retried);
  assert.equal(upload(app, uploadId, differentJpeg).ok, false);
  assert.equal(preview(app, retried.id).ok, false);
  assert.deepEqual(read(app).attachments, []);
  assert.equal(read(app).revision, 0, 'Staging does not advance the transaction revision');
  assert.equal(app.drive.stats().created - beforeUpload.created, 1);
  const file = app.drive.files().find(file => file.mimeType === 'image/jpeg');
  assert.notEqual(file.id, retried.id, 'Public receipt IDs are separate from storage IDs');
  assert.equal(preview(app, file.id).ok, false);
});

test('attachment metadata and the transaction become visible in the same fenced write', () => {
  const app = setup();
  const staged = upload(app);
  assert.equal(staged.ok, true, JSON.stringify(staged));

  const wrong = operation('wrong_transaction_01', 0, transactions(), link(uploadId, secondTransactionId));
  assert.equal(app.post(wrong).ok, false);
  assert.equal(read(app).revision, 0);
  const save = operation('link_transaction_01', 0, transactions(), link());
  app.loseNextBatchResponse();
  app.post(save);
  const beforeRetry = app.drive.stats();
  assert.equal(app.post(save).ok, true);
  assert.deepEqual(app.drive.stats(), beforeRetry);
  const ledger = read(app);
  assert.equal(ledger.revision, 1);
  assert.deepEqual(ledger.tables, transactions());
  assert.deepEqual(ledger.attachments, [{
    id: staged.id, transactionId, mimeType: 'image/jpeg', size: jpegSize
  }]);
  assert.deepEqual(preview(app, staged.id), { ...staged, dataBase64: jpeg });

  const file = app.drive.files().find(file => file.mimeType === 'image/jpeg');
  app.drive.share(file.id, { type: 'anyone', role: 'reader' });
  const downloads = app.drive.stats().downloaded;
  assert.equal(preview(app, staged.id).ok, false);
  assert.equal(app.drive.stats().downloaded, downloads);
  app.drive.unshare(file.id);
  assert.equal(preview(app, staged.id).dataBase64, jpeg);
  app.drive.setParents(file.id, ['independent_drive_folder']);
  const afterUnshare = app.drive.stats().downloaded;
  assert.equal(preview(app, staged.id).ok, false);
  assert.equal(app.drive.stats().downloaded, afterUnshare);
});

test('a delayed attachment write cannot link the photo after a competing save', () => {
  const app = setup();
  assert.equal(upload(app).ok, true);
  const delayed = operation('delayed_link_receipt_01', 0, transactions(), link());
  app.delayNextBatch();
  assert.equal(app.post(delayed).code, 'unavailable');
  assert.deepEqual(read(app).attachments, []);

  const competing = transactions({ amount: '16000' });
  commit(app, 'competing_receipt_save', 0, competing);
  assert.throws(app.applyDelayedBatch, /Missing sheet ID/);
  assert.equal(app.post(delayed).code, 'conflict');
  assert.deepEqual(read(app).attachments, []);
  assert.equal(preview(app, uploadId).ok, false);

  commit(app, 'resolved_receipt_link', 1, competing, link());
  assert.equal(preview(app, uploadId).dataBase64, jpeg);
});

test('the server rejects malformed and oversized media before creating a Drive file', () => {
  const app = setup();
  const before = app.drive.stats();
  const broken = [
    'not even valid base64 %',
    Buffer.from('not a JPEG').toString('base64'),
    Buffer.from(jpeg, 'base64').subarray(0, 20).toString('base64'),
    'A'.repeat(Math.ceil(1048577 / 3) * 4)
  ];
  for (const bytes of broken) {
    assert.equal(upload(app, uploadId, bytes).ok, false);
  }
  assert.equal(app.drive.stats().created, before.created);
  assert.equal(app.drive.stats().reserved, before.reserved);
});

test('capability limit prevents committing more than five photos to one transaction', () => {
  const app = setup();
  const photoIds = Array.from({ length: 6 }, (_, index) => 'test_receipt_count_' + index);
  for (const id of photoIds) {
    const staged = upload(app, id);
    assert.equal(staged.ok, true, JSON.stringify(staged));
  }
  const add = ids => ({ link: ids.map(uploadId => ({ uploadId, transactionId })), remove: [] });
  const first = operation('six_attachments_commit', 0, transactions(), add(photoIds));
  assert.equal(app.post(first).ok, false);
  assert.equal(read(app).revision, 0);
  assert.deepEqual(read(app).attachments, []);
  commit(app, 'five_attachments_commit', 0, transactions(), add(photoIds.slice(0, 5)));
  assert.equal(read(app).attachments.length, 5);
  assert.equal(preview(app, photoIds[5]).ok, false);
});

test('old clients can edit transaction data without losing attachments or calling Drive', () => {
  const app = setup();
  const staged = upload(app);
  assert.equal(staged.ok, true, JSON.stringify(staged));
  commit(app, 'initial_linked_operation', 0, transactions(), link());
  const before = app.drive.stats();

  const originalClient = read(app, false);
  assert.equal(Object.hasOwn(originalClient, 'attachments'), false);
  assert.equal(Object.hasOwn(originalClient, 'attachmentCapabilities'), false);
  assert.deepEqual(originalClient.tables, transactions());
  const metadataBefore = read(app).attachments;
  commit(app, 'legacy_transaction_edit', 1, transactions({ amount: '13000' }));
  const metadataAfter = read(app).attachments;
  assert.deepEqual(metadataAfter, metadataBefore);
  assert.deepEqual(app.drive.stats(), before);

  commit(app, 'legacy_delete_transaction', 2, transactions({ deleted: '1' }));
  assert.deepEqual(app.drive.stats(), before);
  assert.deepEqual(read(app).attachments, []);
  assert.equal(preview(app, staged.id).ok, false, 'Old clients only need to delete the transaction');
  assert.equal(app.drive.stats().downloaded, before.downloaded);
});

test('a stale removal leaves the photo accessible until a successful transaction commit', () => {
  const app = setup();
  const staged = upload(app);
  assert.equal(staged.ok, true, JSON.stringify(staged));
  commit(app, 'initial_staged_receipt', 0, transactions(), link());
  const removal = { link: [], remove: [staged.id] };
  assert.equal(app.post(operation('stale_remove_photo', 0, transactions(), removal)).code, 'conflict');
  assert.equal(preview(app, staged.id).dataBase64, jpeg);

  const file = app.drive.files().find(file => file.mimeType === 'image/jpeg');
  commit(app, 'remove_receipt_photo', 1, transactions(), removal);
  assert.deepEqual(read(app).attachments, []);
  assert.equal(preview(app, staged.id).ok, false);
  assert.equal(app.drive.file(file.id).trashed, false);

  app.drive.failNextTrash();
  const cleanup = { action: 'attachment_cleanup', attachmentIds: [staged.id], token };
  app.post(cleanup);
  assert.equal(app.drive.file(file.id).trashed, false);
  assert.equal(preview(app, staged.id).ok, false);
  assert.equal(app.post(cleanup).ok, true);
  assert.equal(app.drive.file(file.id).trashed, true);
});

test('normal snapshots of large ledgers only carry small attachment metadata', () => {
  const app = createAppsScriptRuntime({ maxAdvancedCells: 2048 });
  app.connect(token);
  app.setupReceipts();
  const now = Date.now();
  app.appendSheetValues('_ezbk_drive_receipts', Array.from({ length: 550 }, (_, index) => [
    'reserved', 'synthetic_upload_' + index, 'synthetic_file_' + index, '', jpegSize,
    'a'.repeat(64), 'b'.repeat(32), now
  ]));
  assert.equal(upload(app).ok, true);
  const columns = [...transactionColumns, ...Array.from({ length: 21 }, (_, index) => 'more_' + index)];
  const rows = Array.from({ length: 3340 }, (_, index) => [
    String(BigInt(transactionId) + BigInt(index)), '12', '0', '12000', ...Array(21).fill('0')
  ]);
  const tables = { transaction: { columns, rows } };
  commit(app, 'large_commit_with_receipt', 0, tables, link());
  const before = app.drive.stats();
  const snapshot = read(app);
  assert.deepEqual(snapshot.tables, tables);
  assert.equal(snapshot.attachments.length, 1);
  assert.equal(snapshot.attachments[0].size, jpegSize);
  assert.equal(JSON.stringify(snapshot).includes(jpeg), false);
  assert.deepEqual(app.drive.stats(), before);
  assert.ok(app.gridStats().nativeRangeReads > 0);
});
