const ATTACHMENT_TAB = '_ezbk_drive_receipts';
const ATTACHMENT_HEADER = ['event', 'upload_id', 'file_id', 'transaction_id', 'size', 'fingerprint', 'md5', 'created_at'];
const ATTACHMENT_FOLDER = 'receiptDriveFolder';
const ATTACHMENT_SETUP_FOLDER = 'receiptDrivePendingFolder';
const ATTACHMENT_FOLDER_MIME = 'application/vnd.google-apps.folder';
const ATTACHMENT_MIME = 'image/jpeg';
const ATTACHMENT_MAX_BYTES = 1024 * 1024;
const ATTACHMENT_MAX_EDGE = 2400;
const ATTACHMENT_MAX_COUNT = 5;
const ATTACHMENT_MAX_CHANGES = 200;
const ATTACHMENT_STALE_MS = 7 * 24 * 60 * 60 * 1000;
const ATTACHMENT_DRIVE_ID = /^[A-Za-z0-9_-]{10,128}$/;
const ATTACHMENT_TRANSACTION_ID = /^[1-9][0-9]{0,19}$/;
const ATTACHMENT_MD5 = /^[a-f0-9]{32}$/;
const ATTACHMENT_FIELDS = 'id,mimeType,ownedByMe,trashed,parents,driveId,appProperties,size,md5Checksum';

function receiptCapabilities_() {
  return {
    enabled: Boolean(receiptFolderId_()),
    maxBytes: ATTACHMENT_MAX_BYTES,
    maxPictures: ATTACHMENT_MAX_COUNT
  };
}

function receiptFolderId_() {
  return PropertiesService.getScriptProperties().getProperty(ATTACHMENT_FOLDER);
}

function receiptOwnerProperties_(spreadsheetId) {
  const properties = PropertiesService.getScriptProperties();
  if (properties.getProperty(LEDGER_ID) !== spreadsheetId) {
    throw new Error('Set up the spreadsheet connection before enabling or managing transaction pictures.');
  }
  return properties;
}

function setupReceiptAttachments() {
  const spreadsheetId = ownerSpreadsheet_().getId();
  return withLock_(() => {
    const properties = receiptOwnerProperties_(spreadsheetId);
    const existing = receiptFolderId_();
    const layout = readLayout_(spreadsheetId);
    if (existing) {
      receiptRequirePrivateFolder_(existing, spreadsheetId);
      receiptReadJournal_(spreadsheetId, layout);
      return { enabled: true };
    }

    let folderId = properties.getProperty(ATTACHMENT_SETUP_FOLDER);
    if (!folderId) {
      folderId = receiptGenerateDriveId_();
      properties.setProperties({ [ATTACHMENT_SETUP_FOLDER]: folderId });
    }
    const appProperties = { ezbkReceiptLedger: spreadsheetId };
    try {
      Drive.Files.create({
        id: folderId,
        name: 'ezBookkeeping receipts',
        mimeType: ATTACHMENT_FOLDER_MIME,
        appProperties
      });
    } catch (_) {
      // The server may have created the folder before the response was lost.
    }
    receiptRequirePrivateFolder_(folderId, spreadsheetId);

    if (!layout.has(ATTACHMENT_TAB)) {
      const sheetId = unusedSheetId_(ATTACHMENT_TAB, layout);
      const requests = [
        addTab_(sheetId, ATTACHMENT_TAB, 32, ATTACHMENT_HEADER.length, true, true),
        updateCells_(sheetId, 0, 1, ATTACHMENT_HEADER.length, [ATTACHMENT_HEADER])
      ];
      try {
        Sheets.Spreadsheets.batchUpdate({ requests }, spreadsheetId);
      } catch (_) {
        receiptReadJournal_(spreadsheetId);
      }
    } else {
      receiptReadJournal_(spreadsheetId, layout);
    }
    properties.setProperties({ [ATTACHMENT_FOLDER]: folderId });
    properties.deleteProperty(ATTACHMENT_SETUP_FOLDER);
    return { enabled: true };
  });
}

function receiptGenerateDriveId_() {
  const generated = Drive.Files.generateIds({ count: 1, space: 'drive', type: 'files' });
  const id = generated.ids && generated.ids[0];
  if (typeof id !== 'string' || !ATTACHMENT_DRIVE_ID.test(id)) {
    receiptUnavailable_();
  }
  return id;
}

function receiptUnavailable_() {
  fail_('attachment_unavailable', 'Receipt storage is unavailable. Ask the spreadsheet owner to check the private Drive folder.');
}

