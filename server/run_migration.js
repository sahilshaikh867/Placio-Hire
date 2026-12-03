import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import path from 'path';
import { ensureDatabaseReady } from './bootstrapDb.js';
import { pool } from './db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, '../.env') });

async function run() {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    console.error('Error: No DATABASE_URL found in .env. Please configure your PostgreSQL connection string.');
    process.exit(1);
  }

  console.log('Connecting to PostgreSQL database and applying schema + compatibility bootstrap...');
  const ok = await ensureDatabaseReady();
  await pool.end();
  if (!ok) {
    console.error('Migration failed. Check DATABASE_URL connectivity.');
    process.exit(1);
  }
  console.log('Migration successfully applied and verified!');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  run().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

export { run };
