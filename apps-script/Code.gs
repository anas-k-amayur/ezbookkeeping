const LEDGER_ID = 'ledgerSpreadsheetId';
const TOKEN_HASH = 'connectionTokenHash';
const TABLE_PREFIX = 'ezbk_';
const REVISION_PREFIX = '_ezbk_revision_';
const RECEIPTS_TAB = '_ezbk_write_receipts';
const RECEIPT_HEADER = ['request_id', 'fingerprint', 'revision', 'part', 'result'];
const FORMAT_VERSION = 'ezBookkeeping Apps Script 1';
const FIRST_REVISION_ID = 2000000000;
const MAX_REVISION = 2147483647 - FIRST_REVISION_ID;
const MAX_REQUEST = 4000000;
const MAX_RECEIPT = 1000000;
const RECEIPT_CHUNK = 36000;
const MAX_SHEET_INTEGER = 999999999999999;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,89}$/;
const REQUEST_ID = /^[A-Za-z0-9_-]{16,100}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const HASH = /^[a-f0-9]{64}$/;
const INTEGER = /^-?(?:0|[1-9][0-9]*)$/;
const DEPLOYMENT_URL = /^https:\/\/script\.google\.com\/(?:a\/macros\/[A-Za-z0-9.-]+|macros)\/s\/([A-Za-z0-9_-]{20,300})\/exec$/;
const TABLE_FIELDS = 'sheets(properties(sheetId,title),data(rowData(values(userEnteredValue,note))))';
const BULK_TABLE_ROWS = 512;
const INTEGER_COLUMNS = new Set(['amount', 'related_account_amount', 'balance']);
const LEDGER_ROW_KEYS = new Map([
  ['account', 'account_id'],
  ['import_preset', 'preset_id'],
  ['insights_explorer', 'explorer_id'],
  ['transaction', 'transaction_id'],
  ['transaction_category', 'category_id'],
  ['transaction_tag', 'tag_id'],
  ['transaction_tag_group', 'tag_group_id'],
  ['transaction_tag_index', 'tag_index_id'],
  ['transaction_template', 'template_id'],
  ['user', 'uid'],
  ['user_application_cloud_setting', 'uid']
]);

function onOpen() {
  SpreadsheetApp.getUi().createMenu('ezBookkeeping')
    .addItem('Manage connection', 'showConnectionManager').addToUi();
}

function showConnectionManager() {
  ownerSpreadsheet_();
  const dialog = HtmlService.createHtmlOutputFromFile('Connection').setWidth(490).setHeight(350);
  SpreadsheetApp.getUi().showModalDialog(dialog, 'ezBookkeeping connection');
}

function saveOwnerConnection(deploymentUrl, token) {
  const spreadsheetId = ownerSpreadsheet_().getId();
  const url = typeof deploymentUrl === 'string' ? DEPLOYMENT_URL.exec(deploymentUrl.trim()) : null;
  if (!url || typeof token !== 'string' || !TOKEN.test(token)) {
    throw new Error('Paste the deployed web app URL ending in /exec.');
  }

  return withLock_(() => {
    const properties = PropertiesService.getScriptProperties();
    const configuredId = properties.getProperty(LEDGER_ID);
    if (configuredId && configuredId !== spreadsheetId) {
      throw new Error('This script is already bound to another ledger.');
    }
    initialize_(spreadsheetId);
    properties.setProperties({ [LEDGER_ID]: spreadsheetId, [TOKEN_HASH]: sha256_(token) });
    return `https://script.google.com/macros/s/${url[1]}/exec`;
  });
}

function revokeOwnerConnection() {
  const spreadsheetId = ownerSpreadsheet_().getId();
  return withLock_(() => {
    const properties = PropertiesService.getScriptProperties();
    const configuredId = properties.getProperty(LEDGER_ID);
    if (configuredId && configuredId !== spreadsheetId) {
      throw new Error('This script is already bound to another ledger.');
    }
    properties.deleteProperty(TOKEN_HASH);
  });
}

