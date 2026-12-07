"""Serve the native clients and serialize each Google Sheets ledger's writes."""

from base64 import b64decode, b64encode
from hashlib import sha256
from http import HTTPStatus
import json
import logging
import os
from pathlib import Path
import re
import sqlite3
from threading import Event, Lock, Thread
from time import time

from .engine import Engine, EngineError, Response
from .sheets import SheetAccessError, SheetConflict, SheetError, SheetStore, SPREADSHEET_ID


LOGGER = logging.getLogger(__name__)
ROUTE = re.compile(rf"/ledger/({SPREADSHEET_ID.pattern})/(.+)")
API_ROUTE = re.compile(
    r"api/v1/(?:accounts/|transactions/|transaction/(?:categories|tags|templates)/|"
    r"insights/explorers/|import_presets/|exchange_rates/|data/(?:statistics\.json|export\.[ct]sv)$|"
    r"users/(?:profile/(?:get|update)\.json$|settings/cloud/)|systems/version\.json$)"
    r"[A-Za-z0-9_/.-]*"
)
PARSE_ONLY = {
    "api/v1/transactions/parse_custom_file.json",
    "api/v1/transactions/parse_import.json",
}
IMPORT_PATH = "api/v1/transactions/import.json"
PROFILE_UPDATE = "api/v1/users/profile/update.json"
MAX_BODY = 32 * 1024 * 1024
CLIENT_HEADERS = {
    "HTTP_ACCEPT_LANGUAGE": "Accept-Language",
    "HTTP_X_TIMEZONE_OFFSET": "X-Timezone-Offset",
    "HTTP_X_TIMEZONE_NAME": "X-Timezone-Name",
    "CONTENT_TYPE": "Content-Type",
}
DEFAULT_ORIGINS = {"https://localhost", "https://tauri.localhost"}


