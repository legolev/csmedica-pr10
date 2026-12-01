const $ = id => document.getElementById(id);
const productForm = $('product-form');
const nameInput = $('name');
const colorInput = $('color');
const skuInput = $('sku');
const factsInput = $('facts');
const descriptionInput = $('description');
const priceInput = $('price');
const photoInput = $('photo');
const medicalDocumentsInput = $('medical-documents');
const documentFileInput = $('document-file');
const removeDocumentButton = $('remove-document');
const generateButton = $('generate');
const saveButton = $('save-product');
const newButton = $('new-product');
const dialog = $('settings-dialog');
const settingsForm = $('settings-form');
const settingsButton = $('open-settings');
const apiKeyInput = $('api-key');
const modelInput = $('model');
const saveSettingsButton = $('save-settings');
const clearKeyButton = $('clear-key');
const rubles = new Intl.NumberFormat('ru-RU', {
  style: 'currency', currency: 'RUB', minimumFractionDigits: 0, maximumFractionDigits: 2,
});

let settings = { configured: false, model: 'openai/gpt-6-luna' };
const polkaKeySlot = 'polka.openrouter.key';
const polkaModelSlot = 'polka.openrouter.model';
let products = [];
let editingId = null;
let photo = '';
let savedDocument = null;
let pendingDocument = null;
let removeSavedDocument = false;
let manualDocumentConfirmation = false;
let busy = '';