function ownerSpreadsheet_() {
  const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  const owner = spreadsheet && spreadsheet.getOwner();
  const caller = Session.getEffectiveUser().getEmail().toLowerCase();
  if (!owner || !caller || owner.getEmail().toLowerCase() !== caller) {
    throw new Error('Open the spreadsheet as its owner to manage the connection.');
  }
  return spreadsheet;
}

function doGet() {
  return json_({ ok: false, code: 'invalid_request', message: 'Send a POST from the ezBookkeeping app.' });
}

function doPost(event) {
  try {
    const content = event && event.postData && event.postData.contents;
    if (typeof content !== 'string' || content.length === 0) {
      fail_('invalid_request', 'The request body must be JSON.');
    }
    if (content.length > MAX_REQUEST) {
      fail_('request_too_large', 'The ledger request exceeds the Apps Script size limit.');
    }
    let request;
    try {
      request = JSON.parse(content);
    } catch (_) {
      fail_('invalid_request', 'The request body must be JSON.');
    }
    if (!object_(request) || typeof request.token !== 'string' || !TOKEN.test(request.token)) {
      fail_('unauthorized', 'The connection link is invalid or has been revoked.');
    }
    const digest = sha256_(request.token);
    authenticate_(digest);

    return json_(withLock_(() => {
      const spreadsheetId = authenticate_(digest);
      switch (request.action) {
        case 'read': {
          const state = readState_(spreadsheetId);
          const serverTime = Math.floor(Date.now() / 1000);
          const reply = { ok: true, revision: state.revision, tables: state.tables, serverTime };
          if (request.includeAttachments === true) {
            reply.attachmentCapabilities = receiptCapabilities_();
            reply.attachments = receiptReadMetadata_(spreadsheetId, state);
          }
          return reply;
        }
        case 'receipt': {
          validateRequestKey_(request);
          const receipt = readReceipt_(spreadsheetId, request);
          return receipt ? { ok: true, found: true, ...receipt } : { ok: true, found: false };
        }
        case 'commit':
          return commit_(spreadsheetId, request);
        case 'attachment_upload':
        case 'attachment_preview':
        case 'attachment_cleanup':
          return receiptAction_(spreadsheetId, request);
        default:
          fail_('invalid_request', 'The ledger action is unknown.');
      }
    }));
  } catch (error) {
    if (error instanceof LedgerError) {
      return json_({ ok: false, code: error.code, message: error.message });
    }
    return json_({ ok: false, code: 'unavailable', message: 'The ledger is unavailable. Try again.' });
  }
}

class LedgerError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function fail_(code, message) {
  throw new LedgerError(code, message);
}

function json_(value) {
  return ContentService.createTextOutput(JSON.stringify(value)).setMimeType(ContentService.MimeType.JSON);
}

function sha256_(value) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, value, Utilities.Charset.UTF_8)
    .map(byte => ((byte + 256) % 256).toString(16).padStart(2, '0')).join('');
}

function authenticate_(candidate) {
  const properties = PropertiesService.getScriptProperties().getProperties();
  const expected = properties[TOKEN_HASH];
  let difference = 0;
  if (expected && expected.length === candidate.length) {
    for (let index = 0; index < candidate.length; index++) {
      difference |= candidate.charCodeAt(index) ^ expected.charCodeAt(index);
    }
    if (difference === 0 && properties[LEDGER_ID]) {
      return properties[LEDGER_ID];
    }
  }
  fail_('unauthorized', 'The connection link is invalid or has been revoked.');
}

function withLock_(operation) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    fail_('unavailable', 'Another ledger request is still running. Try again.');
  }
  try {
    return operation();
  } finally {
    lock.releaseLock();
  }
}

