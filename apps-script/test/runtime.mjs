import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { createReceiptDriveMock, mockBlob } from './receipt-drive.mjs';

const scriptsPath = new URL('../', import.meta.url);
const scripts = readdirSync(scriptsPath).filter(name => name.endsWith('.gs')).sort()
  .map(name => ({ name, code: readFileSync(new URL(name, scriptsPath), 'utf8') }));
const spreadsheetId = 'spreadsheet-for-local-contract-tests';
const ownerEmail = 'owner@example.invalid';
const deployment = 'https://script.google.com/macros/s/test-deployment-00000000/exec';

export function createAppsScriptRuntime({ maxAdvancedCells = Infinity } = {}) {
  const drive = createReceiptDriveMock(ownerEmail);
  let sheets = new Map([[0, {
    properties: { sheetId: 0, title: 'Sheet1', gridProperties: { rowCount: 1000, columnCount: 26 } },
    rows: []
  }]]);
  const properties = {};
  let sheetReads = 0;
  let writes = 0;
  let advancedGridCells = 0;
  let nativeRangeReads = 0;
  let held = false;
  let boundSession = false;
  let nextBatchMode = '';
  let delayedBatch;

  function byTitle(title, book = sheets) {
    const sheet = [...book.values()].find(tab => tab.properties.title === title);
    assert.ok(sheet, `Missing sheet ${title}`);
    return sheet;
  }

  function get(id, options) {
    assert.equal(id, spreadsheetId);
    sheetReads++;
    assert.equal(options.fields, options.ranges
      ? 'sheets(properties(sheetId,title),data(rowData(values(userEnteredValue,note))))'
      : 'sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)))',
    'Sheets API field mask must use valid nesting and select the required fields');
    if (!options.ranges) {
      return { sheets: [...sheets.values()].map(sheet => ({ properties: structuredClone(sheet.properties) })) };
    }
    const requested = Array.from(options.ranges, range => {
      const match = /^'([^']+)'(?:!A(\d+):([A-Z]+)(\d*))?$/.exec(range);
      assert.ok(match, `Unsupported grid range ${range}`);
      const sheet = byTitle(match[1]);
      const start = match[2] ? Number(match[2]) - 1 : 0;
      const end = match[4] ? Number(match[4]) : sheet.rows.length;
      const width = match[3] ? [...match[3]].reduce((column, letter) => column * 26 + letter.charCodeAt(0) - 64, 0) : Infinity;
      const rows = sheet.rows.slice(start, end);
      return { sheet, start, cells: rows.map(row => row.values.slice(0, width)) };
    });
    const count = requested.reduce((grid, range) => grid + range.cells.reduce((total, row) => total + row.length, 0), 0);
    advancedGridCells += count;
    if (count > maxAdvancedCells) {
      throw new Error('Out of memory error.');
    }
    return { sheets: requested.map(({ sheet, start, cells }) => ({
      properties: structuredClone(sheet.properties),
      data: [{ startRow: start, rowData: cells.map(values => ({ values: structuredClone(values) })) }]
    })) };
  }

  function getNativeSheet(sheet) {
    const lastColumn = () => Math.max(0, ...sheet.rows.map(row => row.values.length));

    function getRange(row, column, height, width) {
      assert.ok(row >= 1 && column >= 1 && height >= 1 && width >= 1);
      assert.ok(row + height - 1 <= sheet.properties.gridProperties.rowCount);
      assert.ok(column + width - 1 <= sheet.properties.gridProperties.columnCount);
      const readRange = select => {
        sheetReads++;
        nativeRangeReads++;
        return Array.from({ length: height }, (_, offset) =>
          Array.from({ length: width }, (_, cell) =>
            select(sheet.rows[row - 1 + offset]?.values[column - 1 + cell] || {})
          )
        );
      };
      return {
        getValues: () => readRange(cell => {
          const value = cell.userEnteredValue || {};
          return cell.effectiveValue ?? value.stringValue ?? value.numberValue ?? value.boolValue ?? '';
        }),
        getNotes: () => readRange(cell => cell.note || ''),
        getFormulas: () => readRange(cell => cell.userEnteredValue?.formulaValue || ''),
        getA1Notation: () => {
          assert.equal(column, 1, 'Grid fallback must start at column A');
          let lastLetter = '';
          for (let index = width; index > 0; index = Math.floor((index - 1) / 26)) {
            lastLetter = String.fromCharCode(65 + (index - 1) % 26) + lastLetter;
          }
          return `A${row}:${lastLetter}${row + height - 1}`;
        }
      };
    }

    return {
      getSheetId: () => sheet.properties.sheetId,
      getName: () => sheet.properties.title,
      getLastRow: () => sheet.rows.length,
      getLastColumn: lastColumn,
      getMaxRows: () => sheet.properties.gridProperties.rowCount,
      getMaxColumns: () => sheet.properties.gridProperties.columnCount,
      getRange,
      getDataRange: () => getRange(1, 1, Math.max(1, sheet.rows.length), Math.max(1, lastColumn()))
    };
  }

  function getValues(id, range) {
    assert.equal(id, spreadsheetId);
    sheetReads++;
    const match = /^'([^']+)'!A(\d+):([A-Z]+)(\d*)$/.exec(range);
    assert.ok(match, `Unsupported range ${range}`);
    const sheet = byTitle(match[1]);
    const start = Number(match[2]) - 1;
    const end = match[4] ? Number(match[4]) : sheet.rows.length;
    if (match[1] === '_ezbk_drive_receipts') {
      assert.ok(match[4] && end - start <= 512, 'Read the receipt journal in bounded ranges');
    }
    const width = [...match[3]].reduce((column, letter) => column * 26 + letter.charCodeAt(0) - 64, 0);
    const values = sheet.rows.slice(start, end).map(row =>
      row.values.slice(0, width).map(cell => {
        const value = cell.userEnteredValue;
        return value ? Object.values(value)[0] : '';
      })
    );
    return { values };
  }

  function applyBatch(requests) {
    const next = structuredClone(sheets);
    for (const request of requests) {
      if (request.addSheet) {
        const properties = request.addSheet.properties;
        assert.ok(!next.has(properties.sheetId), 'Duplicate sheet ID');
        assert.ok(![...next.values()].some(sheet => sheet.properties.title === properties.title), 'Duplicate sheet name');
        next.set(properties.sheetId, { properties, rows: [] });
      } else if (request.deleteSheet) {
        assert.ok(next.delete(request.deleteSheet.sheetId), 'Missing sheet ID');
      } else if (request.updateSheetProperties) {
        const properties = request.updateSheetProperties.properties;
        assert.ok(next.has(properties.sheetId), 'Missing sheet ID');
        Object.assign(next.get(properties.sheetId).properties.gridProperties, properties.gridProperties);
      } else if (request.updateCells) {
        const { range, rows } = request.updateCells;
        const sheet = next.get(range.sheetId);
        assert.ok(sheet, 'Missing destination sheet');
        assert.ok(range.endRowIndex <= sheet.properties.gridProperties.rowCount, 'Row range outside destination grid');
        assert.ok(range.endColumnIndex <= sheet.properties.gridProperties.columnCount, 'Column range outside destination grid');
        for (let row = range.startRowIndex; row < range.endRowIndex; row++) {
          sheet.rows[row] ||= { values: [] };
          for (let column = range.startColumnIndex; column < range.endColumnIndex; column++) {
            sheet.rows[row].values[column] = rows[row - range.startRowIndex]?.values[column] || {};
          }
        }
        while (sheet.rows.length && sheet.rows.at(-1).values.every(cell => !Object.keys(cell).length)) {
          sheet.rows.pop();
        }
      } else if (request.appendCells) {
        const sheet = next.get(request.appendCells.sheetId);
        assert.ok(sheet, 'Missing receipt sheet');
        sheet.rows.push(...request.appendCells.rows);
        sheet.properties.gridProperties.rowCount = Math.max(sheet.properties.gridProperties.rowCount, sheet.rows.length);
      } else {
        assert.fail(`Unsupported Sheets request ${Object.keys(request)}`);
      }
    }
    sheets = next;
    writes++;
  }

  function batchUpdate({ requests }, id) {
    assert.equal(id, spreadsheetId);
    assert.ok(held, 'Sheet writes must hold the script lock');
    const mode = nextBatchMode;
    nextBatchMode = '';
    const copied = structuredClone(requests);
    if (mode === 'delay') {
      delayedBatch = copied;
      throw new Error('Test write timed out and is still in flight');
    }
    applyBatch(copied);
    if (mode === 'lose-response') {
      throw new Error('Test write response was lost after commit');
    }
  }

  const context = createContext({
    Date,
    ...drive.globals,
    SpreadsheetApp: {
      getActiveSpreadsheet: () => boundSession ? { getId: () => spreadsheetId, getOwner: () => ({ getEmail: () => ownerEmail }) } : null,
      openById: id => {
        assert.equal(id, spreadsheetId);
        return {
          getSheetByName: title => {
            const sheet = [...sheets.values()].find(tab => tab.properties.title === title);
            return sheet ? getNativeSheet(sheet) : null;
          },
          getSheets: () => [...sheets.values()].map(getNativeSheet)
        };
      }
    },
    Session: { getEffectiveUser: () => ({ getEmail: () => boundSession ? ownerEmail : '' }) },
    ContentService: {
      createTextOutput: content => ({ setMimeType: () => content }),
      MimeType: { JSON: 'application/json' }
    },
    Utilities: {
      computeDigest: (algorithm, input) => [...createHash(algorithm.toLowerCase().replace('-', ''))
        .update(typeof input === 'string' ? input : Buffer.from(input)).digest()],
      DigestAlgorithm: { SHA_256: 'sha256', MD5: 'md5' },
      Charset: { UTF_8: 'utf8' },
      base64Decode: data => [...Buffer.from(data, 'base64')].map(byte => byte > 127 ? byte - 256 : byte),
      base64Encode: bytes => Buffer.from(bytes).toString('base64'),
      newBlob: (bytes, mimeType, name) => mockBlob(typeof bytes === 'string' ? Buffer.from(bytes) : bytes, mimeType, name)
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: key => properties[key],
        getProperties: () => ({ ...properties }),
        setProperties: values => Object.assign(properties, values),
        deleteProperty: key => delete properties[key]
      })
    },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => {
          if (held) return false;
          held = true;
          return true;
        },
        releaseLock: () => { held = false; }
      })
    },
    Sheets: { Spreadsheets: { get, batchUpdate, Values: { get: getValues } } }
  });
  for (const { name, code } of scripts) {
    runInContext(code, context, { filename: name });
  }

  function withOwner(operation) {
    boundSession = true;
    try {
      return operation();
    } finally {
      boundSession = false;
    }
  }

  return {
    connect: token => withOwner(() => `${context.saveOwnerConnection(deployment, token)}#${token}`),
    revoke: () => withOwner(context.revokeOwnerConnection),
    setupReceipts: () => withOwner(context.setupReceiptAttachments),
    setupReceiptsAsVisitor: () => context.setupReceiptAttachments(),
    get: () => JSON.parse(context.doGet()),
    post: payload => JSON.parse(context.doPost({ postData: { contents: JSON.stringify(payload) } })),
    sheet: title => structuredClone(byTitle(title)),
    stats: () => ({ sheetReads, writes }),
    gridStats: () => ({ advancedGridCells, nativeRangeReads }),
    editCell: (title, row, column, cell) => {
      byTitle(title).rows[row - 1].values[column - 1] = structuredClone(cell);
    },
    appendSheetValues: (title, rows) => {
      const sheet = byTitle(title);
      for (const row of rows) {
        sheet.rows.push({
          values: row.map(value => ({
            userEnteredValue: typeof value === 'number' ? { numberValue: value } : { stringValue: value }
          }))
        });
      }
      sheet.properties.gridProperties.rowCount = Math.max(sheet.properties.gridProperties.rowCount, sheet.rows.length);
    },
    properties: () => ({ ...properties }),
    drive: {
      stats: drive.stats,
      file: drive.file,
      files: drive.files,
      setParents: drive.setParents,
      share: drive.share,
      unshare: drive.unshare,
      loseNextCreateResponse: drive.loseNextCreateResponse,
      failNextTrash: drive.failNextTrash
    },
    delayNextBatch: () => { nextBatchMode = 'delay'; },
    loseNextBatchResponse: () => { nextBatchMode = 'lose-response'; },
    applyDelayedBatch: () => {
      assert.ok(delayedBatch, 'Missing delayed Sheets batch');
      applyBatch(delayedBatch);
      delayedBatch = undefined;
    }
  };
}