const polkaBase = new URL('.', window.location.href);
const polkaUrl = path => new URL(path.replace(/^\//, ''), polkaBase);

async function request(path, method = 'GET', data) {
  let response;
  const multipart = data instanceof FormData;
  const headers = data && !multipart ? { 'Content-Type': 'application/json' } : {};
  if (settings.visitorKey && path === '/api/generate') headers['X-OpenRouter-Key'] = sessionStorage.getItem(polkaKeySlot) || '';
  try {
    response = await fetch(polkaUrl(path), {
      method,
      headers,
      body: multipart ? data : data ? JSON.stringify(data) : undefined,
    });
  } catch {
    throw new Error('Нет связи с локальным приложением. Проверьте, запущена ли Полка.');
  }
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Не удалось выполнить запрос.');
  return result;
}

function setStatus(id, message = '', isError = false) {
  const element = $(id);
  element.textContent = message;
  element.classList.toggle('error', isError);
}

function setBusy(action) {
  busy = action;
  for (const input of [nameInput, colorInput, skuInput, factsInput, descriptionInput, priceInput]) {
    input.readOnly = action === 'generate' || action === 'save';
  }
  for (const button of [newButton, generateButton, saveButton, photoInput, $('remove-photo'), documentFileInput, removeDocumentButton]) {
    button.disabled = Boolean(action);
  }
  medicalDocumentsInput.disabled = action === 'save' || Boolean(selectedDocument());
  for (const button of $('catalog-grid').querySelectorAll('button')) button.disabled = Boolean(action);
  generateButton.setAttribute('aria-busy', String(action === 'generate'));
  $('generate-text').textContent = action === 'generate' ? 'Генерируем описание…' : 'Сгенерировать описание';
  if (action === 'save') saveButton.textContent = 'Сохраняем…';
  else saveButton.textContent = editingId ? 'Сохранить изменения' : 'Добавить в каталог';
}

function updateSettingsDisplay() {
  if (settings.visitorKey) {
    settings.configured = Boolean(sessionStorage.getItem(polkaKeySlot));
    settings.model = sessionStorage.getItem(polkaModelSlot) || settings.model;
    $('polka-key-help').textContent = 'Ключ сохраняется в этой вкладке.';
  }
  settingsButton.classList.toggle('configured', settings.configured);
  const status = settings.configured ? 'ключ задан' : 'добавить ключ API';
  settingsButton.setAttribute('aria-label', `Настройки OpenRouter, ${status}`);
  settingsButton.title = `OpenRouter · ${status}`;
}

function openSettings() {
  modelInput.value = settings.model;
  apiKeyInput.value = '';
  apiKeyInput.placeholder = settings.configured ? 'Ключ задан · введите новый для замены' : 'sk-or-v1-…';
  clearKeyButton.hidden = !settings.configured;
  setStatus('settings-status');
  if (!dialog.open) dialog.showModal();
  (settings.configured ? modelInput : apiKeyInput).focus();
}

async function saveSettings(clearKey = false) {
  if (saveSettingsButton.disabled || !settingsForm.reportValidity()) return;
  saveSettingsButton.disabled = true;
  clearKeyButton.disabled = true;
  setStatus('settings-status');
  try {
    const key = clearKey ? '' : apiKeyInput.value.trim().replace(/\\$/, '');
    settings = await request('/api/settings', 'POST', { model: modelInput.value, key, clearKey });
    if (settings.visitorKey) {
      if (clearKey) sessionStorage.removeItem(polkaKeySlot);
      else if (key) sessionStorage.setItem(polkaKeySlot, key);
      sessionStorage.setItem(polkaModelSlot, settings.model);
    }
    apiKeyInput.value = '';
    updateSettingsDisplay();
    setStatus('form-status', settings.configured ? 'Настройки OpenRouter сохранены.' : '');
    dialog.close();
  } catch (error) {
    setStatus('settings-status', error.message, true);
  } finally {
    saveSettingsButton.disabled = false;
    clearKeyButton.disabled = false;
  }
}

function renderPreview() {
  const name = nameInput.value.trim();
  const description = descriptionInput.value.trim();
  const previewName = $('preview-name');
  const previewDescription = $('preview-description');
  previewName.textContent = name || 'Название товара';
  previewDescription.textContent = description || 'Здесь появится описание товара.';
  previewName.classList.toggle('is-placeholder', !name);
  previewDescription.classList.toggle('is-placeholder', !description);
  renderProductDetails($('preview-details'), { color: colorInput.value.trim(), sku: skuInput.value.trim() });
  const price = $('preview-price');
  const amount = priceInput.valueAsNumber;
  price.hidden = !Number.isFinite(amount) || amount < 0;
  price.textContent = price.hidden ? '' : rubles.format(amount);
  const image = $('preview-photo');
  image.hidden = !photo;
  if (photo) {
    if (image.getAttribute('src') !== photo) image.src = photo;
    image.alt = name || 'Фото товара';
  } else {
    image.removeAttribute('src');
  }
  $('preview-placeholder').hidden = Boolean(photo);
  $('remove-photo').hidden = !photo;
  $('upload-text').textContent = photo ? 'Заменить фото' : 'Загрузить фото';
}

function openProduct(product) {
  if (busy) return;
  editingId = product?.id || null;
  nameInput.value = product?.name || '';
  colorInput.value = product?.color ?? '';
  skuInput.value = product?.sku ?? '';
  descriptionInput.value = product?.description || '';
  factsInput.value = product?.facts || '';
  factsInput.closest('details').open = Boolean(factsInput.value);
  priceInput.value = product?.price ?? '';
  applySavedDocument(product);
  photo = product?.image || '';
  photoInput.value = '';
  $('page-title').textContent = editingId ? 'Редактирование товара' : 'Новый товар';
  newButton.hidden = !editingId;
  setBusy('');
  setStatus('form-status');
  renderPreview();
  renderDocuments();
  $('top').scrollIntoView();
  nameInput.focus({ preventScroll: true });
}

function element(tag, className, content) {
  const result = document.createElement(tag);
  if (className) result.className = className;
  if (content !== undefined) result.textContent = content;
  return result;
}

function renderProductDetails(details, { color, sku }) {
  const entries = [];
  if (color) entries.push(element('dt', '', 'Цвет'), element('dd', '', color));
  if (sku) entries.push(element('dt', '', 'Артикул'), element('dd', '', sku));
  details.replaceChildren(...entries);
  details.hidden = entries.length === 0;
}

function documentStatus(confirmed) {
  const status = element('span', confirmed ? 'documents-status confirmed' : 'documents-status');
  const icon = element('span', 'documents-status-icon', confirmed ? '✓' : '!');
  icon.setAttribute('aria-hidden', 'true');
  const label = confirmed ? 'Наличие документов подтверждено' : 'Наличие документов не подтверждено';
  status.append(icon, element('span', '', label));
  return status;
}

function renderDocumentPreview() {
  $('preview-documents').replaceChildren(documentStatus(medicalDocumentsInput.checked));
}

function selectedDocument() {
  return pendingDocument ?? (removeSavedDocument ? null : savedDocument);
}

function applySavedDocument(product) {
  savedDocument = product?.document ?? null;
  pendingDocument = null;
  removeSavedDocument = false;
  manualDocumentConfirmation = !savedDocument && product?.hasMedicalDocuments === true;
  documentFileInput.value = '';
  setStatus('document-status');
}

function documentLinks(document, productId) {
  const base = polkaUrl(`/api/products/${productId}/document/${document.id}`).href;
  const view = element('a', 'text-button', 'Просмотреть');
  view.href = `${base}/preview`;
  view.target = '_blank';
  view.rel = 'noopener';
  view.setAttribute('aria-label', `Просмотреть документ «${document.name}»`);
  const download = element('a', 'text-button', 'Скачать');
  download.href = `${base}/download`;
  download.download = '';
  download.setAttribute('aria-label', `Скачать документ «${document.name}»`);
  const actions = element('div', 'document-links');
  actions.append(view, download);
  const details = element('div', 'document-file-details');
  details.append(element('p', 'document-file-name', document.name), actions);
  return details;
}

function renderDocuments() {
  const attachment = selectedDocument();
  medicalDocumentsInput.checked = Boolean(attachment) || manualDocumentConfirmation;
  medicalDocumentsInput.disabled = Boolean(attachment) || busy === 'save';
  $('document-upload-text').textContent = attachment ? 'Заменить документ' : 'Загрузить документ';
  $('document-selection').hidden = !attachment && !removeSavedDocument;
  removeDocumentButton.textContent = pendingDocument ? 'Отменить выбор' : removeSavedDocument ? 'Вернуть файл' : 'Убрать файл';
  const details = $('document-file-details');
  if (pendingDocument) {
    details.replaceChildren(
      element('p', 'document-file-name', pendingDocument.name),
      element('p', 'help', 'Файл прикрепится после сохранения карточки.'),
    );
  } else if (attachment) {
    details.replaceChildren(documentLinks(attachment, editingId));
  } else if (removeSavedDocument) {
    details.replaceChildren(element('p', 'help', 'Файл будет снят с карточки после сохранения.'));
  } else {
    details.replaceChildren();
  }
  renderDocumentPreview();
}

function loadDocument() {
  const file = documentFileInput.files[0];
  documentFileInput.value = '';
  if (!file || busy) return;
  if (!/\.(pdf|docx|jpe?g|png)$/i.test(file.name) || !file.size || file.size > 20 * 1024 * 1024) {
    setStatus('document-status', 'Выберите непустой файл PDF, DOCX, JPG или PNG размером до 20 МБ.', true);
    return;
  }
  pendingDocument = file;
  removeSavedDocument = false;
  setStatus('document-status');
  renderDocuments();
}

function changeDocumentSelection() {
  if (busy) return;
  if (pendingDocument) {
    pendingDocument = null;
  } else {
    removeSavedDocument = !removeSavedDocument;
    if (removeSavedDocument) manualDocumentConfirmation = false;
  }
  setStatus('document-status');
  renderDocuments();
  if ($('document-selection').hidden) documentFileInput.focus();
}

function renderCatalog() {
  const grid = $('catalog-grid');
  const count = $('product-count');
  $('catalog-empty').hidden = products.length > 0;
  $('catalog-message').textContent = 'Здесь будут ваши сохранённые товары.';
  count.hidden = !products.length;
  count.textContent = String(products.length);
  const cards = products.map(product => {
    const card = element('article', 'catalog-card');
    if (product.image) {
      const image = element('img', 'catalog-image');
      image.src = product.image;
      image.alt = product.name;
      image.loading = 'lazy';
      card.append(image);
    }
    const content = element('div', 'catalog-card-content');
    if (product.price !== null) content.append(element('p', 'catalog-card-price', rubles.format(product.price)));
    const details = element('dl', 'product-details');
    renderProductDetails(details, product);
    content.append(element('h3', '', product.name), details, element('p', 'catalog-card-description', product.description));
    content.append(documentStatus(product.hasMedicalDocuments === true));
    if (product.document) content.append(documentLinks(product.document, product.id));
    const edit = element('button', 'text-button', 'Редактировать');
    edit.type = 'button';
    edit.disabled = Boolean(busy);
    edit.setAttribute('aria-label', `Редактировать товар «${product.name}»`);
    edit.addEventListener('click', () => openProduct(product));
    content.append(edit);
    card.append(content);
    return card;
  });
  grid.replaceChildren(...cards);
}

async function generateDescription() {
  if (busy) return;
  if (!nameInput.value.trim()) {
    nameInput.focus();
    setStatus('form-status', 'Введите название товара.', true);
    return;
  }
  if (!settings.configured) {
    openSettings();
    return;
  }
  setBusy('generate');
  setStatus('form-status');
  try {
    const result = await request('/api/generate', 'POST', { name: nameInput.value, facts: factsInput.value, model: settings.model });
    descriptionInput.value = result.description;
    renderPreview();
    setStatus('form-status', 'Описание готово. Его можно отредактировать.');
  } catch (error) {
    setStatus('form-status', error.message, true);
  } finally {
    setBusy('');
  }
}

async function saveProduct(event) {
  event.preventDefault();
  if (busy) return;
  const name = nameInput.value.trim();
  const description = descriptionInput.value.trim();
  if (!name || !description) {
    (name ? descriptionInput : nameInput).focus();
    setStatus('form-status', 'Заполните название и описание товара.', true);
    return;
  }
  const wasEditing = Boolean(editingId);
  setBusy('save');
  setStatus('form-status');
  try {
    const data = {
      name,
      color: colorInput.value,
      sku: skuInput.value,
      description,
      facts: factsInput.value,
      price: priceInput.value ? priceInput.valueAsNumber : null,
      image: photo,
      hasMedicalDocuments: medicalDocumentsInput.checked,
      removeDocument: removeSavedDocument,
    };
    let body = data;
    if (pendingDocument) {
      body = new FormData();
      body.set('product', JSON.stringify(data));
      body.set('document', pendingDocument);
    }
    const product = await request(wasEditing ? `/api/products/${editingId}` : '/api/products', wasEditing ? 'PUT' : 'POST', body);
    products = [product, ...products.filter(item => item.id !== product.id)];
    editingId = product.id;
    applySavedDocument(product);
    $('page-title').textContent = 'Редактирование товара';
    newButton.hidden = false;
    renderCatalog();
    renderDocuments();
    setStatus('form-status', wasEditing ? 'Изменения сохранены.' : 'Карточка добавлена в каталог.');
  } catch (error) {
    setStatus('form-status', error.message, true);
  } finally {
    setBusy('');
  }
}

async function loadPhoto() {
  const file = photoInput.files[0];
  photoInput.value = '';
  if (!file || busy) return;
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 15_000_000) {
    setStatus('form-status', 'Выберите файл JPG, PNG или WebP размером до 15 МБ.', true);
    return;
  }
  setBusy('photo');
  setStatus('form-status');
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 1000 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d', { alpha: false });
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    let encoded = canvas.toDataURL('image/jpeg', .82);
    if (encoded.length > 650_000) encoded = canvas.toDataURL('image/jpeg', .55);
    if (encoded.length > 650_000 || encoded === 'data:,') throw new Error();
    photo = encoded;
    renderPreview();
  } catch {
    setStatus('form-status', 'Не удалось загрузить фото. Попробуйте другой файл.', true);
  } finally {
    bitmap?.close();
    setBusy('');
  }
}

