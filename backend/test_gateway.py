"""Run the gateway against the actual upstream engine and a Sheets API model."""

from io import BytesIO
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from time import time
import unittest
from uuid import uuid4

from .engine import Engine
from .gateway import Gateway
from .test_sheets import MemorySheets, SPREADSHEET_ID


ASSETS = Path(__file__).resolve().parents[1] / "upstream"
WINDOWS = "https://tauri.localhost"
ANDROID = "https://localhost"


@unittest.skipUnless(os.environ.get("EZBK_TEST_ENGINE"), "set EZBK_TEST_ENGINE to the built upstream engine")
class GatewayIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.google = MemorySheets()
        self.runtime = TemporaryDirectory()
        self.addCleanup(self.runtime.cleanup)
        self.new_gateway()
        self.prefix = f"/ledger/{SPREADSHEET_ID}/"

    def new_gateway(self):
        self.gateway = Gateway(
            {SPREADSHEET_ID},
            lambda tables: Engine(os.environ["EZBK_TEST_ENGINE"], ASSETS, self.runtime.name, tables, "INR"),
            store_factory=lambda _: self.google.store(),
        )
        self.addCleanup(self.gateway.ledgers[SPREADSHEET_ID].discard)

    def send(self, endpoint, payload=None, origin=ANDROID, version=None, key=None, raw=False):
        endpoint, _, query = endpoint.partition("?")
        request = {
            "REQUEST_METHOD": "GET" if payload is None else "POST",
            "PATH_INFO": self.prefix + endpoint,
            "QUERY_STRING": query,
            "HTTP_ORIGIN": origin,
            "HTTP_X_TIMEZONE_OFFSET": "330",
            "HTTP_X_TIMEZONE_NAME": "Asia/Kolkata",
        }
        if payload is not None:
            body = json.dumps(payload).encode()
            request.update({
                "wsgi.input": BytesIO(body), "CONTENT_TYPE": "application/json", "CONTENT_LENGTH": str(len(body)),
                "HTTP_IDEMPOTENCY_KEY": key or uuid4().hex, "HTTP_IF_MATCH": f'"{version}"',
            })
        meta = []
        result = b"".join(self.gateway(request, lambda *values: meta.extend(values)))
        status, headers = int(meta[0].split()[0]), dict(meta[1])
        return status, headers, result if raw else json.loads(result)

    def connected(self, origin=ANDROID):
        status, headers, result = self.send("connection", origin=origin)
        self.assertEqual(status, 200, result)
        self.assertEqual(headers["Access-Control-Allow-Origin"], origin)
        return int(headers["X-Ledger-Revision"])

    def post(self, path, payload, revision, **options):
        status, headers, result = self.send("api/v1/" + path, payload, version=revision, **options)
        self.assertEqual(status, 200, result)
        self.assertTrue(result["success"])
        return int(headers["X-Ledger-Revision"]), result["result"]

    def setup_expense(self):
        revision = self.connected()
        revision, account = self.post("accounts/add.json", {
            "name": "Wallet", "category": 1, "type": 1, "icon": "1",
            "color": "2196F3", "currency": "INR", "balance": "0",
        }, revision)
        category = {"name": "Food", "type": 2, "parentId": "0", "icon": "1", "color": "2196F3"}
        revision, parent = self.post("transaction/categories/add.json", category, revision)
        category.update({"name": "Lunch", "parentId": parent["id"]})
        revision, child = self.post("transaction/categories/add.json", category, revision)
        return revision, {
            "type": 3, "categoryId": child["id"], "time": int(time()), "utcOffset": 330,
            "sourceAccountId": account["id"], "destinationAccountId": "0", "sourceAmount": 12500,
            "destinationAmount": 0, "comment": "Android breakfast",
        }

    def test_validation_and_no_login_route(self):
        self.assertEqual(self.send("connection")[2]["code"], "sheet_unconfigured")
        self.google.store().initialize()
        self.connected()
        self.assertEqual(self.send("api/authorize.json", {})[0], 404)
        self.assertEqual(self.send("connection", origin="https://third-party.example")[0], 403)
        self.prefix = "/ledger/invalid/"
        self.assertEqual(self.send("connection")[2]["code"], "invalid_sheet_link")

    def test_cross_client_edit_stale_save_and_timeout_replay(self):
        self.google.store().initialize()
        revision, payload = self.setup_expense()
        profile = self.send("api/v1/users/profile/get.json")[2]["result"]
        self.assertEqual(profile["defaultCurrency"], "INR")

        key = uuid4().hex
        self.google.lose_next_response = True
        timed_out = self.send("api/v1/transactions/add.json", payload, version=revision, key=key)
        self.assertEqual(timed_out[0], 503)
        self.new_gateway()
        created_revision, transaction = self.post("transactions/add.json", payload, revision, key=key)
        identifier = transaction["id"]
        self.assertEqual(self.connected(WINDOWS), created_revision)
        request = f"api/v1/transactions/get.json?id={identifier}"
        self.assertEqual(self.send(request, origin=WINDOWS)[2]["result"]["comment"], payload["comment"])

        edit = dict(payload, id=identifier, comment="Edited on Windows", sourceAmount=14500)
        updated_revision, _ = self.post("transactions/modify.json", edit, created_revision, origin=WINDOWS)
        stale = self.send("api/v1/transactions/modify.json", dict(edit, comment="Outdated form"), version=created_revision)
        self.assertEqual(stale[0], 412)
        self.assertEqual(stale[1]["X-Ledger-Revision"], str(updated_revision))

        self.assertEqual(self.connected(), updated_revision)
        self.assertEqual(self.send(request)[2]["result"]["comment"], edit["comment"])
        state = self.google.store().load()
        transactions = state["tables"]["transaction"]
        comment_column = transactions["columns"].index("comment")
        self.assertEqual([row[comment_column] for row in transactions["rows"]], [edit["comment"]])
        status, headers, data = self.send("api/v1/data/export.csv", origin=WINDOWS, raw=True)
        self.assertEqual(status, 200)
        self.assertIn(b"Edited on Windows", data)
        self.assertIn("attachment", headers["Content-Disposition"])

    def test_csv_excel_and_reconciliation(self):
        self.google.store().initialize()
        revision, payload = self.setup_expense()
        for file_type, data in (
            ("custom_csv", b"Date,Amount\r\n2026-01-01,12.50\r\n"),
            ("custom_xls", (ASSETS / "testdata/simple_excel_file.xls").read_bytes()),
            ("custom_xlsx", (ASSETS / "testdata/simple_excel_file.xlsx").read_bytes()),
        ):
            with self.subTest(file_type=file_type):
                boundary = "test-" + uuid4().hex
                body = (
                    f'--{boundary}\r\nContent-Disposition: form-data; name="fileType"\r\n\r\n{file_type}\r\n'
                    f'--{boundary}\r\nContent-Disposition: form-data; name="fileEncoding"\r\n\r\nutf-8\r\n'
                    f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="transactions"\r\n'
                    "Content-Type: application/octet-stream\r\n\r\n"
                ).encode() + data + f"\r\n--{boundary}--\r\n".encode()
                meta = []
                response = b"".join(self.gateway({
                    "REQUEST_METHOD": "POST", "HTTP_ORIGIN": WINDOWS,
                    "PATH_INFO": self.prefix + "api/v1/transactions/parse_custom_file.json",
                    "CONTENT_LENGTH": str(len(body)), "CONTENT_TYPE": f"multipart/form-data; boundary={boundary}",
                    "wsgi.input": BytesIO(body),
                }, lambda *values: meta.extend(values)))
                self.assertTrue(json.loads(response)["success"], response)
                self.assertEqual(dict(meta[1])["X-Ledger-Revision"], str(revision))
        revision, imported = self.post("transactions/import.json", {
            "transactions": [payload], "clientSessionId": uuid4().hex,
        }, revision, origin=WINDOWS)
        self.assertEqual(imported["importedCount"], 1)
        reconciliation = "api/v1/transactions/reconciliation_statements.json"
        status, _, result = self.send(f"{reconciliation}?account_id={payload['sourceAccountId']}")
        self.assertEqual(status, 200, result)
        self.assertEqual(self.connected(), revision)

    def test_delayed_original_save_wins_during_retry(self):
        self.google.store().initialize()
        revision, payload = self.setup_expense()
        key = uuid4().hex
        self.google.defer_next_write = True
        self.assertEqual(self.send("api/v1/transactions/add.json", payload, version=revision, key=key)[0], 503)

        model_request = self.google.request
        def send_pending_first(method, suffix="", **options):
            if method == "POST" and self.google.deferred:
                pending, self.google.deferred = self.google.deferred, None
                self.google.apply(pending)
            return model_request(method, suffix, **options)

        self.google.request = send_pending_first
        self.new_gateway()
        accepted_revision, result = self.post("transactions/add.json", payload, revision, key=key)
        transaction = self.send(f"api/v1/transactions/get.json?id={result['id']}")[2]["result"]
        self.assertEqual(transaction["comment"], payload["comment"])
        self.assertEqual(accepted_revision, revision + 1)
        self.assertEqual(len(self.google.store().load()["tables"]["transaction"]["rows"]), 1)

    def test_recurrence_posts_once_across_gateway_restart(self):
        self.google.store().initialize()
        revision, payload = self.setup_expense()
        template = {
            name: payload[name] for name in (
                "type", "categoryId", "sourceAccountId", "destinationAccountId",
                "sourceAmount", "destinationAmount",
            )
        }
        template.update({
            "templateType": 2, "name": "Daily expense", "comment": "Recurring posting",
            "scheduledFrequencyType": 3, "scheduledFrequency": "1", "timeZone": "UTC", "utcOffset": 0,
        })
        revision, _ = self.post("transaction/templates/add.json", template, revision)

        midnight_utc = int(time()) // 86400 * 86400
        ledger = self.gateway.ledgers[SPREADSHEET_ID]
        ledger.schedule(midnight_utc)
        self.assertEqual(self.connected(), revision + 1)
        ledger.discard()
        self.new_gateway()
        self.gateway.ledgers[SPREADSHEET_ID].schedule(midnight_utc)
        self.assertEqual(self.connected(), revision + 1)
        transactions = self.google.store().load()["tables"]["transaction"]
        self.assertEqual(len(transactions["rows"]), 1)
        self.assertEqual(transactions["rows"][0][transactions["columns"].index("comment")], template["comment"])


if __name__ == "__main__":
    unittest.main()
