"""Marketplace import, worker invocation, and rendering of the existing Word template."""
import io
import json
import os
import re
import subprocess
import sys
import zipfile
from datetime import date
from pathlib import Path
from urllib.error import URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, build_opener
from xml.sax.saxutils import escape

from document_agent import FIELDS

ROOT = Path(__file__).resolve().parent
TEMPLATE = ROOT.parent / "PR10 — демо-документы CS Medica" / "Шаблон разрешительного документа.docx"
MARKET_PORT = int(os.environ.get("PR10_POLKA_PORT", "4317"))
MARKET = f"http://127.0.0.1:{MARKET_PORT}"
MARKET_PUBLIC = os.environ.get("PR10_POLKA_PUBLIC_URL", MARKET).rstrip("/")
PLACEHOLDERS = {
    "номер_документа": "document_number",
    "дата_выдачи": "issued",
    "дата_окончания": "expires",
    "наименование": "name",
    "модель": "model",
    "артикул": "sku",
    "исполнение": "variant",
    "область_действия": "scope",
}


class WorkflowError(Exception):
    def __init__(self, status, message):
        self.status = status
        super().__init__(message)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def bounded_text(value, limit):
    if not isinstance(value, str):
        return ""
    text = "".join(char for char in value if ord(char) >= 32 or char in "\t\n\r")
    return text.strip()[:limit]


def read_market(url):
    try:
        source = urlsplit(url)
    except ValueError:
        raise WorkflowError(400, "Вставьте ссылку на локальный каталог «Полка».") from None
    public = urlsplit(MARKET_PUBLIC)
    path = source.path
    origin = (source.scheme, source.netloc)
    if origin == (public.scheme, public.netloc):
        prefix = public.path.rstrip("/")
        if prefix and path != prefix and not path.startswith(prefix + "/"):
            raise WorkflowError(400, "Укажите адрес каталога «Полка».")
        path = path[len(prefix):]
    elif origin not in {("http", f"127.0.0.1:{MARKET_PORT}"), ("http", f"localhost:{MARKET_PORT}")}:
        raise WorkflowError(400, "Укажите настроенный адрес каталога «Полка».")
    product_match = re.fullmatch(r"/(?:api/)?products/([0-9a-fA-F-]{36})/?", path)
    if path not in {"", "/", "/api/products", "/api/products/"} and not product_match:
        raise WorkflowError(400, "Укажите адрес каталога «Полка» или ссылку на карточку товара.")
    product_id = product_match[1].lower() if product_match else None
    try:
        opener = build_opener(ProxyHandler({}), NoRedirect())
        with opener.open(MARKET + "/api/products?view=registry", timeout=6) as response:
            encoded = response.read(4_000_001)
        if len(encoded) > 4_000_000:
            raise ValueError("Catalog is too large")
        items = json.loads(encoded)
        if not isinstance(items, list):
            raise ValueError("Expected a list")
    except (URLError, TimeoutError, OSError, ValueError):
        raise WorkflowError(502, "Не удалось прочитать «Полку». Проверьте, что витрина открывается.") from None
    products = []
    for item in items:
        if not isinstance(item, dict):
            continue
        item_id = bounded_text(item.get("id"), 80)
        if product_id and item_id.lower() != product_id:
            continue
        name = bounded_text(item.get("name"), 160)
        if not item_id or not name:
            continue
        products.append({
            "id": item_id, "name": name,
            "description": bounded_text(item.get("description"), 10000),
            "facts": bounded_text(item.get("facts"), 2000),
        })
    if product_id and not products:
        raise WorkflowError(404, "Этой карточки нет в каталоге «Полка».")
    return products


def run_agent(payload, key):
    source = {
        "name": bounded_text(payload.get("name"), 160),
        "description": bounded_text(payload.get("description"), 10000),
        "facts": bounded_text(payload.get("facts"), 2000),
    }
    if not source["description"]:
        raise WorkflowError(400, "Добавьте описание товара или импортируйте карточку из «Полки».")
    if not key:
        raise WorkflowError(400, "Добавьте ключ OpenRouter в настройках агента.")
    try:
        run = subprocess.run(
            [sys.executable, str(ROOT / "document_agent.py")],
            input=json.dumps({"source": source, "key": key}, ensure_ascii=False).encode("utf-8"),
            capture_output=True, timeout=62,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        result = json.loads(run.stdout)
        if run.returncode or not isinstance(result, dict):
            raise ValueError("Invalid agent response")
    except subprocess.TimeoutExpired:
        raise WorkflowError(504, "Агент не успел ответить. Попробуйте ещё раз.") from None
    except (OSError, ValueError):
        raise WorkflowError(502, "Не удалось получить результат от агента.") from None
    if "error" in result:
        raise WorkflowError(502, result["error"])
    return result


def render_document(payload):
    fields = {field: bounded_text(payload.get(field), limit) for field, limit in FIELDS.items()}
    if not fields["name"]:
        raise WorkflowError(400, "Укажите наименование изделия.")
    dates = {}
    for field in ("issued", "expires"):
        if fields[field]:
            try:
                dates[field] = date.fromisoformat(fields[field])
            except ValueError:
                raise WorkflowError(400, "Проверьте даты выдачи и окончания.") from None
    if "issued" in dates and "expires" in dates and dates["issued"] > dates["expires"]:
        raise WorkflowError(400, "Дата окончания должна быть не раньше даты выдачи.")
    for field, value in dates.items():
        fields[field] = value.strftime("%d.%m.%Y")

    pattern = re.compile(r"\{\{([а-яё_]+)\}\}", re.IGNORECASE)
    output = io.BytesIO()
    try:
        with zipfile.ZipFile(TEMPLATE) as original, zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as filled:
            for entry in original.infolist():
                content = original.read(entry)
                if entry.filename == "word/document.xml":
                    xml = content.decode("utf-8")
                    if set(pattern.findall(xml)) != PLACEHOLDERS.keys():
                        raise ValueError("Unexpected template placeholders")
                    xml = pattern.sub(lambda match: escape(fields[PLACEHOLDERS[match[1]]] or "Не указано"), xml)
                    content = xml.encode("utf-8")
                filled.writestr(entry, content)
    except (OSError, KeyError, ValueError, zipfile.BadZipFile):
        raise WorkflowError(500, "Не удалось заполнить шаблон Word в папке демо-документов.") from None
    identifier = fields["model"] or fields["sku"] or fields["name"]
    safe_name = re.sub(r'[^\w .-]+', "-", identifier).strip(" .-")[:60]
    filename = f"Черновик РУ — {safe_name or 'CS Medica'}.docx"
    return filename, output.getvalue()
