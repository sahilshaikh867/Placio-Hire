import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import path from 'path';
import { ensureDatabaseReady } from './bootstrapDb.js';
import { getDbTargetSummary, pool } from './db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, '../.env') });

async function run() {
  const dbUrl = process.env.DATABASE_URL;
  const target = getDbTargetSummary();

  if (!dbUrl) {
    console.error('Error: No DATABASE_URL found in .env. Please configure your PostgreSQL connection string.');
    process.exit(1);
  }

  console.log(`Connecting to PostgreSQL at ${target.host}:${target.port}/${target.database} (SSL: ${target.ssl ? 'on' : 'off'})...`);
  const result = await ensureDatabaseReady({ force: true, report: true });
  await pool.end();

  if (!result || !result.ok) {
    const errMsg = result?.error || 'Unknown error';
    console.error('PostgreSQL migration failed:', errMsg);
    if (/ENOTFOUND/i.test(errMsg)) {
      console.error('Hint: Hostname in DATABASE_URL does not resolve. Update .env DATABASE_URL to your PostgreSQL server (e.g. postgresql://postgres:<password>@localhost:5432/nexohire).');
    } else if (/password|28P01|fe_sendauth/i.test(errMsg)) {
      console.error('Hint: Verify PostgreSQL username/password in .env DATABASE_URL.');
    } else if (/does not exist|3D000/i.test(errMsg)) {
      console.error(`Hint: Create target database "${target.database}" first (e.g. CREATE DATABASE ${target.database};).`);
    }
    process.exit(1);
  }

  console.log(`Migration succeeded! Verified ${result.totalMigrations} versioned migration(s) across ${result.tables.length} public tables.`);
  if (result.appliedNow.length > 0) {
    console.log('Newly applied:', result.appliedNow.join(', '));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  run().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

export { run };
