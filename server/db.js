import pg from 'pg';
import dotenv from 'dotenv';
dotenv.config();

const { Pool } = pg;

const connectionString = process.env.DATABASE_URL;
const disableSsl = process.env.DATABASE_SSL === 'false' || (connectionString || '').includes('.railway.internal');

export const pool = new Pool({
  connectionString,
  ssl: disableSsl ? false : { rejectUnauthorized: false },
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 15000
});

export const query = (text, params) => pool.query(text, params);
