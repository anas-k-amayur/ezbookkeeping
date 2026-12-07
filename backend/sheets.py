"""Atomic Google Sheets storage for the shared ezBookkeeping ledger."""

import base64
import copy
import hashlib
import json
import math
import re
import zlib
from urllib.parse import urlsplit


SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets'
SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets'
SPREADSHEET_ID = re.compile(r'[A-Za-z0-9_-]{20,200}')
SPREADSHEET_PATH = re.compile(
    r'/spreadsheets/(?:u/\d+/)?d/([A-Za-z0-9_-]{20,200})(?:/(?:edit|view|preview|copy|htmlview))?/?'
)

REVISION_PREFIX = '_ezbk_revision_'
RECEIPTS_TAB = '_ezbk_write_receipts'
TABLE_PREFIX = 'ezbk_'
FORMAT_VERSION = 'ezBookkeeping Sheets 1'
FIRST_REVISION_TAB_ID = 2_000_000_000
MAX_REVISION = 2**31 - 1 - FIRST_REVISION_TAB_ID
LAYOUT_FIELDS = 'sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)))'
CELL_FIELDS = 'sheets(properties(sheetId,title),data(rowData(values(userEnteredValue,note))))'
RECEIPT_COLUMNS = ['operation_id', 'part', 'receipt']
RECEIPT_CHUNK_SIZE = 36_000
MAX_EXACT_SHEETS_INTEGER = 999_999_999_999_999
TABLE_NAME = re.compile(r'[A-Za-z_][A-Za-z0-9_]{0,89}')


class SheetError(RuntimeError):
    """The ledger could not be read or written."""


class SheetConflict(SheetError):
    """A different commit advanced the revision."""


class SheetUnavailable(SheetError):
    """Google Sheets is temporarily unreachable or the result is uncertain."""


class SheetAccessError(SheetError):
    """The configured spreadsheet is missing or inaccessible to the server."""


class _SheetRequestError(SheetError):
    def __init__(self, status):
        super().__init__(f'Google Sheets rejected the request (HTTP {status}).')
        self.status = status


def spreadsheet_id_from_input(value):
    value = value.strip()
    if SPREADSHEET_ID.fullmatch(value):
        return value
    url = urlsplit(value)
    match = SPREADSHEET_PATH.fullmatch(url.path)
    if url.scheme == 'https' and url.netloc.lower() in ('docs.google.com', 'docs.google.com:443') and match:
        return match[1]
    raise ValueError('Enter a Google Sheets link or spreadsheet ID.')


def _encode_cell(value):
    if value is None:
        return {}
    if isinstance(value, bool):
        return {'userEnteredValue': {'boolValue': value}}
    if isinstance(value, int) and abs(value) > MAX_EXACT_SHEETS_INTEGER:
        return {'userEnteredValue': {'stringValue': str(value)}, 'note': 'ezbk:integer'}
    if isinstance(value, int):
        return {'userEnteredValue': {'numberValue': value}}
    if isinstance(value, float) and math.isfinite(value):
        return {'userEnteredValue': {'numberValue': value}, 'note': f'ezbk:real:{value!r}'}
    if isinstance(value, bytes):
        text = base64.b64encode(value).decode('ascii')
        return {**_encode_cell(text), 'note': 'ezbk:blob'}
    if isinstance(value, str):
        if len(value.encode('utf-16-le')) > 100_000:
            raise SheetError('A ledger field exceeds the Google Sheets cell size limit.')
        cell = {'userEnteredValue': {'stringValue': value}}
        if not value:
            cell['note'] = 'ezbk:empty'
        return cell
    raise SheetError('The ledger contains a value that Google Sheets cannot store.')


def _decode_cell(cell):
    value = cell.get('userEnteredValue', {})
    note = cell.get('note')
    if note == 'ezbk:integer':
        return int(value['stringValue'])
    if note and note.startswith('ezbk:real:'):
        return float(note.removeprefix('ezbk:real:'))
    if note == 'ezbk:blob':
        return base64.b64decode(value.get('stringValue', ''), validate=True)
    if 'numberValue' in value:
        return value['numberValue']
    if 'boolValue' in value:
        return value['boolValue']
    if 'formulaValue' in value:
        raise SheetError('A managed ledger tab was changed to contain a formula.')
    return value.get('stringValue', '' if note == 'ezbk:empty' else None)


