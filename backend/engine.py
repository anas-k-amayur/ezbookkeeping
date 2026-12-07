"""Run the upstream engine against a disposable SQLite projection of the sheet."""

import configparser
from contextlib import closing
from dataclasses import dataclass
import http.client
import os
from pathlib import Path
import secrets
import socket
import sqlite3
import subprocess
from tempfile import TemporaryDirectory
import time


class EngineError(Exception):
    pass


@dataclass(frozen=True)
class Response:
    status: int
    body: bytes
    content_type: str
    disposition: str = ""


def quote_identifier(name):
    return '"' + name.replace('"', '""') + '"'


class Engine:
    # These upstream tables are only used by features disabled in the gateway.
    PRIVATE_TABLES = {
        "token_record", "two_factor", "two_factor_recovery_code",
        "user_external_auth", "transaction_picture_info", "user_custom_icon",
    }

    def __init__(self, binary, assets, runtime, tables, currency):
        self.directory = TemporaryDirectory(prefix="ledger-", dir=runtime)
        self.root = Path(self.directory.name).resolve()
        self.database = self.root / "ledger.db"
        self.config = self.root / "engine.ini"
        self.binary = str(Path(binary).resolve())
        self.assets = Path(assets).resolve()
        self.key = secrets.token_urlsafe(48)
        self.process = None
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            self.port = listener.getsockname()[1]
        try:
            (self.root / "storage").mkdir()
            self.configure()
            self.run("database", "update")
            if tables:
                self.restore(tables)
            else:
                self.run(
                    "userdata", "user-add", "--username", "ledger", "--email",
                    "ledger@example.invalid", "--nickname", "Ledger", "--password",
                    secrets.token_urlsafe(32), "--default-currency", currency,
                )
            with closing(sqlite3.connect(self.database)) as db, db:
                users = db.execute('SELECT uid FROM "user" WHERE deleted = 0').fetchall()
                if len(users) != 1 or users[0][0] < 1:
                    raise EngineError("The ledger must contain one active profile.")
                self.uid = str(users[0][0])
                db.execute('UPDATE "user" SET password = ?, salt = ?', ("", ""))
            self.start()
        except Exception:
            self.close()
            raise

    def configure(self):
        config = configparser.ConfigParser(interpolation=None)
        config.read(self.assets / "conf" / "ezbookkeeping.ini", encoding="utf-8")
        updates = {
            "server": {
                "protocol": "http", "http_addr": "127.0.0.1", "http_port": str(self.port),
                "static_root_path": (self.assets / "public").as_posix(),
                "log_request": "false",
            },
            "database": {
                "type": "sqlite3", "db_path": self.database.as_posix(),
                "auto_update_database": "false",
            },
            "storage": {"local_filesystem_path": (self.root / "storage").as_posix()},
            "log": {"mode": "console", "level": "error"},
            "security": {"secret_key": secrets.token_hex(48), "enable_api_token": "false"},
            "auth": {
                "enable_internal_auth": "false", "enable_oauth2_auth": "false",
                "enable_two_factor": "false", "enable_forget_password": "false",
            },
            "user": {
                "enable_register": "false", "enable_custom_icon": "false",
                "enable_transaction_picture": "false", "avatar_provider": "",
                "enable_scheduled_transaction": "true",
            },
            "map": {"map_data_fetch_proxy": "false"},
            "mcp": {"enable_mcp": "false"},
            "data": {"enable_import": "true", "enable_export": "true"},
        }
        config.read_dict(updates)
        with self.config.open("w", encoding="utf-8") as file:
            config.write(file)

    def command(self, *arguments):
        return [self.binary, "--conf-path", str(self.config), "--no-boot-log", *arguments]

    @staticmethod
    def environment():
        return {
            key: value for key, value in os.environ.items()
            if not key.startswith(("GOOGLE_", "EZBOOKKEEPING_", "EBK_", "EZBK_"))
        }

    def run(self, *arguments):
        try:
            subprocess.run(
                self.command(*arguments), cwd=self.assets, env=self.environment(),
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=35, check=True,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            raise EngineError("Could not initialize the ezBookkeeping database.") from exc

    def start(self):
        env = self.environment() | {
            "EZBK_LEDGER_ENGINE_KEY": self.key, "EZBK_LEDGER_ENGINE_UID": self.uid,
        }
        # Avoid persisting upstream request logs or financial payloads.
        self.process = subprocess.Popen(
            self.command("server", "run"), cwd=self.assets, env=env,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        deadline = time.monotonic() + 15
        while self.process.poll() is None and time.monotonic() < deadline:
            try:
                response = self.request("GET", "/api/v1/systems/version.json", timeout=1)
                if response.status == 200:
                    return
            except EngineError:
                pass
            time.sleep(0.1)
        raise EngineError("The private ezBookkeeping engine failed to start.")

    def close(self):
        if self.process is not None and self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
        self.directory.cleanup()

    def request(self, method, path, body=None, headers=None, timeout=110):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        headers = dict(headers or {}, **{"X-Ledger-Engine-Key": self.key})
        try:
            conn.request(method, path, body, headers)
            with conn.getresponse() as response:
                return Response(
                    response.status, response.read(), response.getheader("Content-Type", ""),
                    response.getheader("Content-Disposition", ""),
                )
        except (OSError, http.client.HTTPException, ValueError) as exc:
            raise EngineError("The private ezBookkeeping engine is unavailable.") from exc
        finally:
            conn.close()

    def table_columns(self, db):
        tables = db.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
        )
        return {
            table: [field[1] for field in db.execute(f"PRAGMA table_info({quote_identifier(table)})")]
            for (table,) in tables if table not in self.PRIVATE_TABLES
        }

    def snapshot(self):
        with closing(sqlite3.connect(self.database)) as db:
            return {
                table: {
                    "columns": columns,
                    "rows": [list(row) for row in db.execute(f"SELECT * FROM {quote_identifier(table)} ORDER BY rowid")],
                }
                for table, columns in self.table_columns(db).items()
            }

    def restore(self, tables):
        with closing(sqlite3.connect(self.database)) as db, db:
            schema = self.table_columns(db)
            if set(tables) != set(schema):
                raise EngineError("The Google Sheet does not match the v2.2.0 ledger schema.")
            for table, columns in schema.items():
                content = tables[table]
                if content["columns"] != columns:
                    raise EngineError("The Google Sheet columns do not match the v2.2.0 ledger schema.")
                placeholders = ", ".join("?" for _ in columns)
                db.executemany(f"INSERT INTO {quote_identifier(table)} VALUES ({placeholders})", content["rows"])
