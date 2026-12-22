// services/bookImporter.js
// The import logic: takes rows read from your sheet and creates the books in the database.
// For each row:  skip if the book already exists -> find or create its category ->
// insert the book -> look up the cover on Open Library -> upload it to Cloudinary -> attach it.
// A book is ALWAYS created even if its cover can't be found (it is listed in the report instead).
// The database and cover helpers are passed in, so this file has no hidden dependencies.

const { normalizeTitle } = require('../utils/normalizeTitle');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TRANSIENT = /ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|fetch failed|terminated|socket hang up/i;
const errText = (e) => `${e.message || ''} ${e.cause?.code || ''} ${e.code || ''}`;

async function withRetry(fn, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (!TRANSIENT.test(errText(e))) throw e;
      await sleep(1500 * (i + 1));
    }
  }
  throw lastErr;
}

async function runImport({ pool, rows, options = {}, deps = {}, log = console.log }) {
  const { dry = false, covers = true, acceptLow = false, delayMs = 500, defaultDescription = '' } = options;
  const { findCover, uploadCover } = deps;
  const query = (text, params) => withRetry(() => pool.query(text, params));

  const report = { added: [], skipped: [], failed: [], coverMissing: [], stoppedEarly: false };

  // Books already in the library, so re-running never creates duplicates.
  const existing = (await query('SELECT title, author FROM books')).rows;
  const isDuplicate = (title, author) => {
    const t = normalizeTitle(title);
    const a = normalizeTitle(author);
    return existing.some((b) => {
      if (normalizeTitle(b.title) !== t) return false;
      const other = normalizeTitle(b.author);
      return !a || !other || a === other;
    });
  };

  const categoryCache = new Map();
  async function getCategoryId(name) {
    const key = name.toLowerCase();
    if (categoryCache.has(key)) return categoryCache.get(key);
    const found = await query('SELECT id FROM categories WHERE lower(name) = lower($1)', [name]);
    let id;
    if (found.rows.length) id = found.rows[0].id;
    else {
      // A new category typed all in lowercase ("african literature") is saved as "African Literature".
      const tidy = name === name.toLowerCase() ? name.replace(/\b[a-z]/g, (c) => c.toUpperCase()) : name;
      id = (await query('INSERT INTO categories (name) VALUES ($1) RETURNING id', [tidy])).rows[0].id;
    }
    categoryCache.set(key, id);
    return id;
  }

  let netFails = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const label = `[${i + 1}/${rows.length}] ${row.title}`;
    try {
      if (isDuplicate(row.title, row.author)) {
        log(`${label} - already in the library, skipped`);
        report.skipped.push({ row: row.row, title: row.title });
        continue;
      }
      netFails = 0;

      if (dry) {
        log(`${label} - would be added (category: ${row.category || 'none'}, copies: ${row.copies ?? 'default'})`);
        report.added.push({ row: row.row, title: row.title, planned: true });
        existing.push({ title: row.title, author: row.author });
        continue;
      }

      const categoryId = row.category ? await getCategoryId(row.category) : null;
      const columns = ['title', 'author', 'description', 'genre', 'category_id'];
      const values = [
        row.title,
        row.author || null,
        row.description || defaultDescription || null,
        row.genre || null,
        categoryId,
      ];
      if (row.copies !== null) {
        columns.push('total_copies');
        values.push(row.copies);
      }
      const placeholders = values.map((_, n) => `$${n + 1}`).join(', ');
      const inserted = await query(`INSERT INTO books (${columns.join(', ')}) VALUES (${placeholders}) RETURNING id`, values);
      const bookId = inserted.rows[0].id;
      existing.push({ title: row.title, author: row.author });

      let coverNote = '';
      if (covers) {
        try {
          const found = await findCover({ title: row.title, author: row.author, isbn: row.isbn });
          if (!found) {
            coverNote = 'no cover found';
            report.coverMissing.push({ row: row.row, id: bookId, title: row.title, reason: 'no cover on Open Library' });
          } else if (found.confidence !== 'high' && !acceptLow) {
            coverNote = 'cover skipped (not an exact match)';
            report.coverMissing.push({ row: row.row, id: bookId, title: row.title, reason: 'not an exact title match' });
          } else {
            const url = await uploadCover({ coverId: found.coverId, bookId, title: row.title });
            await query('UPDATE books SET cover_image_url = $1 WHERE id = $2', [url, bookId]);
            coverNote = 'cover added';
          }
        } catch (e) {
          coverNote = 'cover failed';
          report.coverMissing.push({ row: row.row, id: bookId, title: row.title, reason: `cover error: ${e.message}` });
        }
        await sleep(delayMs);
      }

      log(`${label} - added${coverNote ? ` (${coverNote})` : ''}`);
      report.added.push({ row: row.row, id: bookId, title: row.title });
    } catch (e) {
      log(`${label} - FAILED: ${e.message}`);
      report.failed.push({ row: row.row, title: row.title, reason: e.message });
      if (TRANSIENT.test(errText(e))) netFails++;
      if (netFails >= 3) {
        log('\nStopping: 3 connection errors in a row. Check your internet, then run the same command again (books already added are skipped).');
        report.stoppedEarly = true;
        break;
      }
    }
  }
  return report;
}

module.exports = { runImport };
