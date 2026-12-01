import { randomUUID } from 'node:crypto';
import { extname, resolve } from 'node:path';
import mammoth from 'mammoth';
import sanitizeHtml from 'sanitize-html';
import yauzl from 'yauzl';

export const documentSizeLimit = 20 * 1024 * 1024;
const zipSizeLimit = 60 * 1024 * 1024;
const formats = {
  '.pdf': { mime: 'application/pdf', signature: Buffer.from('%PDF-') },
  '.docx': {
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    signature: Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  },
  '.jpg': { mime: 'image/jpeg', signature: Buffer.from([0xff, 0xd8, 0xff]) },
  '.jpeg': { mime: 'image/jpeg', signature: Buffer.from([0xff, 0xd8, 0xff]) },
  '.png': { mime: 'image/png', signature: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
};

export class DocumentError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Validate the sizes against the actual decompressed data before passing the archive to Mammoth.
async function validateWordArchive(bytes) {
  const zip = await new Promise((resolveZip, reject) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true, validateEntrySizes: true }, (error, archive) => {
      if (error) reject(error);
      else resolveZip(archive);
    });
  });
  try {
    if (zip.entryCount > 2000) throw new Error('Too many ZIP entries');
    let totalSize = 0;
    let hasDocument = false;
    await new Promise((done, reject) => {
      zip.on('error', reject);
      zip.on('end', done);
      zip.on('entry', entry => {
        totalSize += entry.uncompressedSize;
        if (totalSize > zipSizeLimit) {
          reject(new Error('Expanded ZIP is too large'));
          return;
        }
        if (entry.fileName === 'word/document.xml') hasDocument = true;
        zip.openReadStream(entry, (error, stream) => {
          if (error) {
            reject(error);
            return;
          }
          stream.once('error', reject);
          stream.once('end', () => zip.readEntry());
          stream.resume();
        });
      });
      zip.readEntry();
    });
    if (!hasDocument) throw new Error('Word document part missing');
  } finally {
    zip.close();
  }
}

async function wordPreview(bytes) {
  await validateWordArchive(bytes);
  const { value } = await mammoth.convertToHtml({ buffer: bytes }, {
    includeEmbeddedStyleMap: false,
    externalFileAccess: false,
  });
  return sanitizeHtml(value, {
    allowedTags: [
      'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'b', 'strong', 'em', 'i', 'u', 's', 'del', 'sub', 'sup',
      'ol', 'ul', 'li', 'blockquote', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'br', 'img', 'hr',
    ],
    allowedAttributes: { img: ['src', 'alt'], th: ['colspan', 'rowspan'], td: ['colspan', 'rowspan'] },
    allowedSchemes: ['data'],
    exclusiveFilter: frame => frame.tag === 'img'
      && !/^data:image\/(jpeg|png|gif|webp);base64,/.test(frame.attribs.src || ''),
  });
}

export async function prepareDocument(file) {
  if (!file.size || file.size > documentSizeLimit) {
    throw new DocumentError(400, 'Выберите непустой документ размером до 20 МБ.');
  }
  const safeName = file.name.replace(/[<>:"/\\|?*\p{Cc}\p{Cf}]/gu, '_').trim();
  const extension = extname(safeName).toLowerCase();
  const format = formats[extension];
  if (!format) throw new DocumentError(400, 'Выберите документ в формате PDF, DOCX, JPG или PNG.');
  const name = safeName.slice(0, -extension.length).slice(0, 180).trim().toWellFormed() + extension;
  const bytes = Buffer.from(await file.arrayBuffer());
  if (!bytes.subarray(0, format.signature.length).equals(format.signature)) {
    throw new DocumentError(400, 'Содержимое документа не соответствует его формату.');
  }

  let preview = null;
  if (extension === '.docx') {
    try {
      preview = await wordPreview(bytes);
    } catch {
      throw new DocumentError(400, 'Не удалось прочитать DOCX. Попробуйте другой файл или PDF.');
    }
  }
  return {
    metadata: { id: randomUUID(), name, extension, size: bytes.length },
    bytes,
    preview,
  };
}

export function documentPaths(directory, document) {
  return {
    original: resolve(directory, `${document.id}.bin`),
    preview: resolve(directory, `${document.id}.html`),
  };
}

export function documentHeaders(document, download) {
  const encodedName = encodeURIComponent(document.name)
    .replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  const action = download ? 'attachment' : 'inline';
  return {
    'Content-Type': formats[document.extension].mime,
    'Content-Disposition': `${action}; filename="document${document.extension}"; filename*=UTF-8''${encodedName}`,
    'Content-Length': document.size,
    'Content-Security-Policy': "script-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  };
}

export function wordPreviewPage(document, downloadPath, contents, prefix = '') {
  const name = document.name.replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]);
  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${name} — Полка</title>
  <link rel="stylesheet" href="${prefix}/style.css">
</head>
<body>
  <main class="document-viewer">
    <header class="document-viewer-header">
      <div>
        <a class="text-button" href="${prefix}/#catalog">К каталогу</a>
        <h1>${name}</h1>
        <p class="help">Предпросмотр DOCX. Оригинал сохраняет оформление документа.</p>
      </div>
      <a class="primary-button document-original" href="${downloadPath}">Скачать оригинал</a>
    </header>
    <article class="document-viewer-content">${contents || '<p>В документе нет содержимого для просмотра.</p>'}</article>
  </main>
</body>
</html>`;
}