function receiptNotFound_() {
  fail_('attachment_not_found', 'The receipt is no longer available.');
}

function receiptPrivateDriveFile_(id) {
  if (!ATTACHMENT_DRIVE_ID.test(id)) {
    receiptUnavailable_();
  }
  const file = Drive.Files.get(id, { fields: ATTACHMENT_FIELDS });
  if (file.id !== id || file.ownedByMe !== true || file.driveId) {
    receiptUnavailable_();
  }
  const response = Drive.Permissions.list(id, {
    pageSize: 2,
    fields: 'nextPageToken,permissions(type,role,deleted)'
  });
  const permissions = response.permissions || [];
  if (response.nextPageToken || permissions.length !== 1 || permissions[0].deleted ||
      permissions[0].type !== 'user' || permissions[0].role !== 'owner') {
    receiptUnavailable_();
  }
  return file;
}


function receiptReadJournal_(spreadsheetId, layout = readLayout_(spreadsheetId)) {
  const tab = layout.get(ATTACHMENT_TAB);
  if (!tab) {
    receiptUnavailable_();
  }
  const entries = new Map();
  for (let start = 1; start <= tab.gridProperties.rowCount; start += BULK_TABLE_ROWS) {
    const end = Math.min(tab.gridProperties.rowCount, start + BULK_TABLE_ROWS - 1);
    const range = "'" + ATTACHMENT_TAB + "'!A" + start + ':H' + end;
    const rows = Sheets.Spreadsheets.Values.get(spreadsheetId, range, { valueRenderOption: 'UNFORMATTED_VALUE' }).values || [];
    if (start === 1) {
      const header = rows.shift();
      if (!header || header.length !== ATTACHMENT_HEADER.length ||
          ATTACHMENT_HEADER.some((name, index) => name !== header[index])) {
        receiptUnavailable_();
      }
    }
    receiptApplyJournalRows_(entries, rows);
  }
  return { sheetId: tab.sheetId, entries };
}

function receiptApplyJournalRows_(entries, rows) {
  const preceding = { uploaded: ['reserved'], linked: ['uploaded'],
    removed: ['reserved', 'uploaded', 'linked'], trashed: ['removed'] };
  for (const row of rows) {
    if (!row.length) {
      continue;
    }
    const [status, id, fileId, transactionId, size, fingerprint, md5, createdAt] = row;
    if (row.length !== ATTACHMENT_HEADER.length || !REQUEST_ID.test(id) || !ATTACHMENT_DRIVE_ID.test(fileId) ||
        !Number.isSafeInteger(size) || size < 1 || size > ATTACHMENT_MAX_BYTES || !HASH.test(fingerprint) ||
        !ATTACHMENT_MD5.test(md5) || !Number.isSafeInteger(createdAt) || createdAt < 1 ||
        (transactionId && !ATTACHMENT_TRANSACTION_ID.test(transactionId)) ||
        (status === 'linked' && !transactionId)) {
      receiptUnavailable_();
    }
    const entry = entries.get(id);
    if (status === 'reserved') {
      if (!entry) {
        entries.set(id, { status, id, fileId, transactionId, size, fingerprint, md5, createdAt });
      }
      // A timed-out Sheets append may land late. The first reservation is canonical.
      continue;
    }
    if (!entry || entry.fileId !== fileId || entry.size !== size || entry.fingerprint !== fingerprint ||
        entry.md5 !== md5 || entry.createdAt !== createdAt) {
      receiptUnavailable_();
    }
    if (status === 'uploaded' && entry.status !== 'reserved') {
      continue;
    }
    if (status === entry.status && transactionId === entry.transactionId) {
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(preceding, status) || !preceding[status].includes(entry.status) ||
        (status !== 'linked' && transactionId !== entry.transactionId)) {
      receiptUnavailable_();
    }
    entry.status = status;
    entry.transactionId = transactionId;
  }
}

function receiptAppendEvents_(sheetId, entries) {
  return { appendCells: {
    sheetId,
    fields: 'userEnteredValue',
    rows: entries.map(entry => {
      const row = [entry.status, entry.id, entry.fileId, entry.transactionId, entry.size, entry.fingerprint,
        entry.md5, entry.createdAt];
      return { values: row.map(value => encodeCell_(value)) };
    })
  } };
}

function receiptWriteEvents_(spreadsheetId, journal, entries) {
  const requests = [receiptAppendEvents_(journal.sheetId, entries)];
  Sheets.Spreadsheets.batchUpdate({ requests }, spreadsheetId);
}

