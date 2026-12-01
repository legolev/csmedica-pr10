"use strict";

const settingsModel = byId("agent-info");
const generatorNavigation = byId("nav-generate");
const sourceDescription = byId("source-description");
const sourceName = byId("source-name");
const sourceFacts = byId("source-facts");
const marketPicker = byId("market-product");
const draftForm = byId("draft-form");
const generationButton = byId("generate-doc");
let marketCards = new Map();
let agentReady = false;
let visitorKeys = false;
const registryKeySlot = "pr10.openrouter.key";
let draftCard = null;
let selectedMarketId = "";
const publishButton = byId("publish-draft");

function jsonPost(path, body) {
  const headers = { "Content-Type": "application/json" };
  if (visitorKeys && path === "/api/generation/extract") {
    headers["X-OpenRouter-Key"] = sessionStorage.getItem(registryKeySlot) || "";
  }
  return request(path, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function generationFeedback(id, text, error = false) {
  const area = byId(id);
  area.textContent = text;
  area.hidden = !text;
  area.classList.toggle("error", error);
}

function showGenerator(show, updateAddress = true) {
  byId("generator-view").hidden = !show;
  byId("registry-view").hidden = show;
  generatorNavigation.classList.toggle("current", show);
  if (show) {
    generatorNavigation.setAttribute("aria-current", "page");
    for (const button of navButtons) {
      button.classList.remove("current");
      button.removeAttribute("aria-current");
    }
  } else {
    generatorNavigation.removeAttribute("aria-current");
    applyFilter(statusFilter.value);
  }
  if (updateAddress) history.replaceState(null, "", location.pathname + location.search + (show ? "#generate" : ""));
}

generatorNavigation.addEventListener("click", () => showGenerator(true));
for (const button of navButtons) button.addEventListener("click", () => showGenerator(false));
window.addEventListener("hashchange", () => showGenerator(location.hash === "#generate", false));
showGenerator(location.hash === "#generate", false);

function setAgentStatus(settings) {
  visitorKeys = settings.visitorKey === true;
  agentReady = visitorKeys ? Boolean(sessionStorage.getItem(registryKeySlot)) : settings.ready;
  if (visitorKeys) byId("registry-key-help").textContent = "Ключ сохраняется в этой вкладке. Описание товара отправляется в OpenRouter при генерации.";
  const source = byId("market-url");
  if (settings.marketUrl && source.value === source.defaultValue) { source.value = settings.marketUrl; }
  settingsModel.textContent = "OpenRouter · " + settings.model + (agentReady ? " · ключ подключён" : " · нужен ключ");
}
request("/api/generation/settings").then(setAgentStatus).catch((error) => {
  generationFeedback("key-feedback", error.message, true);
});

byId("key-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = byId("save-key");
  const input = byId("agent-key");
  button.disabled = true;
  generationFeedback("key-feedback", "");
  try {
    const key = input.value.trim().replace(/\\$/, "");
    const settings = await jsonPost("/api/generation/settings", { key });
    if (settings.visitorKey) sessionStorage.setItem(registryKeySlot, key);
    input.value = "";
    setAgentStatus(settings);
    generationFeedback("key-feedback", visitorKeys ? "Ключ сохранён для этой вкладки." : "Ключ принят для текущего сеанса.");
  } catch (error) {
    generationFeedback("key-feedback", error.message, true);
  } finally {
    button.disabled = false;
  }
});

function putCardIntoForm() {
  const card = marketCards.get(marketPicker.value);
  if (marketPicker.value !== selectedMarketId) {
    byId("auto-publish").checked = false;
    selectedMarketId = marketPicker.value;
  }
  byId("auto-publish-row").hidden = !card;
  if (!card) return;
  byId("auto-publish-label").textContent = "После генерации загрузить DOCX в «" + card.name + "»";
  sourceName.value = card.name;
  sourceDescription.value = card.description;
  sourceFacts.value = card.facts;
  generationFeedback("generation-feedback", "");
}

marketPicker.addEventListener("change", putCardIntoForm);
byId("load-market").addEventListener("click", async () => {
  const button = byId("load-market");
  button.disabled = true;
  button.textContent = "Загрузка…";
  generationFeedback("market-feedback", "");
  try {
    const cards = await jsonPost("/api/generation/market", { url: byId("market-url").value });
    marketCards = new Map(cards.map((card) => [card.id, card]));
    marketPicker.replaceChildren(new Option("Выберите товар", ""));
    for (const card of cards) marketPicker.add(new Option(card.name, card.id));
    byId("market-picker").hidden = !cards.length;
    if (cards.length === 1) {
      marketPicker.value = cards[0].id;
    }
    putCardIntoForm();
    generationFeedback("market-feedback", cards.length ? "Карточек в каталоге: " + cards.length : "В каталоге пока нет карточек.");
  } catch (error) {
    generationFeedback("market-feedback", error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = "Загрузить каталог";
  }
});

byId("description-file").addEventListener("change", async (event) => {
  const input = event.currentTarget;
  const file = input.files[0];
  if (!file) return;
  try {
    if (!file.name.toLowerCase().endsWith(".txt") || file.size > 40000) throw new Error("Выберите текстовый файл TXT до 40 КБ.");
    const contents = (await file.text()).trim();
    if (!contents || contents.length > 10000) throw new Error("Описание должно содержать от 1 до 10 000 символов.");
    sourceDescription.value = contents;
    generationFeedback("generation-feedback", "Описание загружено из TXT.");
  } catch (error) {
    generationFeedback("generation-feedback", error.message, true);
  } finally {
    input.value = "";
  }
});

byId("source-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (generationButton.disabled) return;
  if (!agentReady) {
    byId("agent-settings").open = true;
    byId("agent-key").focus();
    generationFeedback("generation-feedback", "Подключите ключ OpenRouter в настройках агента.", true);
    return;
  }
  const selectedCard = marketCards.get(marketPicker.value);
  const autoPublish = Boolean(selectedCard && byId("auto-publish").checked);
  generationButton.disabled = true;
  generationButton.textContent = "Агент заполняет шаблон…";
  generationFeedback("generation-feedback", "");
  try {
    const result = await jsonPost("/api/generation/extract", {
      name: sourceName.value, description: sourceDescription.value, facts: sourceFacts.value,
    });
    for (const [field, value] of Object.entries(result.fields)) {
      const control = draftForm.elements.namedItem(field);
      if (control) control.value = value;
    }
    draftCard = selectedCard || null;
    byId("draft-market").hidden = !draftCard;
    byId("published-link").hidden = true;
    byId("draft-target").textContent = draftCard ? "Карточка «Полки» · " + draftCard.name : "";
    byId("preview-empty").hidden = true;
    draftForm.hidden = false;
    generationFeedback("draft-feedback", "");
    generationFeedback("generation-feedback", "Поля заполнены. Проверьте черновик перед скачиванием.");
    if (autoPublish) await publishDraft();
  } catch (error) {
    generationFeedback("generation-feedback", error.message, true);
    if (error.message.includes("отклонил ключ")) byId("agent-settings").open = true;
  } finally {
    generationButton.disabled = false;
    generationButton.textContent = "Заполнить шаблон";
  }
});


function draftPayload() {
  return Object.fromEntries(new FormData(draftForm));
}

async function publishDraft() {
  if (!draftCard || publishButton.disabled) return;
  publishButton.disabled = true;
  publishButton.textContent = "Загрузка в «Полку»…";
  generationFeedback("draft-feedback", "");
  try {
    const result = await jsonPost("/api/generation/publish", { ...draftPayload(), marketId: draftCard.id });
    await loadRegistry();
    generationFeedback("draft-feedback", result.synced
      ? "Документ прикреплён к карточке «" + result.name + "»."
      : "Документ прикреплён в «Полке». Обновите сверку в реестре.");
    const link = byId("published-link");
    link.href = result.url;
    link.hidden = false;
    byId("auto-publish").checked = false;
  } catch (error) {
    generationFeedback("draft-feedback", error.message, true);
  } finally {
    publishButton.disabled = false;
    publishButton.textContent = "Загрузить в карточку";
  }
}

publishButton.addEventListener("click", () => {
  if (draftForm.reportValidity()) publishDraft();
});

draftForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = byId("download-draft");
  button.disabled = true;
  generationFeedback("draft-feedback", "");
  try {
    const response = await fetch("/api/generation/docx", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(draftPayload()),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || "Не удалось скачать документ.");
    }
    const attachment = response.headers.get("Content-Disposition");
    const filename = attachment?.split("''")[1];
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = filename ? decodeURIComponent(filename) : "Черновик РУ.docx";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    generationFeedback("draft-feedback", "Черновик Word подготовлен.");
  } catch (error) {
    generationFeedback("draft-feedback", error.message, true);
  } finally {
    button.disabled = false;
  }
});
