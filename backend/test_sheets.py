import base64
import copy
import random
import unittest

from backend.sheets import (
    CELL_FIELDS, RECEIPTS_TAB, SheetConflict, SheetError, SheetStore,
    SheetUnavailable, _SheetRequestError, spreadsheet_id_from_input,
)


SPREADSHEET_ID = 'abc_DEF-ghijKLMnopQRS-tuVWXYZ0'


class MemorySheets:
    """Models Google batch ordering and atomic rejection of missing ranges or tab IDs."""

    def __init__(self):
        self.tabs = {0: {'properties': {'sheetId': 0, 'title': 'Sheet1'}, 'data': {'rowData': []}}}
        self.defer_next_write = False
        self.lose_next_response = False
        self.deferred = None

    def store(self):
        store = SheetStore(SPREADSHEET_ID)
        store._request = self.request
        return store

    def request(self, method, suffix='', params=None, json=None):
        if method == 'GET':
            tabs = [{**sheet, 'data': [sheet['data']]} for sheet in self.tabs.values()]
            if params['fields'] == CELL_FIELDS:
                titles = {sheet['properties']['title'] for sheet in tabs}
                requested = {title.strip("'") for title in params['ranges']}
                if requested - titles:
                    raise _SheetRequestError(400)
                tabs = [sheet for sheet in tabs if sheet['properties']['title'] in requested]
            return {'sheets': copy.deepcopy(tabs)}
        assert method == 'POST' and suffix == ':batchUpdate'
        if self.defer_next_write:
            self.defer_next_write = False
            self.deferred = json['requests']
            raise SheetUnavailable('The write timed out before the remote operation ran.')
        self.apply(json['requests'])
        if self.lose_next_response:
            self.lose_next_response = False
            raise SheetUnavailable('The write committed and the response timed out.')
        return {}

    def apply(self, requests):
        working = copy.deepcopy(self.tabs)
        for request in requests:
            action, body = next(iter(request.items()))
            if action == 'addSheet':
                properties = body['properties']
                if properties['sheetId'] in working or any(
                    tab['properties']['title'] == properties['title'] for tab in working.values()
                ):
                    raise _SheetRequestError(400)
                working[properties['sheetId']] = {'properties': properties, 'data': {'rowData': []}}
            elif action == 'deleteSheet':
                if body['sheetId'] not in working:
                    raise _SheetRequestError(400)
                del working[body['sheetId']]
            elif action == 'updateSheetProperties':
                properties = body['properties']
                working[properties['sheetId']]['properties'].update(properties)
            elif action == 'updateCells':
                area = body['range']
                if area['sheetId'] not in working:
                    raise _SheetRequestError(400)
                tab = working[area['sheetId']]
                dimensions = tab['properties']['gridProperties']
                if area['endRowIndex'] > dimensions['rowCount'] or area['endColumnIndex'] > dimensions['columnCount']:
                    raise _SheetRequestError(400)
                rows = tab['data']['rowData']
                first, end = area['startRowIndex'], area['endRowIndex']
                rows.extend({'values': []} for _ in range(max(0, end - len(rows))))
                for index in range(first, end):
                    offset = index - first
                    rows[index] = body['rows'][offset] if offset < len(body['rows']) else {'values': []}
                while rows and not any(rows[-1]['values']):
                    rows.pop()
            else:
                raise AssertionError(f'Unexpected request {action}')
        self.tabs = working


class SheetStoreTests(unittest.TestCase):
    def setUp(self):
        self.google = MemorySheets()
        self.store = self.google.store()

    def test_parse_regular_google_sheet_links_and_ids(self):
        for link in (
            SPREADSHEET_ID,
            f'https://docs.google.com/spreadsheets/d/{SPREADSHEET_ID}/edit?usp=sharing#gid=234',
            f'https://docs.google.com/spreadsheets/u/0/d/{SPREADSHEET_ID}/edit',
        ):
            self.assertEqual(spreadsheet_id_from_input(link), SPREADSHEET_ID)
        for link in (
            f'http://docs.google.com/spreadsheets/d/{SPREADSHEET_ID}/edit',
            f'https://docs.google.com.fake.invalid/spreadsheets/d/{SPREADSHEET_ID}/edit',
            'https://docs.google.com/spreadsheets/d/too-short/edit',
        ):
            with self.assertRaises(ValueError):
                spreadsheet_id_from_input(link)

    def test_initialization_preserves_other_tabs_and_is_repeatable(self):
        self.assertIsNone(self.store.load())
        self.assertTrue(self.store.initialize())
        self.assertFalse(self.store.initialize())
        self.assertEqual(self.google.tabs[0]['properties']['title'], 'Sheet1')
        self.assertEqual(self.store.revision(), 0)
        self.assertEqual(self.store.load(), {'revision': 0, 'tables': {}, 'receipts': {}})

    def test_exact_record_values_and_segmented_receipt_round_trip(self):
        self.store.initialize()
        response = base64.b64encode(random.Random(7).randbytes(70_000)).decode('ascii')
        exact_id = 9_223_372_036_854_775_807
        table = {'columns': ['id', 'description', 'count', 'position', 'empty', 'opaque', 'optional'],
                 'rows': [[exact_id, '=IMPORTXML("untrusted")', 123, -0.012345678901234567, '', b'\x05', None]]}
        state = {'revision': 1, 'tables': {'transaction': table},
                 'receipts': {'request-key': {'status': 200, 'response': response}}}
        self.store.commit(state)
        self.assertEqual(self.google.store().load(), state)
        receipt_sheet = next(tab for tab in self.google.tabs.values()
                             if tab['properties']['title'] == RECEIPTS_TAB)
        self.assertGreater(len(receipt_sheet['data']['rowData']), 2)

        state['revision'] += 1
        state['tables']['transaction']['rows'].clear()
        self.store.commit(state)
        self.assertEqual(self.google.store().load(), state)

    def test_unconfirmed_commit_can_be_read_back_after_restart(self):
        self.store.initialize()
        state = {'revision': 1, 'tables': {}, 'receipts': {'lost-response': {'status': 200}}}
        self.google.lose_next_response = True
        with self.assertRaises(SheetUnavailable):
            self.store.commit(state)
        other = self.google.store()
        self.assertEqual(other.load(), state)
        with self.assertRaises(SheetConflict):
            other.commit(state)

    def test_delayed_and_concurrent_batches_cannot_overwrite_winner(self):
        self.store.initialize()
        writer = self.google.store()
        late = self.google.store()
        writer.load()
        late.load()
        stale = {'revision': 1, 'tables': {}, 'receipts': {'stale': {'status': 200}}}
        self.google.defer_next_write = True
        with self.assertRaises(SheetUnavailable):
            self.store.commit(stale)
        winner = {'revision': 1, 'tables': {}, 'receipts': {'winner': {'status': 200}}}
        writer.commit(winner)
        with self.assertRaises(SheetConflict):
            late.commit(stale)
        winner['revision'] = 2
        writer.commit(winner)
        with self.assertRaises(_SheetRequestError):
            self.google.apply(self.google.deferred)
        self.assertEqual(self.google.store().load(), winner)

    def test_rejects_oversized_cell_before_advancing_revision(self):
        self.store.initialize()
        table = {'columns': ['description'], 'rows': [['🚀' * 25_001]]}
        with self.assertRaises(SheetError):
            self.store.commit({'revision': 1, 'tables': {'transaction': table}, 'receipts': {}})
        self.assertEqual(self.store.revision(), 0)


if __name__ == '__main__':
    unittest.main()