function receiptActiveTransactions_(table) {
  const active = new Set();
  if (!table) {
    return active;
  }
  const idIndex = table.columns.indexOf('transaction_id');
  const deletedIndex = table.columns.indexOf('deleted');
  if (idIndex < 0 || deletedIndex < 0) {
    receiptUnavailable_();
  }
  for (const row of table.rows) {
    if (receiptTransactionActive_(row[deletedIndex])) {
      active.add(String(row[idIndex]));
    }
  }
  return active;
}

function receiptTransactionActive_(deleted) {
  return deleted === '0' || deleted === 0 || deleted === 'false' || deleted === false;
}

function receiptMetadata_(entry) {
  return { id: entry.id, transactionId: entry.transactionId, mimeType: ATTACHMENT_MIME, size: entry.size };
}

function receiptReadMetadata_(spreadsheetId, state) {
  if (!receiptFolderId_()) {
    return [];
  }
  const journal = receiptReadJournal_(spreadsheetId, state.layout);
  if (revisionTab_(readLayout_(spreadsheetId))?.sheetId !== state.sheetId) {
    fail_('conflict', 'The shared ledger changed while loading its receipts. Refresh and try again.');
  }
  const active = receiptActiveTransactions_(state.tables.transaction);
  return [...journal.entries.values()].filter(entry => entry.status === 'linked' && active.has(entry.transactionId))
    .map(receiptMetadata_);
}

function receiptCommitChanges_(request) {
  const changes = request.attachmentChanges;
  if (changes === undefined) {
    return { link: [], remove: [] };
  }
  if (!object_(changes) || !Array.isArray(changes.link) || !Array.isArray(changes.remove) ||
      changes.link.length + changes.remove.length > ATTACHMENT_MAX_CHANGES ||
      changes.link.some(item => !object_(item) || typeof item.uploadId !== 'string' || !REQUEST_ID.test(item.uploadId) ||
        typeof item.transactionId !== 'string' || !ATTACHMENT_TRANSACTION_ID.test(item.transactionId)) ||
      changes.remove.some(id => typeof id !== 'string' || !REQUEST_ID.test(id))) {
    fail_('invalid_request', 'The transaction receipt changes are invalid.');
  }
  const ids = [...changes.link.map(item => item.uploadId), ...changes.remove];
  if (new Set(ids).size !== ids.length) {
    fail_('invalid_request', 'A transaction receipt may only be changed once in a save.');
  }
  return changes;
}

function prepareReceiptCommit_(spreadsheetId, state, nextTables, request) {
  const { link, remove } = receiptCommitChanges_(request);
  const explicitChanges = Boolean(link.length || remove.length);
  if (!receiptFolderId_()) {
    if (explicitChanges) {
      receiptUnavailable_();
    }
    return [];
  }
  const previous = state.tables.transaction;
  const next = nextTables.transaction;
  const nextActive = receiptActiveTransactions_(next);
  const deleted = [...receiptActiveTransactions_(previous)].some(id => !nextActive.has(id));
  if (!deleted && !explicitChanges) {
    return [];
  }

  const journal = receiptReadJournal_(spreadsheetId, state.layout);
  const removals = new Set(remove);
  const events = [];
  const counts = new Map();
  for (const entry of journal.entries.values()) {
    if (entry.status !== 'linked') {
      continue;
    }
    if (removals.has(entry.id) || !nextActive.has(entry.transactionId)) {
      events.push({ ...entry, status: 'removed' });
      removals.delete(entry.id);
    } else {
      counts.set(entry.transactionId, (counts.get(entry.transactionId) || 0) + 1);
    }
  }
  if (removals.size) {
    receiptNotFound_();
  }
  for (const { uploadId, transactionId } of link) {
    const entry = journal.entries.get(uploadId);
    if (!entry || entry.status !== 'uploaded' || !nextActive.has(transactionId)) {
      receiptNotFound_();
    }
    if ((counts.get(transactionId) || 0) >= ATTACHMENT_MAX_COUNT) {
      fail_('invalid_request', 'A transaction can have at most five receipts.');
    }
    counts.set(transactionId, (counts.get(transactionId) || 0) + 1);
    events.push({ ...entry, status: 'linked', transactionId });
  }
  return events.length ? [receiptAppendEvents_(journal.sheetId, events)] : [];
}


