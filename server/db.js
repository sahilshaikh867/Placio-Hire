import pg from 'pg';
import dotenv from 'dotenv';
dotenv.config();

const { Pool } = pg;

const connectionString = process.env.DATABASE_URL || '';

function parseConnectionTarget(urlStr) {
  if (!urlStr) return { host: '', port: '', database: '', isLocal: false };
  try {
    const parsed = new URL(urlStr);
    const host = (parsed.hostname || '').toLowerCase();
    const isLocal =
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host.endsWith('.railway.internal');
    return {
      host: parsed.hostname || '',
      port: parsed.port || '5432',
      database: (parsed.pathname || '/postgres').replace(/^\//, ''),
      isLocal
    };
  } catch {
    return { host: '', port: '', database: '', isLocal: false };
  }
}

const target = parseConnectionTarget(connectionString);

const sslMode = (process.env.DATABASE_SSL || '').toLowerCase();
const useSsl =
  sslMode === 'true' ||
  (sslMode !== 'false' && Boolean(connectionString) && !target.isLocal);

const sslConfig = useSsl
  ? { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED === 'true' }
  : false;

export const pool = new Pool({
  connectionString: connectionString || undefined,
  ssl: sslConfig,
  max: parseInt(process.env.DATABASE_POOL_MAX || '15', 10),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 15000,
  statement_timeout: 15000,
  query_timeout: 15000
});

// Prevent unhandled 'error' events on idle clients from terminating the process
pool.on('error', (err) => {
  console.error('[POSTGRES POOL ERROR]', err.message);
});

export function getDbTargetSummary() {
  return {
    configured: Boolean(connectionString),
    host: target.host || 'unconfigured',
    port: target.port || '5432',
    database: target.database || 'postgres',
    ssl: Boolean(sslConfig)
  };
}

export const query = (text, params) => pool.query(text, params);
