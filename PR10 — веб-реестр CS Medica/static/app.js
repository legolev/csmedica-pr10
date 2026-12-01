"use strict";

const byId = (id) => document.getElementById(id);
const tbody = byId("products");
const statusFilter = byId("filter");
const search = byId("search");
const productChoice = byId("product");
const fileInput = byId("file");
const drop = byId("drop");
const submit = byId("submit");
const feedback = byId("feedback");
const navButtons = [...document.querySelectorAll("[data-nav]")];
let products = [];
let selectedFile = null;
let submitting = false;
let loaded = false;
const fileLimit = 15 * 1024 * 1024;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

async function request(url, options) {
  let response;
  try {
    response = await fetch(url, options);
  } catch {
    throw new Error("Не удалось связаться с локальным реестром.");
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || data === null) {
    throw new Error(data?.error || "Не удалось выполнить запрос. Попробуйте ещё раз.");
  }
  return data;
}

function setFeedback(text, error = false) {
  feedback.textContent = text;
  feedback.hidden = !text;
  feedback.classList.toggle("error", error);
}

function chooseFile(file, forceReset = false) {
  selectedFile = null;
  if (forceReset) fileInput.value = "";
  setFeedback("");
  if (file && (!/\.(pdf|docx|jpe?g|png)$/i.test(file.name) || file.size <= 0 || file.size > fileLimit)) {
    fileInput.value = "";
    setFeedback("Выберите непустой файл PDF, DOCX, JPG или PNG до 15 МБ.", true);
  } else {
    selectedFile = file || null;
  }
  byId("file-title").textContent = selectedFile ? selectedFile.name : "Выбрать файл";
  byId("file-hint").textContent = selectedFile ? "Нажмите, чтобы заменить выбранный файл" : "или перетащить сюда";
  updateSubmit();
}

function updateSubmit() {
  submit.disabled = !loaded || !productChoice.value || !selectedFile || submitting;
  productChoice.disabled = !loaded || submitting;
  fileInput.disabled = submitting;
  submit.textContent = submitting ? "Загрузка…" : "Загрузить документ";
}

function linkTo(doc) {
  const suffix = doc.name.split(".").pop().toUpperCase();
  const link = element("a", "doc-link", doc.demo ? "Скачать образец " + suffix : doc.name);
  link.href = "/api/documents/" + doc.id;
  link.download = doc.name;
  link.title = doc.name;
  return link;
}


const marketStatus = {
  file: "Файл прикреплён", marked: "Отметка без файла", missing: "Файла нет",
  unavailable: "Файл недоступен", inactive: "Карточки больше нет",
};
const validityText = {
  expired: "Срок истёк", soon: "Истекает в течение 60 дней", current: "Действует по указанной дате",
};

function hasDocuments(product) {
  return product.documents.length > 0 || product.market.some((card) => card.status === "file");
}

function displaySku(product) {
  if (!product.sku.startsWith("PLK-")) return product.sku;
  return product.market.find((card) => card.marketSku)?.marketSku || "";
}

function marketplaceCell(product) {
  const cell = element("td", "marketplace-cell");
  if (!product.market.length) {
    cell.append(element("span", "market-meta", "Только в реестре"));
    return cell;
  }
  for (const card of product.market) {
    const block = element("div", "market-entry");
    const tone = card.status === "file" ? "yes" : card.status === "inactive" ? "neutral" : "no";
    block.append(element("span", "doc-status " + tone, marketStatus[card.status]));
    if (card.url) {
      const link = element("a", "doc-link", card.filename);
      link.href = card.url;
      link.target = "_blank";
      link.rel = "noopener";
      block.append(link);
    }
    const findings = [];
    if (card.relation === "same") findings.push("Совпадает с файлом в реестре");
    if (card.relation === "different") findings.push("Отличается от файлов в реестре");
    if (card.identity === "different") findings.push("Модель или артикул расходятся");
    if (card.identity === "match") findings.push("Модель или артикул совпадают");
    if (card.validity) {
      const date = card.expires.split("-").reverse().join(".");
      findings.push(validityText[card.validity] + " · " + date);
    } else if (card.status === "file") {
      findings.push("Срок не определён");
    }
    for (const finding of findings) block.append(element("div", "market-meta", finding));
    if (product.market.length > 1) block.title = card.name;
    cell.append(block);
  }
  return cell;
}

function productRow(product) {
  const present = hasDocuments(product);
  const tr = element("tr", productChoice.value === product.sku ? "selected" : "");
  const item = element("td");
  item.append(element("div", "product-name", product.name));
  if (product.model) item.append(element("div", "product-meta", product.model));
  const skuCell = element("td", "product-sku", displaySku(product) || "—");
  const documentCell = element("td");
  const status = element("span", "doc-status " + (present ? "yes" : "no"));
  const dot = element("span", "dot");
  dot.setAttribute("aria-hidden", "true");
  status.append(dot, present ? "Есть документ" : "Нет документа");
  documentCell.append(status);
  if (product.documents.length) documentCell.append(linkTo(product.documents[0]));
  else if (present) documentCell.append(element("div", "market-meta", "На площадке"));
  if (product.documents.length > 1) {
    const details = element("details", "doc-more");
    details.append(element("summary", "", "Ещё " + (product.documents.length - 1)));
    details.append(...product.documents.slice(1).map(linkTo));
    documentCell.append(details);
  }
  const action = element("td");
  const button = element("button", "attach", "Прикрепить");
  button.type = "button";
  button.setAttribute("aria-label", "Прикрепить документ к " + (product.model || product.name));
  button.addEventListener("click", () => {
    if (submitting) return;
    productChoice.value = product.sku;
    setFeedback("");
    updateSubmit();
    renderProducts();
    productChoice.focus();
  });
  action.append(button);
  tr.append(item, skuCell, documentCell, marketplaceCell(product), action);
  return tr;
}

