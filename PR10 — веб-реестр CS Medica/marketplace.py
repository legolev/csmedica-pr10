"""Synchronize the register with the Polka cards and publish generated drafts."""
import hashlib
import io
import json
import re
import unicodedata
import zipfile
from datetime import datetime, timedelta, timezone
from urllib.error import HTTPError, URLError
from urllib.parse import quote
from urllib.request import ProxyHandler, Request, build_opener
from xml.etree import ElementTree

from document_agent import normalize_date
from generation import MARKET, MARKET_PUBLIC, NoRedirect, WorkflowError, bounded_text

UUID = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")
MODEL_CODE = re.compile(r"\b[A-Z]{2,}[A-Z0-9]*-[A-Z0-9-]*[0-9][A-Z0-9-]*\b")
DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
MOSCOW = timezone(timedelta(hours=3))
WORD = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"


def clean_id(value):
    return isinstance(value, str) and UUID.fullmatch(value) is not None


def tokens(value):
    return " ".join(re.findall(r"[^\W_]+", unicodedata.normalize("NFKC", value).casefold().replace("ё", "е")))


def identifier_in(identifier, text):
    return bool(identifier) and f" {identifier} " in f" {text} "


def explicit_value(item, field, russian_label):
    direct = bounded_text(item.get(field), 80)
    if direct:
        return direct
    source = bounded_text(item.get("facts"), 2000)
    match = re.search(rf"(?:^|[;\n])\s*{russian_label}\s*[:=]\s*([^;\n,]+)", source, re.IGNORECASE)
    return match[1].strip()[:80] if match else ""


def match_product(item, candidates):
    sku = explicit_value(item, "sku", "артикул")
    model = explicit_value(item, "model", "модель")
    name = tokens(item["name"])
    facts = tokens(bounded_text(item.get("facts"), 2000))
    found_sku = {
        product["sku"] for product in candidates
        if (tokens(sku) == tokens(product["sku"]) if sku else
            identifier_in(tokens(product["sku"]), name) or identifier_in(tokens(product["sku"]), facts))
    }
    found_model = {
        product["sku"] for product in candidates if product["model"] and
        (tokens(model) == tokens(product["model"]) if model else identifier_in(tokens(product["model"]), name))
    }
    candidates_by_id = found_sku | found_model
    if candidates_by_id:
        return (next(iter(candidates_by_id)), False) if len(candidates_by_id) == 1 else (None, True)
    if sku or model:
        return None, False
    matching_names = [product["sku"] for product in candidates if name == tokens(product["name"])]
    return (matching_names[0], False) if len(matching_names) == 1 else (None, len(matching_names) > 1)


def read_polka(path, limit, data=None, headers=None):
    opener = build_opener(ProxyHandler({}), NoRedirect())
    request = Request(MARKET + path, data=data, headers=headers or {})
    try:
        with opener.open(request, timeout=10) as response:
            content = response.read(limit + 1)
        if not content or len(content) > limit:
            raise WorkflowError(502, "«Полка» вернула ответ недопустимого размера.")
        return content
    except HTTPError as error:
        if error.code in {404, 409}:
            description = "Карточка или файл больше не найдены в «Полке»."
            if error.code == 409:
                description = "В карточке уже есть файл. Черновик можно скачать, а вложение заменить в «Полке»."
            raise WorkflowError(error.code, description) from None
        raise WorkflowError(502, f"«Полка» вернула ошибку HTTP {error.code}.") from None
    except (URLError, TimeoutError, OSError):
        raise WorkflowError(502, "Не удалось связаться с «Полкой». Проверьте, что витрина открывается.") from None


def snapshot(item):
    result = {
        "name": item["name"],
        "status": "marked" if item.get("hasMedicalDocuments") is True else "missing",
    }
    attached = item.get("document")
    if not isinstance(attached, dict):
        return result
    revision = attached.get("id")
    filename = bounded_text(attached.get("name"), 220)
    result.update(status="unavailable", filename=filename)
    if not clean_id(revision) or not filename:
        return result
    path = f"/api/products/{item['id']}/document/{revision}/download"
    try:
        content = read_polka(path, 20 * 1024 * 1024)
    except WorkflowError:
        return result
    result.update(
        status="file", url=MARKET_PUBLIC + path, digest=hashlib.sha256(content).hexdigest(),
        details=docx_fields(content) if filename.lower().endswith(".docx") else {},
    )
    return result


def docx_fields(content):
    fields = {
        "номер документа": "number",
        "дата окончания": "expires",
        "дата окончания демо": "expires",
        "дата окончания действия": "expires",
        "срок действия до": "expires",
        "внутренний артикул": "sku",
        "артикул": "sku",
        "модель": "model",
    }
    try:
        with zipfile.ZipFile(io.BytesIO(content)) as document:
            entry = document.getinfo("word/document.xml")
            if entry.file_size > 1_000_000:
                return {}
            root = ElementTree.fromstring(document.read(entry))
    except (ValueError, KeyError, RuntimeError, zipfile.BadZipFile, ElementTree.ParseError):
        return {}

    result = {}
    for row in root.iter(WORD + "tr"):
        cells = row.findall(WORD + "tc")
        if len(cells) != 2:
            continue
        label, value = ["".join(node.text or "" for node in cell.iter(WORD + "t")).strip() for cell in cells]
        field = fields.get(tokens(label))
        if field and tokens(value) not in {"", "не указано", "нет данных"}:
            result[field] = normalize_date(value) if field == "expires" else value[:100]
    return result