function object_(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function readLayout_(spreadsheetId) {
  const response = Sheets.Spreadsheets.get(spreadsheetId, {
    fields: 'sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)))'
  });
  return new Map(response.sheets.map(sheet => [sheet.properties.title, sheet.properties]));
}

function revisionTab_(layout) {
  const tabs = [...layout.values()].filter(tab => tab.title.startsWith(REVISION_PREFIX));
  if (tabs.length === 0) {
    return null;
  }
  const tab = tabs[0];
  const revision = tab.sheetId - FIRST_REVISION_ID;
  if (tabs.length !== 1 || revision < 0 || revision > MAX_REVISION || tab.title !== `${REVISION_PREFIX}${revision}`) {
    fail_('unavailable', 'The ledger revision tab is damaged.');
  }
  return { sheetId: tab.sheetId, title: tab.title, revision };
}

function addTab_(id, title, rowCount, columnCount, hidden, header) {
  const gridProperties = { rowCount, columnCount };
  if (header) {
    gridProperties.frozenRowCount = 1;
  }
  return { addSheet: { properties: { sheetId: id, title, hidden, gridProperties } } };
}

function unusedSheetId_(title, layout) {
  const taken = new Set([...layout.values()].map(sheet => sheet.sheetId));
  let id = parseInt(sha256_(title).slice(0, 8), 16) % (FIRST_REVISION_ID - 1) + 1;
  while (taken.has(id)) {
    id = id % (FIRST_REVISION_ID - 1) + 1;
  }
  return id;
}

function initialize_(spreadsheetId) {
  const layout = readLayout_(spreadsheetId);
  const fence = revisionTab_(layout);
  if (fence) {
    const marker = readGrid_(spreadsheetId, [fence.title]).get(fence.title);
    if (!layout.has(RECEIPTS_TAB) || !validMarker_(marker, fence)) {
      fail_('unavailable', 'The ledger revision or receipt tab is damaged.');
    }
    return;
  }
  if ([...layout.keys()].some(title => title.startsWith(TABLE_PREFIX) || title === RECEIPTS_TAB)) {
    throw new Error('Use a fresh spreadsheet. This one already contains reserved ezBookkeeping tabs.');
  }

  const receiptId = unusedSheetId_(RECEIPTS_TAB, layout);
  const requests = [
    ...advanceRevision_(0),
    addTab_(receiptId, RECEIPTS_TAB, 32, RECEIPT_HEADER.length, true, true),
    updateCells_(receiptId, 0, 1, RECEIPT_HEADER.length, [RECEIPT_HEADER])
  ];
  Sheets.Spreadsheets.batchUpdate({ requests }, spreadsheetId);
}

function advanceRevision_(revision, oldSheetId) {
  const sheetId = FIRST_REVISION_ID + revision;
  const requests = [];
  if (oldSheetId !== undefined) {
    // Consuming a never-reused sheet ID fences an earlier timed-out batch that Sheets might still run.
    requests.push({ deleteSheet: { sheetId: oldSheetId } });
  }
  requests.push(addTab_(sheetId, `${REVISION_PREFIX}${revision}`, 1, 2, true, false));
  requests.push(updateCells_(sheetId, 0, 1, 2, [[FORMAT_VERSION, revision]]));
  return requests;
}

function readState_(spreadsheetId, initialLayout) {
  let layout = initialLayout || readLayout_(spreadsheetId);
  for (let attempt = 0; attempt < 3; attempt++) {
    const fence = revisionTab_(layout);
    if (!fence || !layout.has(RECEIPTS_TAB)) {
      fail_('unavailable', 'The owner must set up the ledger spreadsheet.');
    }
    const compactTables = [...layout.values()].filter(sheet => sheet.title.startsWith(TABLE_PREFIX));
    const largeTables = compactTables.filter(sheet => sheet.gridProperties.rowCount >= BULK_TABLE_ROWS);
    let tables;
    try {
      const smallTitles = compactTables.filter(sheet => sheet.gridProperties.rowCount < BULK_TABLE_ROWS).map(sheet => sheet.title);
      const smallSheets = readGrid_(spreadsheetId, [fence.title, ...smallTitles]);
      const marker = smallSheets.get(fence.title);
      if (!marker || marker.properties.sheetId !== fence.sheetId) {
        layout = readLayout_(spreadsheetId);
        continue;
      }
      if (!validMarker_(marker, fence)) {
        fail_('unavailable', 'The spreadsheet uses an incompatible or damaged ledger format.');
      }

      tables = Object.create(null);
      for (const title of smallTitles) {
        const sheet = smallSheets.get(title);
        if (!sheet || sheet.properties.sheetId !== layout.get(title).sheetId) {
          fail_('unavailable', 'A ledger table is damaged.');
        }
        addReadTable_(tables, title, readRows_(sheet));
      }
      if (largeTables.length) {
        const spreadsheet = SpreadsheetApp.openById(spreadsheetId);
        for (const properties of largeTables) {
          const sheet = spreadsheet.getSheetByName(properties.title);
          if (!sheet || sheet.getSheetId() !== properties.sheetId) {
            fail_('unavailable', 'A ledger table is damaged.');
          }
          addReadTable_(tables, properties.title, readBulkRows_(spreadsheetId, sheet, properties.title));
        }
        const fresh = readLayout_(spreadsheetId);
        if (revisionTab_(fresh)?.sheetId !== fence.sheetId) {
          layout = fresh;
          continue;
        }
      }
    } catch (error) {
      const fresh = readLayout_(spreadsheetId);
      const current = revisionTab_(fresh);
      if (!current || current.sheetId === fence.sheetId) {
        throw error;
      }
      layout = fresh;
      continue;
    }

    return { revision: fence.revision, sheetId: fence.sheetId, layout, tables };
  }
  fail_('unavailable', 'The ledger changed while loading. Try again.');
}

function readGrid_(spreadsheetId, titles) {
  const response = Sheets.Spreadsheets.get(spreadsheetId, {
    ranges: titles.map(title => `'${title}'`),
    fields: TABLE_FIELDS
  });
  return new Map(response.sheets.map(sheet => [sheet.properties.title, sheet]));
}

function validMarker_(marker, fence) {
  return marker && marker.properties.sheetId === fence.sheetId &&
    JSON.stringify(readRows_(marker)) === JSON.stringify([[FORMAT_VERSION, fence.revision]]);
}

function addReadTable_(tables, title, data) {
  const name = title.slice(TABLE_PREFIX.length);
  const [columns, ...values] = data;
  if (!IDENTIFIER.test(name) || !columns || !validColumns_(columns) ||
      values.some(row => row.length > columns.length)) {
    fail_('unavailable', 'A ledger table is damaged.');
  }
  const rows = values.map(row => [...row, ...Array(columns.length - row.length).fill(null)]);
  tables[name] = { columns, rows };
}

function readBulkRows_(spreadsheetId, sheet, title) {
  const rowCount = sheet.getLastRow();
  const width = sheet.getLastColumn();
  const rows = [];
  for (let start = 1; start <= rowCount; start += BULK_TABLE_ROWS) {
    const count = Math.min(BULK_TABLE_ROWS, rowCount - start + 1);
    const range = sheet.getRange(start, 1, count, width);
    const values = range.getValues();
    // SpreadsheetApp returns Date objects for date-formatted numbers. Read
    // this bounded block through the Advanced API to retain the raw number.
    if (values.some(row => row.some(value => value instanceof Date))) {
      const fallback = Sheets.Spreadsheets.get(spreadsheetId, {
        ranges: [`'${title}'!${range.getA1Notation()}`],
        fields: TABLE_FIELDS
      });
      const grid = fallback.sheets[0];
      if (!grid || grid.properties.sheetId !== sheet.getSheetId()) {
        fail_('unavailable', 'A ledger table is damaged.');
      }
      const exact = readRows_(grid);
      for (let index = 0; index < count; index++) {
        rows.push(exact[index] || []);
      }
      continue;
    }
    const notes = range.getNotes();
    const formulas = range.getFormulas();
    for (let index = 0; index < count; index++) {
      const row = values[index].map((value, column) => {
        if (formulas[index][column]) {
          fail_('unavailable', 'A managed ledger cell contains a formula.');
        }
        const note = notes[index][column];
        if (value === '') {
          return note === 'ezbk:empty' ? '' : null;
        }
        return typeof value === 'number' && note === 'ezbk:integer' ? String(value) : value;
      });
      while (row.length && row[row.length - 1] === null) {
        row.pop();
      }
      rows.push(row);
    }
  }
  while (rows.length && rows[rows.length - 1].length === 0) {
    rows.pop();
  }
  return rows;
}

function readRows_(sheet) {
  const grid = sheet.data && sheet.data[0];
  const rows = grid && grid.rowData ? grid.rowData.map(row => (row.values || []).map(decodeCell_)) : [];
  for (const row of rows) {
    while (row.length && row[row.length - 1] === null) {
      row.pop();
    }
  }
  while (rows.length && rows[rows.length - 1].length === 0) {
    rows.pop();
  }
  return rows;
}

function decodeCell_(cell) {
  const value = cell.userEnteredValue || {};
  if ('formulaValue' in value) {
    fail_('unavailable', 'A managed ledger cell contains a formula.');
  }
  if ('stringValue' in value) {
    return value.stringValue;
  }
  if ('numberValue' in value) {
    return cell.note === 'ezbk:integer' ? String(value.numberValue) : value.numberValue;
  }
  if ('boolValue' in value) {
    return value.boolValue;
  }
  return cell.note === 'ezbk:empty' ? '' : null;
}

function encodeCell_(value, column) {
  if (value === null) {
    return {};
  }
  if (typeof value === 'boolean') {
    return { userEnteredValue: { boolValue: value } };
  }
  if (typeof value === 'number') {
    return { userEnteredValue: { numberValue: value } };
  }
  if (INTEGER_COLUMNS.has(column) && INTEGER.test(value) && Math.abs(Number(value)) <= MAX_SHEET_INTEGER) {
    return { userEnteredValue: { numberValue: Number(value) }, note: 'ezbk:integer' };
  }
  const cell = { userEnteredValue: { stringValue: value } };
  if (value === '') {
    cell.note = 'ezbk:empty';
  }
  return cell;
}

function updateCells_(sheetId, startRowIndex, endRowIndex, endColumnIndex, rows, columns = []) {
  return { updateCells: {
    range: { sheetId, startRowIndex, endRowIndex, startColumnIndex: 0, endColumnIndex },
    rows: rows.map((row, index) => ({
      values: row.map((value, columnIndex) => encodeCell_(value, startRowIndex + index > 0 ? columns[columnIndex] : undefined))
    })),
    fields: 'userEnteredValue,note'
  } };
}

function validateRequestKey_(request) {
  if (typeof request.requestId !== 'string' || !REQUEST_ID.test(request.requestId) ||
      typeof request.fingerprint !== 'string' || !HASH.test(request.fingerprint)) {
    fail_('invalid_request', 'The save request ID or fingerprint is invalid.');
  }
}

function readReceipt_(spreadsheetId, request) {
  const receiptIds = Sheets.Spreadsheets.Values.get(spreadsheetId, `'${RECEIPTS_TAB}'!A1:A`).values || [];
  if (receiptIds.length === 0 || receiptIds[0][0] !== RECEIPT_HEADER[0]) {
    fail_('unavailable', 'The write receipt tab is damaged.');
  }
  const first = receiptIds.findIndex(row => row[0] === request.requestId);
  if (first < 0) {
    return null;
  }
  let end = first + 1;
  while (end < receiptIds.length && receiptIds[end][0] === request.requestId) {
    end++;
  }

  const receiptRange = `'${RECEIPTS_TAB}'!A${first + 1}:E${end}`;
  const rows = Sheets.Spreadsheets.Values.get(spreadsheetId, receiptRange, {
    valueRenderOption: 'UNFORMATTED_VALUE'
  }).values || [];
  if (rows.length !== end - first || rows.some((row, index) =>
    row.length !== RECEIPT_HEADER.length || row[0] !== request.requestId || row[1] !== rows[0][1] ||
    row[2] !== rows[0][2] || row[3] !== index || typeof row[4] !== 'string')) {
    fail_('unavailable', 'The write receipt tab is damaged.');
  }
  if (rows[0][1] !== request.fingerprint) {
    fail_('request_id_reused', 'The save request ID belongs to a different change.');
  }
  const result = JSON.parse(rows.map(row => row[4]).join(''));
  return { revision: rows[0][2], result };
}

function validColumns_(columns) {
  return Array.isArray(columns) && columns.length > 0 && columns.length <= 120 &&
    new Set(columns).size === columns.length && columns.every(column => typeof column === 'string' && IDENTIFIER.test(column));
}

function validCell_(value, column) {
  if (INTEGER_COLUMNS.has(column)) {
    return value === null || (typeof value === 'string' && value.length <= 20 && INTEGER.test(value)) ||
      (Number.isSafeInteger(value) && Math.abs(value) <= MAX_SHEET_INTEGER);
  }
  return value === null || typeof value === 'boolean' ||
    (typeof value === 'string' && value.length <= 50000) ||
    (Number.isFinite(value) && (!Number.isInteger(value) || Math.abs(value) <= MAX_SHEET_INTEGER));
}

function validateTables_(tables) {
  if (!object_(tables) || Object.keys(tables).length > 100) {
    fail_('invalid_request', 'The ledger tables are invalid.');
  }
  for (const [name, table] of Object.entries(tables)) {
    if (!IDENTIFIER.test(name) || !object_(table) || !validColumns_(table.columns) || !Array.isArray(table.rows) ||
        table.rows.some(row => !Array.isArray(row) || row.length !== table.columns.length ||
          row.every(value => value === null) || row.some((value, index) => !validCell_(value, table.columns[index])))) {
      fail_('invalid_request', 'A ledger table contains an invalid name, row or field.');
    }
  }
}

function keyedRows_(rows, keyIndex) {
  const keyed = new Map();
  for (const row of rows) {
    const value = row[keyIndex];
    const key = typeof value === 'string' || Number.isSafeInteger(value) ? String(value) : '';
    if (!/^[1-9][0-9]*$/.test(key) || keyed.has(key)) {
      return null;
    }
    keyed.set(key, row);
  }
  return keyed;
}

function rowsInSheetOrder_(name, previous, next) {
  const key = LEDGER_ROW_KEYS.get(name);
  if (!key || !previous || previous.columns.length !== next.columns.length ||
      previous.columns.some((column, index) => column !== next.columns[index])) {
    return next.rows;
  }
  const keyIndex = next.columns.indexOf(key);
  if (keyIndex < 0) {
    return next.rows;
  }
  const before = keyedRows_(previous.rows, keyIndex);
  const after = keyedRows_(next.rows, keyIndex);
  if (!before || !after) {
    return next.rows;
  }

  // The app's SQLite projection can reorder rows by ID. Keep the existing
  // sheet order so a normal edit does not rewrite the full table.
  const ordered = [];
  for (const id of before.keys()) {
    if (after.has(id)) {
      ordered.push(after.get(id));
      after.delete(id);
    }
  }
  return ordered.concat([...after.values()]);
}

function tableChanges_(name, sheet, previous, next) {
  const before = previous ? [previous.columns, ...previous.rows] : [];
  const after = [next.columns, ...rowsInSheetOrder_(name, previous, next)];
  const width = Math.max(previous ? previous.columns.length : 0, next.columns.length);
  const rows = Math.max(sheet.gridProperties.rowCount, after.length);
  const columns = Math.max(sheet.gridProperties.columnCount, width);
  const count = Math.max(before.length, after.length);
  const requests = [];
  if (rows !== sheet.gridProperties.rowCount || columns !== sheet.gridProperties.columnCount) {
    requests.push({ updateSheetProperties: {
      properties: { sheetId: sheet.sheetId, gridProperties: { rowCount: rows, columnCount: columns } },
      fields: 'gridProperties.rowCount,gridProperties.columnCount'
    } });
  }

  let start = -1;
  for (let index = 0; index <= count; index++) {
    const dirty = index < count && JSON.stringify(before[index]) !== JSON.stringify(after[index]);
    if (dirty && start < 0) {
      start = index;
    }
    if (!dirty && start >= 0) {
      requests.push(updateCells_(sheet.sheetId, start, index, width, after.slice(start, index), next.columns));
      start = -1;
    }
  }
  return requests;
}

function commit_(spreadsheetId, request) {
  validateRequestKey_(request);
  const recorded = readReceipt_(spreadsheetId, request);
  if (recorded) {
    return { ok: true, ...recorded };
  }
  if (!Number.isSafeInteger(request.revision) || request.revision < 0 || request.revision >= MAX_REVISION ||
      !object_(request.result)) {
    fail_('invalid_request', 'The save revision or result is invalid.');
  }
  const state = readState_(spreadsheetId);
  if (state.revision !== request.revision) {
    const lateReceipt = readReceipt_(spreadsheetId, request);
    if (lateReceipt) {
      return { ok: true, ...lateReceipt };
    }
    fail_('conflict', 'The shared ledger changed. Refresh and review your changes before saving again.');
  }
  validateTables_(request.tables);

  const resultJson = JSON.stringify(request.result);
  if (resultJson.length > MAX_RECEIPT) {
    fail_('request_too_large', 'The save result exceeds the write receipt limit.');
  }
  const revision = state.revision + 1;
  const requests = advanceRevision_(revision, state.sheetId);
  for (const [name, table] of Object.entries(request.tables)) {
    const title = `${TABLE_PREFIX}${name}`;
    let sheet = state.layout.get(title);
    if (!sheet) {
      const id = unusedSheetId_(title, state.layout);
      const add = addTab_(id, title, Math.max(32, 1 + table.rows.length), table.columns.length, false, true);
      requests.push(add);
      sheet = add.addSheet.properties;
      state.layout.set(title, sheet);
    }
    requests.push(...tableChanges_(name, sheet, state.tables[name], table));
  }
  for (const name of Object.keys(state.tables)) {
    if (!Object.prototype.hasOwnProperty.call(request.tables, name)) {
      requests.push({ deleteSheet: { sheetId: state.layout.get(`${TABLE_PREFIX}${name}`).sheetId } });
    }
  }
  const attachmentRequests = prepareReceiptCommit_(spreadsheetId, state, request.tables, request);
  for (const change of attachmentRequests) {
    requests.push(change);
  }

  const receiptRows = [];
  let offset = 0;
  while (offset < resultJson.length) {
    let end = Math.min(offset + RECEIPT_CHUNK, resultJson.length);
    const lastCode = resultJson.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff && end < resultJson.length) {
      end--;
    }
    const part = resultJson.slice(offset, end);
    const row = [request.requestId, request.fingerprint, revision, receiptRows.length, part];
    receiptRows.push({ values: row.map(value => encodeCell_(value)) });
    offset = end;
  }
  requests.push({ appendCells: {
    sheetId: state.layout.get(RECEIPTS_TAB).sheetId, rows: receiptRows, fields: 'userEnteredValue'
  } });

  if (JSON.stringify({ requests }).length > MAX_REQUEST) {
    fail_('request_too_large', 'The change exceeds the Sheets batch size limit. Try a smaller import.');
  }
  try {
    Sheets.Spreadsheets.batchUpdate({ requests }, spreadsheetId);
  } catch (error) {
    const receipt = readReceipt_(spreadsheetId, request);
    if (receipt) {
      return { ok: true, ...receipt };
    }
    const current = revisionTab_(readLayout_(spreadsheetId));
    if (current && current.sheetId !== state.sheetId) {
      fail_('conflict', 'The shared ledger changed. Refresh and review your changes before saving again.');
    }
    throw error;
  }
  return { ok: true, revision, result: request.result };
}