def _read_rows(sheet):
    grid = sheet.get('data', [{}])[0]
    return [list(map(_decode_cell, row.get('values', []))) for row in grid.get('rowData', [])]


def _receipt_rows(receipts):
    rows = [RECEIPT_COLUMNS]
    for key, receipt in receipts.items():
        payload = json.dumps(receipt, separators=(',', ':'), sort_keys=True, allow_nan=False).encode('ascii')
        text = base64.b64encode(zlib.compress(payload)).decode('ascii')
        for offset in range(0, len(text), RECEIPT_CHUNK_SIZE):
            rows.append([key, offset // RECEIPT_CHUNK_SIZE, text[offset:offset + RECEIPT_CHUNK_SIZE]])
    return rows


def _read_receipts(rows):
    if not rows or rows[0] != RECEIPT_COLUMNS:
        raise SheetError('The ledger write receipt tab is damaged.')
    parts = {}
    for key, index, text in rows[1:]:
        chunks = parts.setdefault(key, [])
        if index != len(chunks):
            raise SheetError('The ledger write receipt tab is damaged.')
        chunks.append(text)
    return {key: json.loads(zlib.decompress(base64.b64decode(''.join(chunks), validate=True)))
            for key, chunks in parts.items()}


def _update_cells(sheet_id, first_row, rows, end_row, column_count):
    return {'updateCells': {
        'range': {'sheetId': sheet_id, 'startRowIndex': first_row, 'endRowIndex': end_row,
                  'startColumnIndex': 0, 'endColumnIndex': column_count},
        'rows': [{'values': [_encode_cell(cell) for cell in row]} for row in rows],
        'fields': 'userEnteredValue,note',
    }}


def _add_tab(sheet_id, title, rows, columns, *, hidden=False, header=True):
    properties = {'sheetId': sheet_id, 'title': title, 'hidden': hidden,
                  'gridProperties': {'rowCount': rows, 'columnCount': columns}}
    if header:
        properties['gridProperties']['frozenRowCount'] = 1
    return {'addSheet': {'properties': properties}}


def _unused_tab_id(title, layout):
    taken = {properties.get('sheetId', 0) for properties in layout.values()}
    digest = hashlib.sha256(title.encode('utf-8')).digest()
    tab_id = int.from_bytes(digest[:4], 'big') % (FIRST_REVISION_TAB_ID - 1) + 1
    while tab_id in taken:
        tab_id = tab_id % (FIRST_REVISION_TAB_ID - 1) + 1
    return tab_id


def _revision_title(revision):
    return f'{REVISION_PREFIX}{revision}'


def _revision_tab(layout):
    tabs = [properties for title, properties in layout.items() if title.startswith(REVISION_PREFIX)]
    if not tabs:
        return None
    tab = tabs[0]
    revision = tab['sheetId'] - FIRST_REVISION_TAB_ID
    if len(tabs) != 1 or not 0 <= revision <= MAX_REVISION or tab['title'] != _revision_title(revision):
        raise SheetError('The sheet ledger revision tab is invalid.')
    return tab


def _revision_requests(revision, prior_tab_id=None):
    tab_id = FIRST_REVISION_TAB_ID + revision
    requests = []
    if prior_tab_id is not None:
        # Writing to a missing prior tab fails the entire batch, including every row write.
        # An old request can never consume a later revision because IDs are never reused.
        requests.extend([
            _update_cells(prior_tab_id, 0, [[FORMAT_VERSION, revision - 1]], 1, 2),
            {'deleteSheet': {'sheetId': prior_tab_id}},
        ])
    requests.extend([
        _add_tab(tab_id, _revision_title(revision), 1, 2, hidden=True, header=False),
        _update_cells(tab_id, 0, [[FORMAT_VERSION, revision]], 1, 2),
    ])
    return requests


def _tab_changes(properties, old_rows, new_rows):
    tab_id = properties['sheetId']
    grid = properties['gridProperties']
    old_columns = len(old_rows[0]) if old_rows else 0
    new_columns = len(new_rows[0])
    column_count = max(old_columns, new_columns)
    requests = []
    new_row_count = max(grid['rowCount'], len(new_rows))
    new_column_count = max(grid['columnCount'], column_count)
    if (new_row_count, new_column_count) != (grid['rowCount'], grid['columnCount']):
        grid.update(rowCount=new_row_count, columnCount=new_column_count)
        requests.append({'updateSheetProperties': {
            'properties': {'sheetId': tab_id, 'gridProperties': grid},
            'fields': 'gridProperties.rowCount,gridProperties.columnCount',
        }})

    first_changed = None
    for index, row in enumerate(new_rows):
        if index >= len(old_rows) or old_rows[index] != row:
            if first_changed is None:
                first_changed = index
        elif first_changed is not None:
            requests.append(_update_cells(tab_id, first_changed, new_rows[first_changed:index], index, column_count))
            first_changed = None
    if first_changed is not None or len(old_rows) > len(new_rows):
        start = len(new_rows) if first_changed is None else first_changed
        requests.append(_update_cells(tab_id, start, new_rows[start:], max(len(old_rows), len(new_rows)), column_count))
    return requests


class SheetStore:
    def __init__(self, spreadsheet_id):
        if not SPREADSHEET_ID.fullmatch(spreadsheet_id):
            raise ValueError('Invalid spreadsheet ID.')
        self._url = f'{SHEETS_API}/{spreadsheet_id}'
        self._session = None
        self._state = None
        self._layout = None

    def _request(self, method, suffix='', **options):
        from google.auth import default
        from google.auth.exceptions import GoogleAuthError
        from google.auth.transport.requests import AuthorizedSession
        from requests import RequestException

        try:
            if self._session is None:
                credentials, _ = default(scopes=[SHEETS_SCOPE])
                self._session = AuthorizedSession(credentials)
            response = self._session.request(method, self._url + suffix, timeout=(10, 185), **options)
        except (GoogleAuthError, RequestException) as error:
            raise SheetUnavailable('Could not reach Google Sheets with the server credentials.') from error
        if response.status_code in (401, 403, 404):
            raise SheetAccessError('The spreadsheet is unavailable to the backend Google identity.')
        if response.status_code in (408, 429) or response.status_code >= 500:
            raise SheetUnavailable('Google Sheets is temporarily unavailable.')
        if not response.ok:
            raise _SheetRequestError(response.status_code)
        try:
            return response.json()
        except ValueError as error:
            raise SheetUnavailable('Google Sheets returned an unreadable response.') from error

    def _read_layout(self):
        data = self._request('GET', params={'fields': LAYOUT_FIELDS})
        return {sheet['properties']['title']: sheet['properties'] for sheet in data.get('sheets', [])}

    def revision(self):
        """Return the published revision or None if this spreadsheet is uninitialized."""
        tab = _revision_tab(self._read_layout())
        if tab is None:
            return None
        return tab['sheetId'] - FIRST_REVISION_TAB_ID

    def initialize(self):
        """Create an empty ledger once. Return False if it was already initialized."""
        layout = self._read_layout()
        if _revision_tab(layout):
            self.load()
            return False
        if any(title.startswith(TABLE_PREFIX) or title == RECEIPTS_TAB for title in layout):
            raise SheetError('Existing tabs use the reserved ezBookkeeping names without a ledger revision tab.')

        receipts_id = _unused_tab_id(RECEIPTS_TAB, layout)
        requests = _revision_requests(0) + [
            _add_tab(receipts_id, RECEIPTS_TAB, 32, len(RECEIPT_COLUMNS), hidden=True),
            _update_cells(receipts_id, 0, [RECEIPT_COLUMNS], 1, len(RECEIPT_COLUMNS)),
        ]
        try:
            self._request('POST', ':batchUpdate', json={'requests': requests})
        except _SheetRequestError:
            if self.load() is not None:
                return False
            raise
        return True

    def load(self):
        """Read a consistent revision and its records, or return None for a blank ledger."""
        self._state = None
        self._layout = None
        for _ in range(3):
            layout = self._read_layout()
            revision_tab = _revision_tab(layout)
            if revision_tab is None:
                return None
            table_tabs = {title for title in layout if title.startswith(TABLE_PREFIX)}
            if any(not TABLE_NAME.fullmatch(title.removeprefix(TABLE_PREFIX)) for title in table_tabs):
                raise SheetError('A managed ledger tab has an invalid name.')
            revision_title = revision_tab['title']
            managed = table_tabs | {revision_title, RECEIPTS_TAB}
            if RECEIPTS_TAB not in layout:
                raise SheetError('The ledger write receipt tab is missing.')
            params = {'fields': CELL_FIELDS, 'ranges': [f"'{title}'" for title in sorted(managed)]}
            try:
                response = self._request('GET', params=params)
            except _SheetRequestError as error:
                if error.status == 400 and _revision_tab(self._read_layout()) != revision_tab:
                    continue
                raise
            sheets = {sheet['properties']['title']: sheet for sheet in response.get('sheets', [])}
            fence = sheets.get(revision_title, {}).get('properties', {}).get('sheetId')
            if fence != revision_tab['sheetId']:
                continue
            if sheets.keys() != managed:
                raise SheetError('The sheet ledger is missing a managed tab.')
            try:
                state = self._decode_state(sheets, fence)
            except (KeyError, IndexError, TypeError, ValueError, zlib.error) as error:
                raise SheetError('The sheet ledger format is invalid.') from error
            self._layout = layout
            self._state = state
            return copy.deepcopy(state)
        raise SheetUnavailable('The ledger changed repeatedly while loading. Try again.')

    def _decode_state(self, sheets, fence):
        revision = fence - FIRST_REVISION_TAB_ID
        if revision < 0 or _read_rows(sheets[_revision_title(revision)]) != [[FORMAT_VERSION, revision]]:
            raise SheetError('The sheet ledger revision is invalid.')
        tables = {}
        for title, sheet in sheets.items():
            if not title.startswith(TABLE_PREFIX):
                continue
            rows = _read_rows(sheet)
            if not rows or not all(isinstance(column, str) and column for column in rows[0]):
                raise SheetError('A ledger table has a missing or invalid header.')
            columns = rows[0]
            if any(len(row) > len(columns) for row in rows[1:]):
                raise SheetError('A ledger table has data outside its columns.')
            tables[title.removeprefix(TABLE_PREFIX)] = {
                'columns': columns,
                'rows': [row + [None] * (len(columns) - len(row)) for row in rows[1:]],
            }
        return {'revision': revision, 'tables': tables, 'receipts': _read_receipts(_read_rows(sheets[RECEIPTS_TAB]))}

    def commit(self, state):
        """Advance one revision, atomically replacing changed rows and persisting receipts."""
        if self._state is None:
            self.load()
        if self._state is None:
            raise SheetError('The owner needs to initialize this spreadsheet.')
        revision = state['revision']
        if not 0 < revision <= MAX_REVISION or revision != self._state['revision'] + 1:
            raise SheetConflict('The ledger revision is stale.')

        layout = copy.deepcopy(self._layout)
        old_tab = layout.pop(_revision_title(revision - 1))
        old_fence = old_tab['sheetId']
        requests = _revision_requests(revision, old_fence)
        new_title = _revision_title(revision)
        layout[new_title] = {**old_tab, 'title': new_title, 'sheetId': FIRST_REVISION_TAB_ID + revision}

        for name, table in state['tables'].items():
            if not TABLE_NAME.fullmatch(name):
                raise SheetError('A ledger table has an invalid name.')
            title = TABLE_PREFIX + name
            rows = [table['columns'], *table['rows']]
            prior_table = self._state['tables'].get(name)
            prior_rows = [prior_table['columns'], *prior_table['rows']] if prior_table else []
            if title not in layout:
                tab_id = _unused_tab_id(title, layout)
                tab = _add_tab(tab_id, title, max(32, len(rows)), len(table['columns']))
                requests.append(tab)
                layout[title] = copy.deepcopy(tab['addSheet']['properties'])
            requests.extend(_tab_changes(layout[title], prior_rows, rows))
        for deleted in self._state['tables'].keys() - state['tables'].keys():
            tab_id = layout.pop(TABLE_PREFIX + deleted)['sheetId']
            requests.append({'deleteSheet': {'sheetId': tab_id}})

        recorded = self._state['receipts']
        if any(state['receipts'].get(key) != receipt for key, receipt in recorded.items()):
            raise SheetError('Previously accepted write receipts must be preserved.')
        old_receipts = _receipt_rows(recorded)
        new_receipts = _receipt_rows(state['receipts'])
        requests.extend(_tab_changes(layout[RECEIPTS_TAB], old_receipts, new_receipts))
        try:
            self._request('POST', ':batchUpdate', json={'requests': requests})
        except SheetError as error:
            self._state = None
            self._layout = None
            if isinstance(error, _SheetRequestError) and error.status in (400, 409):
                if _revision_tab(self._read_layout()) != old_tab:
                    raise SheetConflict('The ledger changed before the save completed.') from error
            raise
        self._layout = layout
        self._state = copy.deepcopy(state)