def summarize_card(card, registry, local_hashes, *, today=None):
    details = card.pop("details", {})
    digest = card.pop("digest", None)
    if digest and local_hashes:
        card["relation"] = "same" if digest in local_hashes else "different"
    if card["status"] != "file":
        return card
    model = details.get("model")
    sku = details.get("sku")
    compared = []
    if registry["model"] and model:
        compared.append(tokens(registry["model"]) == tokens(model))
    expected_sku = card.get("marketSku") if registry["sku"].startswith("PLK-") else registry["sku"]
    if expected_sku and sku:
        compared.append(tokens(expected_sku) == tokens(sku))
    if compared:
        card["identity"] = "match" if all(compared) else "different"
    card["number"] = details.get("number", "")
    if expires := details.get("expires"):
        today = today or datetime.now(MOSCOW).date()
        days = (datetime.fromisoformat(expires).date() - today).days
        card["expires"] = expires
        card["validity"] = "expired" if days < 0 else "soon" if days <= 60 else "current"
    return card


def sync(database):
    try:
        items = json.loads(read_polka("/api/products?view=registry", 4_000_000))
        if not isinstance(items, list) or any(not isinstance(item, dict) or not clean_id(item.get("id"))
                                              or not bounded_text(item.get("name"), 160) for item in items):
            raise ValueError("Invalid catalog")
        if len({item["id"] for item in items}) != len(items):
            raise ValueError("Duplicate cards")
    except (ValueError, UnicodeError):
        raise WorkflowError(502, "Не удалось прочитать карточки «Полки».") from None
    inspected = [(item, snapshot(item)) for item in items]
    synced_at = datetime.now(MOSCOW).isoformat(timespec="seconds")
    added = 0
    ambiguous = 0
    with database:
        database.execute("BEGIN IMMEDIATE")
        linked = {row["id"]: row["sku"] for row in database.execute("SELECT id, sku FROM market_cards")}
        registry = {row["sku"]: row for row in database.execute("SELECT sku, name, model FROM products")}
        candidates = [row for row in registry.values() if not row["sku"].startswith("PLK-")]
        database.execute("UPDATE market_cards SET active = 0")
        for item, card in inspected:
            card_id = item["id"]
            sku = linked.get(card_id)
            if not sku:
                sku, uncertain = match_product(item, candidates)
                ambiguous += uncertain
            market_sku = explicit_value(item, "sku", "артикул")
            model = explicit_value(item, "model", "модель")
            if not model and (code := MODEL_CODE.search(item["name"])) and tokens(code[0]) != tokens(market_sku):
                model = code[0]
            if market_sku:
                card["marketSku"] = market_sku
            if not sku:
                sku = "PLK-" + card_id
                database.execute("INSERT INTO products VALUES (?, ?, ?)", (sku, model, item["name"]))
                added += 1
            elif sku.startswith("PLK-"):
                database.execute("UPDATE products SET name = ?, model = ? WHERE sku = ?", (item["name"], model, sku))
            if sku.startswith("PLK-"):
                registry[sku] = {"sku": sku, "model": model}
            local_hashes = {
                hashlib.sha256(row["content"]).hexdigest()
                for row in database.execute("SELECT content FROM documents WHERE sku = ?", (sku,))
            } if "digest" in card else set()
            card = summarize_card(card, registry[sku], local_hashes)
            card.update(id=card_id, syncedAt=synced_at)
            database.execute("""
                INSERT INTO market_cards(id, sku, active, snapshot) VALUES (?, ?, 1, ?)
                ON CONFLICT(id) DO UPDATE SET active = 1, snapshot = excluded.snapshot
            """, (card_id, sku, json.dumps(card, ensure_ascii=False)))
    return {"checked": len(items), "added": added, "ambiguous": ambiguous, "at": synced_at}


def publish(card_id, name, content):
    if not clean_id(card_id):
        raise WorkflowError(400, "Выберите карточку «Полки» для загрузки.")
    result = read_polka(f"/api/products/{card_id}/document", 65536, data=content, headers={
        "Content-Type": DOCX,
        "X-Document-Name": quote(name, safe=""),
    })
    try:
        card = json.loads(result)
        revision = card["document"]["id"]
        if card["id"] != card_id or not clean_id(revision):
            raise ValueError("Incorrect target")
        return {
            "name": card["name"],
            "filename": card["document"]["name"],
            "url": f"{MARKET_PUBLIC}/api/products/{card_id}/document/{revision}/preview",
        }
    except (KeyError, TypeError, ValueError):
        raise WorkflowError(502, "«Полка» не подтвердила загрузку файла.") from None