for (const input of [nameInput, colorInput, skuInput, descriptionInput, priceInput]) input.addEventListener('input', renderPreview);
medicalDocumentsInput.addEventListener('change', () => {
  manualDocumentConfirmation = medicalDocumentsInput.checked;
  renderDocumentPreview();
});
documentFileInput.addEventListener('change', loadDocument);
removeDocumentButton.addEventListener('click', changeDocumentSelection);
renderDocuments();
photoInput.addEventListener('change', loadPhoto);
$('remove-photo').addEventListener('click', () => {
  photo = '';
  renderPreview();
  photoInput.focus();
});
generateButton.addEventListener('click', generateDescription);
productForm.addEventListener('submit', saveProduct);
newButton.addEventListener('click', () => openProduct(null));
settingsButton.addEventListener('click', openSettings);
$('close-settings').addEventListener('click', () => dialog.close());
dialog.addEventListener('close', () => { apiKeyInput.value = ''; });
clearKeyButton.addEventListener('click', () => saveSettings(true));
settingsForm.addEventListener('submit', event => {
  event.preventDefault();
  saveSettings();
});

request('/api/settings').then(result => {
  settings = result;
  updateSettingsDisplay();
}).catch(error => setStatus('form-status', error.message, true));
request('/api/products').then(result => {
  products = result;
  renderCatalog();
}).catch(error => { $('catalog-message').textContent = error.message; });