class GatewayError(Exception):
    def __init__(self, status, code, message, revision=None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.revision = revision


def json_response(status, payload):
    return Response(status, json.dumps(payload).encode(), "application/json")


def not_configured():
    return GatewayError(404, "sheet_unconfigured", "This Google Sheet has not been configured by its owner.")


def stale(revision=None):
    return GatewayError(
        412, "ledger_conflict",
        "The ledger changed since this form was opened. Reload the record and review your edits before saving again.",
        revision,
    )


def success(response):
    return 200 <= response.status < 300


class Ledger:
    def __init__(self, store, launch_engine):
        self.store = store
        self.launch_engine = launch_engine
        self.lock = Lock()
        self.engine = None
        self.state = None
        self.checked_slot = None

    def discard(self):
        self.state = None
        if self.engine is not None:
            engine, self.engine = self.engine, None
            engine.close()

    def ensure(self, refresh=False):
        if self.state is not None and not refresh:
            return
        if self.state is not None and self.store.revision() == self.state["revision"]:
            return
        self.discard()
        state = self.store.load()
        if state is None:
            raise not_configured()
        self.engine = self.launch_engine(state["tables"])
        self.state = state
        if not state["tables"]:
            self.commit(self.engine.snapshot())

    def commit(self, tables, key=None, receipt=None):
        next_state = {
            "revision": self.state["revision"] + 1,
            "tables": tables,
            "receipts": dict(self.state["receipts"]),
        }
        if key is not None:
            next_state["receipts"][key] = receipt
        try:
            self.store.commit(next_state)
        except Exception:
            # The old projection cannot be served after an uncertain commit.
            self.discard()
            raise
        self.state = next_state

    def replay(self, key, digest):
        receipt = self.state["receipts"].get(key)
        if receipt is None:
            return None
        if receipt["digest"] != digest:
            raise GatewayError(
                409, "idempotency_conflict", "This save identifier belongs to a different request.",
                self.state["revision"],
            )
        response = Response(receipt["status"], b64decode(receipt["response"]), receipt["content_type"])
        return response, receipt["revision"]

    def invoke(self, method, path, query, body, headers, expected=None, key=None, digest=None):
        self.ensure(refresh=path == "connection" or (
            self.state is not None and expected is not None and expected > self.state["revision"]
        ))
        revision = self.state["revision"]
        if path == "connection":
            return json_response(200, {"success": True, "result": {"connected": True}}), revision
        target = "/" + path + ("?" + query if query else "")
        if key is None:
            try:
                return self.engine.request(method, target, body, headers), revision
            except EngineError:
                self.discard()
                raise

        replay = self.replay(key, digest)
        if replay is not None:
            return replay
        if expected != revision:
            raise stale(revision)

        try:
            response = self.engine.request(method, target, body, headers)
            tables = self.engine.snapshot()
        except (EngineError, sqlite3.Error):
            self.discard()
            raise
        if not success(response):
            if tables == self.state["tables"]:
                return response, revision
            if path != IMPORT_PATH or response.status >= 500:
                self.discard()
                return response, revision
            # Upstream imports retain completed rows if a later row fails.
        receipt = {
            "digest": digest, "status": response.status, "content_type": response.content_type,
            "response": b64encode(response.body).decode("ascii"), "revision": revision + 1,
        }
        try:
            self.commit(tables, key, receipt)
        except SheetConflict:
            self.ensure()
            replay = self.replay(key, digest)
            if replay is not None:
                return replay
            raise stale(self.state["revision"]) from None
        return response, self.state["revision"]

    def schedule(self, slot):
        if self.checked_slot == slot:
            return
        self.ensure()
        key = f"system:scheduled:{slot}"
        if key in self.state["receipts"]:
            self.checked_slot = slot
            return
        try:
            response = self.engine.request("POST", f"/api/v1/internal/ledger/schedule.json?slot={slot}")
            if not success(response):
                raise EngineError("The recurrence job failed.")
            tables = self.engine.snapshot()
        except (EngineError, sqlite3.Error):
            self.discard()
            raise
        if tables != self.state["tables"]:
            self.commit(tables, key, {"slot": slot})
        self.checked_slot = slot


class Gateway:
    def __init__(self, sheet_ids, launch_engine, store_factory=SheetStore, origins=DEFAULT_ORIGINS):
        self.ledgers = {sheet_id: Ledger(store_factory(sheet_id), launch_engine) for sheet_id in sheet_ids}
        self.origins = frozenset(origins)
        self.stop = Event()

    def __call__(self, environ, start_response):
        origin = environ.get("HTTP_ORIGIN")
        revision = None
        method = environ["REQUEST_METHOD"]
        try:
            if origin and origin not in self.origins:
                raise GatewayError(403, "origin_denied", "This web origin is not configured for the ledger backend.")
            if method == "OPTIONS":
                response = Response(204, b"", "")
            elif method == "GET" and environ["PATH_INFO"] == "/health":
                response = json_response(200, {"status": "ok"})
            else:
                response, revision = self.dispatch(environ)
        except GatewayError as exc:
            revision = exc.revision
            response = json_response(exc.status, {
                "success": False, "errorCode": exc.code, "errorMessage": str(exc),
                "code": exc.code, "message": str(exc),
            })

        headers = [("Cache-Control", "no-store"), ("Vary", "Origin")]
        if response.content_type:
            headers.append(("Content-Type", response.content_type))
        if response.disposition:
            headers.append(("Content-Disposition", response.disposition))
        if revision is not None:
            headers.append(("X-Ledger-Revision", str(revision)))
        if origin in self.origins:
            headers.extend([
                ("Access-Control-Allow-Origin", origin),
                ("Access-Control-Allow-Methods", "GET, POST, OPTIONS"),
                ("Access-Control-Allow-Headers", "Accept-Language, Content-Type, X-Timezone-Offset, X-Timezone-Name, Idempotency-Key, If-Match"),
                ("Access-Control-Expose-Headers", "X-Ledger-Revision, Content-Disposition"),
                ("Access-Control-Max-Age", "600"),
            ])
        start_response(f"{response.status} {HTTPStatus(response.status).phrase}", headers)
        return [response.body]

    def dispatch(self, environ):
        method = environ["REQUEST_METHOD"]
        route = ROUTE.fullmatch(environ["PATH_INFO"])
        if route is None:
            raise GatewayError(404, "invalid_sheet_link", "A valid Google Sheets link is required.")
        sheet_id, path = route.groups()
        ledger = self.ledgers.get(sheet_id)
        if ledger is None:
            raise not_configured()
        if path != "connection" and (
            API_ROUTE.fullmatch(path) is None or any(part in ("", ".", "..") for part in path.split("/"))
        ):
            raise GatewayError(404, "unsupported_route", "This feature is unavailable in the Sheets edition.")
        if method not in {"GET", "POST"} or (path == "connection" and method != "GET"):
            raise GatewayError(405, "method_not_allowed", "This method is unavailable for the requested API.")
        query = environ.get("QUERY_STRING", "")
        headers = {
            target: environ[source] for source, target in CLIENT_HEADERS.items() if environ.get(source)
        }
        body = None
        key = expected = digest = None
        if method == "POST":
            body = self.read_body(environ)
            if path == PROFILE_UPDATE:
                body = self.restrict_profile(body)
            if path not in PARSE_ONLY:
                key = environ.get("HTTP_IDEMPOTENCY_KEY", "")
                tag = re.fullmatch(r'"([0-9]{1,12})"', environ.get("HTTP_IF_MATCH", ""))
                if re.fullmatch(r"[A-Za-z0-9_-]{16,128}", key) is None or tag is None:
                    raise GatewayError(428, "write_preconditions", "Refresh the ledger before attempting this save.")
                expected = int(tag.group(1))
                digest = sha256(b"\0".join((method.encode(), path.encode(), query.encode(), body))).hexdigest()

        with ledger.lock:
            try:
                return ledger.invoke(method, path, query, body, headers, expected, key, digest)
            except SheetAccessError as exc:
                ledger.discard()
                raise not_configured() from exc
            except SheetConflict as exc:
                raise stale() from exc
            except (SheetError, EngineError, sqlite3.Error, OSError) as exc:
                LOGGER.warning("Ledger operation failed (%s)", type(exc).__name__)
                raise GatewayError(503, "backend_unavailable", "The ledger backend is unavailable. Try again.") from exc

    @staticmethod
    def read_body(environ):
        try:
            size = int(environ.get("CONTENT_LENGTH") or "0")
        except ValueError as exc:
            raise GatewayError(400, "invalid_request", "The request body is invalid.") from exc
        if size < 0 or size > MAX_BODY:
            raise GatewayError(413, "request_too_large", "The request exceeds the server's upload size limit.")
        return environ["wsgi.input"].read(size)

    @staticmethod
    def restrict_profile(body):
        try:
            data = json.loads(body)
            if not isinstance(data, dict):
                raise ValueError
        except (ValueError, UnicodeError) as exc:
            raise GatewayError(400, "invalid_request", "The profile update is invalid.") from exc
        for field in list(data):
            if field.casefold() in {"email", "password", "oldpassword"}:
                if data.pop(field) not in ("", None):
                    raise GatewayError(400, "profile_identity", "This edition uses a shared ledger profile.")
        return json.dumps(data).encode()

    def run_scheduler(self):
        def loop():
            while not self.stop.is_set():
                for ledger in self.ledgers.values():
                    with ledger.lock:
                        try:
                            ledger.schedule(int(time()) // 900 * 900)
                        except (GatewayError, SheetError, EngineError, sqlite3.Error, OSError) as exc:
                            LOGGER.warning("Ledger schedule check failed (%s)", type(exc).__name__)
                self.stop.wait(30)

        worker = Thread(target=loop, daemon=True)
        worker.start()
        return worker


def main():
    from waitress import serve

    logging.basicConfig(level=logging.INFO)
    sheet_ids = {value.strip() for value in os.environ.get("EZBK_SPREADSHEET_IDS", "").split(",") if value.strip()}
    if not sheet_ids or any(not SPREADSHEET_ID.fullmatch(sheet_id) for sheet_id in sheet_ids):
        raise SystemExit("Set EZBK_SPREADSHEET_IDS to the comma-separated allowed spreadsheet IDs.")
    origins = DEFAULT_ORIGINS | {
        value.strip() for value in os.environ.get("EZBK_EXTRA_ORIGINS", "").split(",") if value.strip()
    }
    binary = os.environ.get("EZBK_ENGINE", "/opt/ezbk/ezbookkeeping-engine")
    assets = os.environ.get("EZBK_ENGINE_ASSETS", "/opt/ezbk/upstream")
    runtime = Path(os.environ.get("EZBK_RUNTIME_DIR", "/run/ezbk"))
    runtime.mkdir(exist_ok=True, parents=True, mode=0o700)
    currency = os.environ.get("EZBK_DEFAULT_CURRENCY", "INR")
    gateway = Gateway(sheet_ids, lambda tables: Engine(binary, assets, runtime, tables, currency), origins=origins)
    gateway.run_scheduler()
    try:
        serve(gateway, host="0.0.0.0", port=int(os.environ.get("PORT", "8080")), max_request_body_size=MAX_BODY)
    finally:
        gateway.stop.set()
        for ledger in gateway.ledgers.values():
            with ledger.lock:
                ledger.discard()


if __name__ == "__main__":
    main()
