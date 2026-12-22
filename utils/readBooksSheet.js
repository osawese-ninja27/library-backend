// utils/readBooksSheet.js
// Reads your Excel (.xlsx) or .csv file of books and turns each row into a book.
// Column headers are matched by name, in any order, so "Categories", "No of copies",
// "Book Name" and so on all work. The first row of the sheet must be the headers.
// Rows with a problem are NOT stopped on: they are collected in `problems` with the Excel row number.

const fs = require('fs');
const { normalizeTitle } = require('./normalizeTitle');

const HEADERS = {
  title: ['title', 'titles', 'name', 'names', 'book', 'book title', 'book name'],
  author: ['author', 'authors', 'writer', 'author name'],
  category: ['category', 'categories', 'category name'],
  genre: ['genre', 'genres'],
  copies: ['copies', 'no of copies', 'number of copies', 'total copies', 'no copies', 'quantity', 'qty'],
  description: ['description', 'descriptions', 'summary', 'about'],
  isbn: ['isbn', 'isbn13', 'isbn 13', 'isbn10', 'isbn 10'],
};

const MAX_COPIES = 10000;
const clean = (v) => (v === null || v === undefined ? '' : String(v)).replace(/\s+/g, ' ').trim();
const headerKey = (v) => clean(v).toLowerCase().replace(/[^a-z0-9 ]+/g, '').replace(/\s+/g, ' ');

async function readMatrix(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.xlsx')) {
    const readXlsxFile = require('read-excel-file/node');
    return readXlsxFile(filePath); // first sheet
  }
  if (lower.endsWith('.csv')) {
    const Papa = require('papaparse');
    return Papa.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''), { skipEmptyLines: true }).data;
  }
  throw new Error('Please use an .xlsx or .csv file. For an old .xls file, open it in Excel and Save As .xlsx.');
}

// matrix: array of rows (arrays of cell values). Exported separately so it can be tested.
function rowsFromMatrix(matrix) {
  const firstIndex = matrix.findIndex((r) => Array.isArray(r) && r.some((c) => clean(c) !== ''));
  if (firstIndex === -1) throw new Error('The file is empty.');

  const header = matrix[firstIndex].map(headerKey);
  const col = {};
  for (const [field, names] of Object.entries(HEADERS)) col[field] = header.findIndex((h) => names.includes(h));
  if (col.title === -1) {
    throw new Error(
      'Could not find a "title" column. The first row of your sheet must be headers like: title, author, category, genre, copies, description.'
    );
  }
  const get = (line, field) => (col[field] >= 0 ? line[col[field]] : '');

  const rows = [];
  const problems = [];
  const seen = new Map(); // title|author -> first Excel row

  for (let i = firstIndex + 1; i < matrix.length; i++) {
    const line = matrix[i];
    if (!Array.isArray(line) || line.every((c) => clean(c) === '')) continue; // blank row
    const rowNumber = i + 1; // the row number you see in Excel

    const title = clean(get(line, 'title'));
    const problem = (text) => problems.push({ row: rowNumber, title: title || '(no title)', problem: text });
    if (!title) {
      problem('title is empty');
      continue;
    }
    if (title.length > 255) {
      problem('title is longer than 255 characters');
      continue;
    }

    const author = clean(get(line, 'author'));
    const category = clean(get(line, 'category'));
    const genre = clean(get(line, 'genre'));
    const description = String(get(line, 'description') ?? '').replace(/\s+\n/g, '\n').trim();
    const isbn = clean(get(line, 'isbn')).replace(/\.0$/, '');

    if (category.length > 100) {
      problem('category is longer than 100 characters');
      continue;
    }
    if (genre.length > 100) {
      problem('genre is longer than 100 characters');
      continue;
    }
    if (description.length > 5000) {
      problem('description is longer than 5000 characters');
      continue;
    }

    let copies = null; // null = use the library default
    const rawCopies = clean(get(line, 'copies'));
    if (rawCopies !== '') {
      const n = Number(rawCopies);
      if (!Number.isInteger(n) || n < 1 || n > MAX_COPIES) {
        problem(`copies must be a whole number from 1 to ${MAX_COPIES} (found "${rawCopies}")`);
        continue;
      }
      copies = n;
    }

    const key = `${normalizeTitle(title)}|${normalizeTitle(author)}`;
    if (seen.has(key)) {
      problem(`same book as row ${seen.get(key)} (skipped)`);
      continue;
    }
    seen.set(key, rowNumber);

    rows.push({ row: rowNumber, title, author, category, genre, copies, description, isbn });
  }
  return { rows, problems };
}

async function readBooksSheet(filePath) {
  return rowsFromMatrix(await readMatrix(filePath));
}

module.exports = { readBooksSheet, rowsFromMatrix };