function receiptJpegValid_(bytes) {
  const byte = index => bytes[index] & 255;
  if (bytes.length < 4 || byte(0) !== 255 || byte(1) !== 216) {
    return false;
  }
  let frame = false;
  let scan = false;
  let quantization = false;
  let huffman = false;
  let hasScan = false;
  let index = 2;
  while (index < bytes.length) {
    if (scan) {
      if (byte(index) !== 255) {
        index++;
        continue;
      }
      const entropyMarker = byte(index + 1);
      if (entropyMarker === 0 || (entropyMarker >= 208 && entropyMarker <= 215)) {
        index += 2;
        continue;
      }
      scan = false;
    }
    if (byte(index++) !== 255 || index >= bytes.length) {
      return false;
    }
    while (index < bytes.length && byte(index) === 255) {
      index++;
    }
    const marker = byte(index++);
    if (marker === 217) {
      return frame && hasScan && index === bytes.length;
    }
    if (index + 2 > bytes.length) {
      return false;
    }
    const length = byte(index) * 256 + byte(index + 1);
    if (length < 2 || index + length > bytes.length) {
      return false;
    }
    switch (marker) {
      case 224:
        // Accept only a thumbnail-free JFIF header and refuse arbitrary APP metadata and comments.
        if (length !== 16 || [74, 70, 73, 70, 0].some((value, offset) => byte(index + 2 + offset) !== value) ||
            byte(index + 14) !== 0 || byte(index + 15) !== 0) {
          return false;
        }
        break;
      case 192:
      case 194: {
        if (frame || length < 11 || byte(index + 2) !== 8) {
          return false;
        }
        const height = byte(index + 3) * 256 + byte(index + 4);
        const width = byte(index + 5) * 256 + byte(index + 6);
        const components = byte(index + 7);
        if (!width || width > ATTACHMENT_MAX_EDGE || !height || height > ATTACHMENT_MAX_EDGE ||
            (components !== 1 && components !== 3) || length !== 8 + components * 3) {
          return false;
        }
        frame = true;
        break;
      }
      case 218: {
        if (!frame || !quantization || !huffman || length < 8 || length !== 6 + 2 * byte(index + 2) ||
            index + length + 2 >= bytes.length) {
          return false;
        }
        scan = true;
        hasScan = true;
        break;
      }
      case 196:
        if (length < 20) {
          return false;
        }
        huffman = true;
        break;
      case 219:
        if (length < 67) {
          return false;
        }
        quantization = true;
        break;
      case 221:
        if (length !== 4) {
          return false;
        }
        break;
      default:
        return false;
    }
    index += length;
  }
  return false;
}

function receiptDigest_(algorithm, bytes) {
  return Utilities.computeDigest(algorithm, bytes).map(byte => (byte & 255).toString(16).padStart(2, '0')).join('');
}

function receiptInput_(dataBase64) {
  if (typeof dataBase64 !== 'string' || dataBase64.length < 4 ||
      dataBase64.length > 4 * Math.ceil(ATTACHMENT_MAX_BYTES / 3)) {
    fail_('invalid_request', 'A receipt must be a JPEG no larger than 1 MiB.');
  }
  let bytes;
  try {
    bytes = Utilities.base64Decode(dataBase64);
  } catch (_) {
    fail_('invalid_request', 'The receipt image is invalid.');
  }
  if (bytes.length > ATTACHMENT_MAX_BYTES || Utilities.base64Encode(bytes) !== dataBase64 ||
      !receiptJpegValid_(bytes)) {
    fail_('invalid_request', 'A receipt must be a JPEG up to 2,400 pixels on each side with no embedded metadata.');
  }
  return {
    bytes,
    size: bytes.length,
    fingerprint: receiptDigest_(Utilities.DigestAlgorithm.SHA_256, bytes),
    md5: receiptDigest_(Utilities.DigestAlgorithm.MD5, bytes)
  };
}

function receiptId_(id) {
  if (typeof id !== 'string' || !REQUEST_ID.test(id)) {
    fail_('invalid_request', 'The receipt identifier is invalid.');
  }
  return id;
}