function renderProducts() {
  if (!loaded) return;
  const available = products.filter(hasDocuments).length;
  byId("total").textContent = products.length;
  byId("covered").textContent = available;
  byId("uncovered").textContent = products.length - available;

  const tokens = search.value.toLocaleLowerCase("ru").trim().split(/\s+/).filter(Boolean);
  const filter = statusFilter.value;
  const visible = products.filter((product) => {
    if (filter === "present" && !hasDocuments(product)) return false;
    if (filter === "missing" && hasDocuments(product)) return false;
    const lookup = [product.sku, displaySku(product), product.model, product.name, ...product.market.map(card => card.name)].join(" ").toLocaleLowerCase("ru");
    return tokens.every((token) => lookup.includes(token));
  });
  tbody.replaceChildren(...visible.map(productRow));
  byId("result").textContent = visible.length ? "Показано " + visible.length + " из " + products.length : "Товары по этим условиям не найдены.";
}

function applyFilter(value) {
  statusFilter.value = value;
  for (const button of navButtons) {
    const current = button.dataset.nav === (value === "missing" ? "missing" : "all");
    button.classList.toggle("current", current);
    if (current) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  renderProducts();
}

statusFilter.addEventListener("change", () => applyFilter(statusFilter.value));
search.addEventListener("input", renderProducts);
for (const button of navButtons) {
  button.addEventListener("click", () => {
    search.value = "";
    applyFilter(button.dataset.nav);
  });
}
productChoice.addEventListener("change", () => {
  setFeedback("");
  updateSubmit();
  renderProducts();
});
fileInput.addEventListener("change", () => chooseFile(fileInput.files[0]));
for (const name of ["dragenter", "dragover"]) {
  drop.addEventListener(name, (event) => {
    event.preventDefault();
    if (!submitting) drop.classList.add("over");
  });
}
drop.addEventListener("dragleave", (event) => {
  if (!drop.contains(event.relatedTarget)) drop.classList.remove("over");
});
drop.addEventListener("drop", (event) => {
  event.preventDefault();
  drop.classList.remove("over");
  if (submitting) return;
  if (event.dataTransfer.files.length !== 1) {
    chooseFile(null, true);
    setFeedback("За один раз можно загрузить один файл.", true);
    return;
  }
  chooseFile(event.dataTransfer.files[0], true);
});

byId("upload-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (submit.disabled) return;
  const sku = productChoice.value;
  const target = products.find((product) => product.sku === sku);
  const data = new FormData();
  data.append("sku", sku);
  data.append("file", selectedFile);
  submitting = true;
  setFeedback("");
  updateSubmit();
  try {
    await request("/api/documents", { method: "POST", body: data });
    chooseFile(null, true);
    await loadRegistry();
    if (target.market.length) syncMarketplace();
    setFeedback("Документ загружен для товара «" + (target.model || target.name) + "».");
  } catch (error) {
    setFeedback(error.message, true);
  } finally {
    submitting = false;
    updateSubmit();
  }
});

async function loadRegistry() {
  try {
    products = await request("/api/products");
    const selected = productChoice.value;
    productChoice.replaceChildren(new Option("Выберите товар", ""));
    for (const product of products) {
      const label = product.sku.startsWith("PLK-") ? product.name : product.model + " · " + product.sku;
      productChoice.add(new Option(label, product.sku));
    }
    productChoice.value = products.some(product => product.sku === selected) ? selected : "";
    loaded = true;
    updateSubmit();
    renderProducts();
  } catch (error) {
    byId("result").textContent = error.message + " Обновите страницу.";
  }
}

let marketplaceSyncPending = false;

async function syncMarketplace() {
  if (marketplaceSyncPending) return;
  const button = byId("sync-market");
  const message = byId("sync-message");
  marketplaceSyncPending = true;
  button.disabled = true;
  message.textContent = "Сверяем карточки и файлы…";
  try {
    const result = await request("/api/market/sync", { method: "POST" });
    await loadRegistry();
    const time = new Date(result.at).toLocaleTimeString("ru-RU", {
      timeZone: "Europe/Moscow", hour: "2-digit", minute: "2-digit",
    });
    message.textContent = "Проверено карточек: " + result.checked
      + (result.added ? " · Добавлено товаров: " + result.added : "")
      + (result.ambiguous ? " · Неоднозначных совпадений: " + result.ambiguous : "")
      + " · " + time;
  } catch (error) {
    message.textContent = error.message;
  } finally {
    marketplaceSyncPending = false;
    button.disabled = false;
  }
}

byId("sync-market").addEventListener("click", syncMarketplace);
loadRegistry().then(syncMarketplace);
setInterval(() => {
  if (!document.hidden) syncMarketplace();
}, 60000);
