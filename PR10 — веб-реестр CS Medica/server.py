import argparse
import io
import json
import os
import re
import sqlite3
import webbrowser
import zipfile
from contextlib import closing
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock
from urllib.parse import quote, urlsplit
from urllib.request import urlopen

from document_agent import MODEL, load_key
from generation import MARKET_PUBLIC, WorkflowError, bounded_text, read_market, render_document, run_agent
from marketplace import publish, sync

ROOT = Path(__file__).resolve().parent
MAX_FILE = 15 * 1024 * 1024
STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/styles.css": ("styles.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/generation.js": ("generation.js", "text/javascript; charset=utf-8"),
}
DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
SIGNATURES = {
    ".pdf": (b"%PDF-", "application/pdf"),
    ".png": (b"\x89PNG\r\n\x1a\n", "image/png"),
    ".jpg": (b"\xff\xd8\xff", "image/jpeg"),
    ".jpeg": (b"\xff\xd8\xff", "image/jpeg"),
}


def connect(path):
    database = sqlite3.connect(path)
    database.row_factory = sqlite3.Row
    database.execute("PRAGMA foreign_keys = ON")
    return database


def initialize(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with closing(connect(path)) as database:
        database.executescript("""
            CREATE TABLE IF NOT EXISTS products (
                sku TEXT PRIMARY KEY,
                model TEXT NOT NULL,
                name TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS documents (
                id INTEGER PRIMARY KEY,
                sku TEXT NOT NULL REFERENCES products(sku),
                name TEXT NOT NULL,
                mime TEXT NOT NULL,
                content BLOB NOT NULL,
                is_demo INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS documents_sku ON documents(sku, id);
            CREATE TABLE IF NOT EXISTS market_cards (
                id TEXT PRIMARY KEY,
                sku TEXT NOT NULL REFERENCES products(sku),
                active INTEGER NOT NULL,
                snapshot TEXT NOT NULL
            );
        """)
        with database:
            if database.execute("SELECT 1 FROM products LIMIT 1").fetchone():
                return
            catalog = json.loads((ROOT / "seed" / "catalog.json").read_text(encoding="utf-8"))
            for product in catalog:
                sku = product["sku"]
                database.execute(
                    "INSERT INTO products VALUES (?, ?, ?)", (sku, product["model"], product["name"])
                )
                if name := product.get("document"):
                    database.execute(
                        "INSERT INTO documents(sku, name, mime, content, is_demo) VALUES (?, ?, ?, ?, 1)",
                        (sku, name, DOCX, (ROOT / "seed" / name).read_bytes()),
                    )


def identify(name, content):
    suffix = Path(name).suffix.lower()
    if suffix in SIGNATURES:
        signature, mime = SIGNATURES[suffix]
        return mime if content.startswith(signature) else None
    if suffix == ".docx":
        try:
            with zipfile.ZipFile(io.BytesIO(content)) as archive:
                if {"[Content_Types].xml", "word/document.xml"}.issubset(archive.namelist()):
                    return DOCX
        except (zipfile.BadZipFile, ValueError):
            pass
    return None


class RegistryServer(ThreadingHTTPServer):
    allow_reuse_address = os.name != "nt"

    def __init__(self, address, database):
        self.database = database
        self.market_lock = Lock()
        self.visitor_keys = os.environ.get("CSMEDICA_VISITOR_KEYS") == "1"
        self.agent_key = "" if self.visitor_keys else load_key(os.environ.get("OPENROUTER_API_KEY"))
        super().__init__(address, RequestHandler)


class RequestHandler(BaseHTTPRequestHandler):
    def respond(self, status, mime, body, filename=None):
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        )
        if filename:
            self.send_header("Content-Disposition", "attachment; filename*=UTF-8''" + quote(filename, safe=""))
        self.end_headers()
        self.wfile.write(body)

    def json(self, status, data):
        self.respond(status, "application/json; charset=utf-8", json.dumps(data, ensure_ascii=False).encode())

    def local_request(self):
        port = self.server.server_port
        host = self.headers.get("Host")
        origin = self.headers.get("Origin")
        proxy_origin = os.environ.get("PR10_PUBLIC_ORIGIN", "")
        if host not in {f"127.0.0.1:{port}", f"localhost:{port}"} or (
            origin is not None and origin not in {f"http://{host}", proxy_origin}
        ):
            self.json(403, {"error": "Откройте приложение по локальному адресу."})
            return False
        return True

    def do_GET(self):
        if not self.local_request():
            return
        path = urlsplit(self.path).path
        if path in STATIC:
            name, mime = STATIC[path]
            self.respond(200, mime, (ROOT / "static" / name).read_bytes())
            return
        if path == "/api/health":
            self.json(200, {"app": "cs-medica-pr10"})
            return
        if path == "/api/generation/settings":
            self.json(200, self.generation_settings())
            return
        if path == "/api/products":
            self.list_products()
            return
        if match := re.fullmatch(r"/api/documents/([0-9]{1,18})", path):
            with closing(connect(self.server.database)) as database:
                document = database.execute(
                    "SELECT name, mime, content FROM documents WHERE id = ?", (int(match[1]),)
                ).fetchone()
            if document is not None:
                self.respond(200, document["mime"], document["content"], document["name"])
                return
        self.json(404, {"error": "Страница или файл не найдены."})

    def list_products(self):
        with closing(connect(self.server.database)) as database:
            database.execute("BEGIN")
            rows = database.execute("""
                SELECT p.sku, p.model, p.name, d.id, d.name AS filename, d.is_demo
                FROM products AS p LEFT JOIN documents AS d ON d.sku = p.sku
                ORDER BY p.sku, d.id DESC
            """).fetchall()
            market_rows = database.execute("SELECT sku, active, snapshot FROM market_cards ORDER BY id").fetchall()
        products = {}
        for row in rows:
            sku = row["sku"]
            if sku not in products:
                products[sku] = dict(sku=sku, model=row["model"], name=row["name"], documents=[], market=[])
            if row["id"] is not None:
                products[sku]["documents"].append(dict(id=row["id"], name=row["filename"], demo=bool(row["is_demo"])))
        for row in market_rows:
            card = json.loads(row["snapshot"])
            if not row["active"]:
                card = {"id": card["id"], "name": card["name"], "status": "inactive",
                        "marketSku": card.get("marketSku", "")}
            products[row["sku"]]["market"].append(card)
        self.json(200, list(products.values()))

    def do_POST(self):
        if not self.local_request():
            return
        path = urlsplit(self.path).path
        if path == "/api/market/sync":
            try:
                self.json(200, self.synchronize_market())
            except WorkflowError as error:
                self.json(error.status, {"error": str(error)})
            return
        if path.startswith("/api/generation/"):
            self.generation_request(path)
            return
        if path != "/api/documents":
            self.json(404, {"error": "Страница не найдена."})
            return
        try:
            sku, name, content = self.read_upload()
        except UploadError as error:
            self.json(error.status, {"error": str(error)})
            return
        mime = identify(name, content)
        if mime is None:
            self.json(415, {"error": "Выберите файл PDF, DOCX, JPG или PNG и проверьте его формат."})
            return
        with closing(connect(self.server.database)) as database, database:
            if not database.execute("SELECT 1 FROM products WHERE sku = ?", (sku,)).fetchone():
                self.json(404, {"error": "Товар не найден. Обновите реестр и выберите его снова."})
                return
            document_id = database.execute(
                "INSERT INTO documents(sku, name, mime, content) VALUES (?, ?, ?, ?)",
                (sku, name, mime, content),
            ).lastrowid
        self.json(201, {"id": document_id, "sku": sku, "name": name, "demo": False})


    def synchronize_market(self):
        with self.server.market_lock, closing(connect(self.server.database)) as database:
            return sync(database)

    def request_agent_key(self):
        if self.server.visitor_keys:
            return load_key(self.headers.get("X-OpenRouter-Key"))
        return self.server.agent_key

    def generation_settings(self, key=None):
        return {
            "model": MODEL,
            "ready": bool(self.request_agent_key() if key is None else key),
            "marketUrl": MARKET_PUBLIC + "/",
            "visitorKey": self.server.visitor_keys,
        }

    def read_json(self):
        if self.headers.get_content_type() != "application/json":
            raise WorkflowError(415, "Ожидались данные формы.")
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 65536:
                raise ValueError("Invalid body length")
            self.connection.settimeout(15)
            payload = json.loads(self.rfile.read(length))
            if not isinstance(payload, dict):
                raise ValueError("Expected an object")
            return payload
        except (ValueError, TimeoutError):
            raise WorkflowError(400, "Не удалось прочитать данные формы.") from None

    def generation_request(self, path):
        try:
            payload = self.read_json()
            if path == "/api/generation/settings":
                key = load_key(payload.get("key"))
                if not key:
                    raise WorkflowError(400, "Проверьте формат ключа OpenRouter.")
                if not self.server.visitor_keys:
                    self.server.agent_key = key
                self.json(200, self.generation_settings(key))
            elif path == "/api/generation/market":
                self.json(200, read_market(bounded_text(payload.get("url"), 300)))
            elif path == "/api/generation/extract":
                self.json(200, run_agent(payload, self.request_agent_key()))
            elif path == "/api/generation/publish":
                filename, content = render_document(payload)
                result = publish(payload.get("marketId"), filename, content)
                try:
                    self.synchronize_market()
                    result["synced"] = True
                except WorkflowError:
                    result["synced"] = False
                self.json(200, result)
            elif path == "/api/generation/docx":
                filename, content = render_document(payload)
                self.respond(200, DOCX, content, filename)
            else:
                self.json(404, {"error": "Страница не найдена."})
        except WorkflowError as error:
            self.json(error.status, {"error": str(error)})

    def read_upload(self):
        if self.headers.get_content_type() != "multipart/form-data":
            raise UploadError(400, "Загрузите файл через форму.")
        try:
            size = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            raise UploadError(400, "Не удалось прочитать файл.") from None
        if size > MAX_FILE + 65536:
            raise UploadError(413, "Размер файла превышает 15 МБ.")
        if size <= 0:
            raise UploadError(400, "Выберите файл.")
        self.connection.settimeout(20)
        try:
            body = self.rfile.read(size)
        except TimeoutError:
            raise UploadError(408, "Загрузка прервалась. Попробуйте ещё раз.") from None

        header = self.headers.get("Content-Type").encode("utf-8")
        message = BytesParser(policy=policy.default).parsebytes(
            b"Content-Type: " + header + b"\r\nMIME-Version: 1.0\r\n\r\n" + body
        )
        if message.defects or len(body) != size:
            raise UploadError(400, "Загрузка прервалась. Попробуйте ещё раз.")
        fields = {}
        for part in message.iter_parts():
            key = part.get_param("name", header="content-disposition")
            if key in {"sku", "file"} and key not in fields:
                fields[key] = part
            else:
                raise UploadError(400, "Проверьте выбранный товар и файл.")
        if fields.keys() != {"sku", "file"}:
            raise UploadError(400, "Выберите товар и файл.")
        sku = (fields["sku"].get_payload(decode=True) or b"").decode("ascii", errors="replace").strip()
        raw_name = fields["file"].get_filename() or ""
        name = raw_name.replace("\\", "/").rsplit("/", 1)[-1].strip()
        content = fields["file"].get_payload(decode=True)
        if not name or len(name) > 220 or any(ord(char) < 32 or ord(char) == 127 for char in name) or not content:
            raise UploadError(400, "Выберите непустой файл с корректным именем.")
        if len(content) > MAX_FILE:
            raise UploadError(413, "Размер файла превышает 15 МБ.")
        return sku, name, content


class UploadError(Exception):
    def __init__(self, status, message):
        self.status = status
        super().__init__(message)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8710)
    parser.add_argument("--data-dir", type=Path, default=ROOT / "data")
    parser.add_argument("--open", action="store_true")
    args = parser.parse_args()
    database = args.data_dir / "registry.sqlite3"
    try:
        server = RegistryServer(("127.0.0.1", args.port), database)
    except OSError:
        url = f"http://127.0.0.1:{args.port}/"
        if args.open:
            try:
                with urlopen(url + "api/health", timeout=2) as response:
                    existing = json.load(response).get("app") == "cs-medica-pr10"
            except (OSError, ValueError):
                existing = False
            if existing:
                webbrowser.open(url)
                return
        raise
    with server:
        initialize(database)
        url = f"http://127.0.0.1:{server.server_port}/"
        print(f"PR10: {url}", flush=True)
        if args.open:
            webbrowser.open(url)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