function receiptUpload_(spreadsheetId, folderId, request) {
  const id = receiptId_(request.uploadId);
  const { bytes, size, fingerprint, md5 } = receiptInput_(request.dataBase64);
  receiptRequirePrivateFolder_(folderId, spreadsheetId);
  let journal = receiptReadJournal_(spreadsheetId);
  let entry = journal.entries.get(id);
  if (!entry) {
    const reservation = { status: 'reserved', id, fileId: receiptGenerateDriveId_(), transactionId: '',
      size, fingerprint, md5, createdAt: Date.now() };
    try {
      receiptWriteEvents_(spreadsheetId, journal, [reservation]);
    } catch (_) {
      // Use only a reservation confirmed in the journal, even if an append timed out.
    }
    journal = receiptReadJournal_(spreadsheetId);
    entry = journal.entries.get(id);
    if (!entry) {
      receiptUnavailable_();
    }
  }
  if (entry.fingerprint !== fingerprint || entry.size !== size || entry.md5 !== md5) {
    fail_('request_id_reused', 'This receipt identifier was already used with a different photo.');
  }
  if (entry.status === 'removed' || entry.status === 'trashed') {
    receiptNotFound_();
  }
  if (entry.status === 'reserved') {
    try {
      Drive.Files.create({
        id: entry.fileId,
        name: id + '.jpg',
        mimeType: ATTACHMENT_MIME,
        parents: [folderId],
        appProperties: { ezbkReceiptId: id, ezbkReceiptFingerprint: fingerprint }
      }, Utilities.newBlob(bytes, ATTACHMENT_MIME, id + '.jpg'), { fields: ATTACHMENT_FIELDS });
    } catch (_) {
      // A timeout or duplicate ID is safe after verifying the same file and bytes.
    }
    receiptRequirePrivateImage_(entry, folderId);
    try {
      receiptWriteEvents_(spreadsheetId, journal, [{ ...entry, status: 'uploaded' }]);
    } catch (_) {
      const current = receiptReadJournal_(spreadsheetId).entries.get(id);
      if (current?.status !== 'uploaded' && current?.status !== 'linked') {
        receiptUnavailable_();
      }
    }
  } else {
    receiptRequirePrivateImage_(entry, folderId);
  }
  return { ok: true, id, mimeType: ATTACHMENT_MIME, size };
}

function receiptTransactionExists_(spreadsheetId, transactionId, layout) {
  const title = TABLE_PREFIX + 'transaction';
  const tab = layout.get(title);
  if (!tab) {
    return false;
  }
  for (let start = 1; start <= tab.gridProperties.rowCount; start += BULK_TABLE_ROWS) {
    const end = Math.min(tab.gridProperties.rowCount, start + BULK_TABLE_ROWS - 1);
    const range = "'" + title + "'!A" + start + ':C' + end;
    const rows = Sheets.Spreadsheets.Values.get(spreadsheetId, range, { valueRenderOption: 'UNFORMATTED_VALUE' }).values || [];
    if (start === 1) {
      const header = rows.shift();
      if (!header || header[0] !== 'transaction_id' || header[2] !== 'deleted') {
        receiptUnavailable_();
      }
    }
    if (rows.some(row => row[0] === transactionId && receiptTransactionActive_(row[2]))) {
      return true;
    }
  }
  return false;
}

function receiptPreview_(spreadsheetId, folderId, request) {
  const id = receiptId_(request.attachmentId);
  const layout = readLayout_(spreadsheetId);
  const entry = receiptReadJournal_(spreadsheetId, layout).entries.get(id);
  if (!entry || entry.status !== 'linked' || !receiptTransactionExists_(spreadsheetId, entry.transactionId, layout)) {
    receiptNotFound_();
  }
  receiptRequirePrivateFolder_(folderId, spreadsheetId);
  receiptRequirePrivateImage_(entry, folderId);
  const url = 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(entry.fileId) + '?alt=media';
  const response = UrlFetchApp.fetch(url, {
    method: 'get',
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken(), Range: 'bytes=0-' + (entry.size - 1) },
    followRedirects: false,
    muteHttpExceptions: true
  });
  const status = response.getResponseCode();
  if (status !== 200 && status !== 206) {
    receiptUnavailable_();
  }
  const bytes = response.getContent();
  if (bytes.length !== entry.size || receiptDigest_(Utilities.DigestAlgorithm.SHA_256, bytes) !== entry.fingerprint) {
    receiptUnavailable_();
  }
  // A timed-out transaction batch may finish while Drive serves the bytes.
  if (receiptReadJournal_(spreadsheetId).entries.get(id)?.status !== 'linked') {
    receiptNotFound_();
  }
  return { ok: true, id, mimeType: ATTACHMENT_MIME, size: entry.size, dataBase64: Utilities.base64Encode(bytes) };
}


