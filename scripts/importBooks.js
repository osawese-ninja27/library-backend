// scripts/importBooks.js
// Run once from the library-backend folder to add books from your Excel (or CSV) file:
//
//   node scripts/importBooks.js scripts/books.xlsx --dry          (check only, saves nothing)
//   node scripts/importBooks.js scripts/books.xlsx --limit=3      (try the first 3 rows)
//   node scripts/importBooks.js scripts/books.xlsx                (add everything)
//
// Options:  --no-covers   skip the cover lookup      --accept-low   also use covers that are a close
//           (not exact) title match.                 Safe to re-run: books already in the library are skipped.
// It writes scripts/import-report.json listing what was added, skipped, or needs attention.

require('dotenv').config(); // must come first so the services below can read your .env
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { readBooksSheet } = require('../utils/readBooksSheet');
const { runImport } = require('../services/bookImporter');
const { findCover } = require('../services/openLibrary');
const { uploadCover } = require('../services/coverStorage');

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const limitArg = args.find((a) => a.startsWith('--limit='));
const fileArg = args.find((a) => !a.startsWith('--'));

async function main() {
  if (!fileArg || !fs.existsSync(fileArg)) {
    console.log('Please give the path to your sheet, for example:\n  node scripts/importBooks.js scripts/books.xlsx --dry');
    process.exit(1);
  }

  const { rows: allRows, problems } = await readBooksSheet(fileArg);
  const rows = limitArg ? allRows.slice(0, Number(limitArg.split('=')[1])) : allRows;
  console.log(`Read ${allRows.length} book(s) from the sheet.`);
  if (problems.length) {
    console.log(`${problems.length} row(s) have a problem and will be left out:`);
    problems.forEach((p) => console.log(`  row ${p.row}: ${p.title} - ${p.problem}`));
  }
  if (rows.length === 0) {
    console.log('Nothing to import.');
    return;
  }

  const pool = new Pool(
    process.env.DATABASE_URL
      ? { connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } }
      : {
          host: process.env.DB_HOST || 'localhost',
          port: process.env.DB_PORT || 5432,
          database: process.env.DB_NAME || 'library',
          user: process.env.DB_USER,
          password: process.env.DB_PASSWORD,
        }
  );
  pool.on('error', (e) => console.log('(database connection dropped, will retry)', e.message));

  try {
    const report = await runImport({
      pool,
      rows,
      options: { dry: flag('--dry'), covers: !flag('--no-covers'), acceptLow: flag('--accept-low') },
      deps: { findCover, uploadCover },
    });
    report.sheetProblems = problems;
    fs.writeFileSync(path.join(__dirname, 'import-report.json'), JSON.stringify(report, null, 2));

    console.log(
      `\nDone${flag('--dry') ? ' (dry run, nothing saved)' : ''}. ` +
        `${flag('--dry') ? 'Would add' : 'Added'}: ${report.added.length} | Skipped: ${report.skipped.length} | ` +
        `Failed: ${report.failed.length} | Without a cover: ${report.coverMissing.length} | Sheet problems: ${problems.length}`
    );
    console.log('Details saved in scripts/import-report.json');
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
