// Book lookup (Google Books / Open Library / 全國新書資訊網 / 博客來 / 誠品) + Google Apps Script integration (Stage 7–8, 13–14)

// Stage 13–14: fetch book metadata including cover, author, publisher
// 依序查詢多個來源，中文書在 Google Books 常查不到，因此加上：
//   1. Google Books
//   2. Open Library（部分中文書）
//   3. Apps Script 代查：全國新書資訊網 → Google Books（帶金鑰）→ 博客來
//   4. 誠品網路書店（前面都查不到時）
// 任一來源找到書名就回傳；全部失敗且都是網路錯誤時拋出錯誤，讓畫面顯示「無法連線」。
// 找到的書沒有封面時，再到誠品找封面（台灣出版的書 Google Books 大多沒有封面）。
async function fetchBookByIsbn(isbn) {
  const sources = [fetchFromGoogleBooks, fetchFromOpenLibrary, fetchFromTaiwanSources, fetchFromEslite];
  let errors = 0;
  for (const source of sources) {
    try {
      const book = await source(isbn);
      if (!book?.title) continue;
      if (!book.thumbnail && source !== fetchFromEslite) {
        try { book.thumbnail = (await fetchFromEslite(isbn))?.thumbnail ?? ''; }
        catch (err) { console.warn('[book lookup] eslite cover failed:', err); }
      }
      return book;
    } catch (err) {
      errors++;
      console.warn(`[book lookup] ${source.name} failed:`, err);
    }
  }
  if (errors === sources.length) throw new Error('All book sources failed');
  return null;
}

async function fetchJson(url, timeoutMs = 8000) {
  const ctrl  = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { signal: ctrl.signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return await resp.json();
  } finally {
    clearTimeout(timer);
  }
}

// 不帶金鑰：額度依使用者的網路位置計算，家用足夠；金鑰不放在公開的前端程式
async function fetchFromGoogleBooks(isbn) {
  const data = await fetchJson(
    `https://www.googleapis.com/books/v1/volumes?q=isbn:${encodeURIComponent(isbn)}`);
  const info = data.items?.[0]?.volumeInfo;
  if (!info) return null;

  return {
    title:     info.title?.trim() ?? '',
    authors:   (info.authors ?? []).join('、'),
    publisher: info.publisher ?? '',
    thumbnail: (info.imageLinks?.thumbnail ?? info.imageLinks?.smallThumbnail ?? '')
               .replace(/^http:/, 'https:'),
    language:  info.language ?? '',
    source:    'Google Books',
  };
}

async function fetchFromOpenLibrary(isbn) {
  const keyName = `ISBN:${isbn}`;
  const data = await fetchJson(
    `https://openlibrary.org/api/books?bibkeys=${encodeURIComponent(keyName)}&format=json&jscmd=data`);
  const info = data[keyName];
  if (!info) return null;

  return {
    title:     [info.title, info.subtitle].filter(Boolean).join('：').trim(),
    authors:   (info.authors ?? []).map(a => a.name).filter(Boolean).join('、'),
    publisher: (info.publishers ?? []).map(p => p.name).filter(Boolean).join('、'),
    thumbnail: (info.cover?.medium ?? info.cover?.small ?? '').replace(/^http:/, 'https:'),
    source:    'Open Library',
  };
}

// 全國新書資訊網 / Google Books（帶金鑰）/ 博客來：需在 Apps Script 部署含 lookupBook() 的新版本
async function fetchFromTaiwanSources(isbn) {
  if (!CONFIG.APPS_SCRIPT_URL) return null;
  const data = await fetchJson(
    `${CONFIG.APPS_SCRIPT_URL}?action=lookup&isbn=${encodeURIComponent(isbn)}`, 15000);
  const b = data.book;
  if (!b?.title) return null;

  return {
    title:     String(b.title).trim(),
    authors:   b.authors ?? '',
    publisher: b.publisher ?? '',
    thumbnail: (b.thumbnail ?? '').replace(/^http:/, 'https:'),
    source:    b.source ?? '台灣書目',
  };
}

// 誠品網路書店的公開搜尋 API（允許跨網域），只採用 ISBN 完全相符的書
const ESLITE_IMG = 'https://s.eslite.com';
async function fetchFromEslite(isbn) {
  const data = await fetchJson(
    `https://athena.eslite.com/api/v2/search?q=${encodeURIComponent(isbn)}&size=10&start=0`);
  const hits = (data.hits?.hit ?? []).map(h => h.fields ?? {})
    .filter(f => f.isbn === isbn || f.ean === isbn || f.isbn10 === isbn);
  const f = hits.find(x => !x.is_ebook) ?? hits[0];
  if (!f?.name) return null;

  const photo = String(f.product_photo_url ?? '');
  const title = String(f.name).trim();
  return {
    title,
    authors:   (f.author ?? []).join('、'),
    publisher: (f.manufacturer ?? []).join('、'),
    thumbnail: !photo ? '' : /^https:\/\//.test(photo) ? photo
               : ESLITE_IMG + _encodePath(photo.startsWith('/') ? photo : '/' + photo),
    // 書名沒有中日韓文字就當英文書（台灣出版的英文童書也要查 AR 字數）
    language:  /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(title) ? 'zh' : 'en',
    source:    '誠品網路書店',
  };
}

// 路徑裡可能有中文檔名；已經編碼過的就不再重複編碼
function _encodePath(path) {
  try { return encodeURI(decodeURI(path)); } catch { return encodeURI(path); }
}

// Open Library 封面圖庫：不需金鑰；default=false 讓沒有封面時回 404（畫面會改提供拍照）
function openLibraryCoverUrl(isbn) {
  return `https://covers.openlibrary.org/b/isbn/${encodeURIComponent(isbn)}-M.jpg?default=false`;
}

// 英文書 AR BookFind 資料（字數等），由 Apps Script 代查；查不到回傳 null
async function fetchArInfo(isbn) {
  if (!CONFIG.APPS_SCRIPT_URL) return null;
  const data = await fetchJson(
    `${CONFIG.APPS_SCRIPT_URL}?action=ar&isbn=${encodeURIComponent(isbn)}`, 45000);
  return data.ar ?? null;
}

// Stage 8: POST to Apps Script — no Content-Type header avoids CORS preflight
async function submitRecord(record) {
  if (!CONFIG.APPS_SCRIPT_URL) {
    throw new Error('尚未設定 APPS_SCRIPT_URL（請參閱 apps-script/Code.gs 說明）');
  }
  const resp = await fetch(CONFIG.APPS_SCRIPT_URL, {
    method: 'POST',
    body: JSON.stringify(record),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.json();
}

// Stage 11–12: GET all records from Apps Script
async function fetchRecords() {
  if (!CONFIG.APPS_SCRIPT_URL) return [];
  const resp = await fetch(`${CONFIG.APPS_SCRIPT_URL}?action=list`);
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data = await resp.json();
  return data.records ?? [];
}