function receiptCleanup_(spreadsheetId, folderId, ids, limit = 25) {
  const journal = receiptReadJournal_(spreadsheetId);
  const selected = ids || [...journal.entries.values()].filter(entry => entry.status === 'removed')
    .slice(0, limit).map(entry => entry.id);
  const targets = selected.map(id => journal.entries.get(id)).filter(entry => entry?.status === 'removed');
  if (targets.length) {
    receiptRequirePrivateFolder_(folderId, spreadsheetId);
  }
  let trashed = 0;
  let pending = 0;
  for (const entry of targets) {
    try {
      const file = receiptRequirePrivateImage_(entry, folderId, true);
      if (!file.trashed) {
        Drive.Files.update({ trashed: true }, entry.fileId);
      }
      receiptWriteEvents_(spreadsheetId, journal, [{ ...entry, status: 'trashed' }]);
      trashed++;
    } catch (_) {
      pending++;
    }
  }
  return { ok: true, trashed, pending };
}

function cleanupReceiptAttachments() {
  const spreadsheetId = ownerSpreadsheet_().getId();
  return withLock_(() => {
    receiptOwnerProperties_(spreadsheetId);
    const folderId = receiptFolderId_();
    if (!folderId) {
      receiptUnavailable_();
    }
    return receiptCleanup_(spreadsheetId, folderId);
  });
}

function cleanupOldReceiptUploads() {
  const spreadsheetId = ownerSpreadsheet_().getId();
  return withLock_(() => {
    receiptOwnerProperties_(spreadsheetId);
    const folderId = receiptFolderId_();
    if (!folderId) {
      receiptUnavailable_();
    }
    receiptRequirePrivateFolder_(folderId, spreadsheetId);
    const layout = readLayout_(spreadsheetId);
    const journal = receiptReadJournal_(spreadsheetId, layout);
    const cutoff = Date.now() - ATTACHMENT_STALE_MS;
    const abandoned = [...journal.entries.values()].filter(entry =>
      (entry.status === 'reserved' || entry.status === 'uploaded') && entry.createdAt < cutoff).slice(0, 25);
    if (abandoned.length) {
      const fence = revisionTab_(layout);
      if (!fence || fence.revision >= MAX_REVISION) {
        receiptUnavailable_();
      }
      // A delayed commit cannot link these files after this batch consumes its revision.
      const requests = [
        ...advanceRevision_(fence.revision + 1, fence.sheetId),
        receiptAppendEvents_(journal.sheetId, abandoned.map(entry => ({ ...entry, status: 'removed' })))
      ];
      Sheets.Spreadsheets.batchUpdate({ requests }, spreadsheetId);
    }
    return receiptCleanup_(spreadsheetId, folderId, abandoned.map(entry => entry.id));
  });
}

function receiptAction_(spreadsheetId, request) {
  const folderId = receiptFolderId_();
  if (!folderId) {
    receiptUnavailable_();
  }
  switch (request.action) {
    case 'attachment_upload':
      return receiptUpload_(spreadsheetId, folderId, request);
    case 'attachment_preview':
      return receiptPreview_(spreadsheetId, folderId, request);
    case 'attachment_cleanup': {
      if (!Array.isArray(request.attachmentIds) || request.attachmentIds.length > 25) {
        fail_('invalid_request', 'Select at most 25 receipts for cleanup.');
      }
      const ids = [...new Set(request.attachmentIds.map(receiptId_))];
      return receiptCleanup_(spreadsheetId, folderId, ids);
    }
    default:
      fail_('invalid_request', 'The receipt action is unknown.');
  }
}

function receiptRequirePrivateFolder_(id, spreadsheetId) {
  let folder;
  try {
    folder = receiptPrivateDriveFile_(id);
  } catch (_) {
    receiptUnavailable_();
  }
  if (folder.trashed || folder.mimeType !== ATTACHMENT_FOLDER_MIME ||
      folder.appProperties?.ezbkReceiptLedger !== spreadsheetId) {
    receiptUnavailable_();
  }
}

function receiptRequirePrivateImage_(entry, folderId, allowTrashed = false) {
  let file;
  try {
    file = receiptPrivateDriveFile_(entry.fileId);
  } catch (_) {
    receiptUnavailable_();
  }
  if ((!allowTrashed && file.trashed) || file.mimeType !== ATTACHMENT_MIME ||
      file.parents?.length !== 1 || file.parents[0] !== folderId ||
      file.appProperties?.ezbkReceiptId !== entry.id ||
      file.appProperties?.ezbkReceiptFingerprint !== entry.fingerprint ||
      String(file.size) !== String(entry.size) || file.md5Checksum !== entry.md5) {
    receiptUnavailable_();
  }
  return file;
}
