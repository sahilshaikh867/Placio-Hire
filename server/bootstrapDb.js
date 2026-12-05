import fs from 'fs';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { pool } from './db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MIGRATIONS_DIR = path.resolve(__dirname, '../database/migrations');
const ORDERED_MIGRATIONS = [
  '01_initial_schema.sql',
  '02_auth_trigger.sql',
  '03_admin_recruiter_analytics.sql',
  '04_postgres_auth_storage_hardening.sql'
];

let bootstrapPromise = null;

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Ensures PostgreSQL is migrated, idempotently running ordered SQL files from
 * database/migrations/, tracking checksums in public.schema_migrations,
 * syncing configured admin emails, and seeding initial Nexo-Hire starter roles.
 */
export async function ensureDatabaseReady({ force = false, report = false } = {}) {
  if (bootstrapPromise && !force) return bootstrapPromise;

  const runner = (async () => {
    try {
      await pool.query('SELECT 1');

      // Ensure migration ledger exists before checking applied versions
      await pool.query(`
        CREATE TABLE IF NOT EXISTS public.schema_migrations (
          version TEXT PRIMARY KEY,
          checksum TEXT,
          applied_at TIMESTAMPTZ DEFAULT now()
        );
      `);

      const existingRows = await pool.query(`SELECT version, checksum FROM public.schema_migrations`);
      const appliedMap = new Map(existingRows.rows.map((r) => [r.version, r.checksum]));

      const appliedNow = [];
      for (const filename of ORDERED_MIGRATIONS) {
        const filePath = path.join(MIGRATIONS_DIR, filename);
        if (!fs.existsSync(filePath)) continue;

        const sql = fs.readFileSync(filePath, 'utf8');
        const checksum = sha256(sql);

        if (appliedMap.get(filename) === checksum) {
          continue;
        }

        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query(sql);
          await client.query(
            `INSERT INTO public.schema_migrations (version, checksum, applied_at)
             VALUES ($1, $2, now())
             ON CONFLICT (version) DO UPDATE SET checksum = EXCLUDED.checksum, applied_at = now()`,
            [filename, checksum]
          );
          await client.query('COMMIT');
          appliedNow.push(filename);
        } catch (migErr) {
          await client.query('ROLLBACK').catch(() => {});
          throw new Error(`Migration ${filename} failed: ${migErr.message}`);
        } finally {
          client.release();
        }
      }

      if (appliedNow.length > 0) {
        console.log('[DB BOOTSTRAP] Applied PostgreSQL migrations:', appliedNow.join(', '));
      }

      // Sync authorized admins from env cleanly if admin_users is empty
      const adminCountRes = await pool.query(`SELECT COUNT(*)::int AS cnt FROM public.admin_users WHERE is_active = TRUE`);
      if ((adminCountRes.rows[0]?.cnt || 0) === 0 && process.env.ADMIN_EMAILS) {
        const emails = process.env.ADMIN_EMAILS.split(',')
          .map((e) => e.trim().toLowerCase())
          .filter(Boolean)
          .slice(0, 3);
        for (const email of emails) {
          await pool.query(
            `INSERT INTO public.admin_users (email, name, is_active)
             VALUES ($1, $2, TRUE)
             ON CONFLICT (email) DO NOTHING`,
            [email, email.split('@')[0]]
          );
        }
      }

      // Seed initial curated verified jobs if table is empty
      const jobCountRes = await pool.query(`SELECT COUNT(*)::int AS cnt FROM public.jobs`);
      if ((jobCountRes.rows[0]?.cnt || 0) === 0) {
        await pool.query(`
          INSERT INTO public.jobs (
            title, company_name, description, responsibilities, requirements,
            job_type, work_mode, location, experience_required, industry, company_type,
            salary_min, salary_max, salary_period, openings,
            application_method, external_application_url, internal_application_enabled,
            qualification, eligible_branches, min_cgpa, status
          ) VALUES
          (
            'Junior Full-Stack Engineer (React & Node.js)',
            'PlacioBridge Technologies LLP',
            'Build high-concurrency student recruitment dashboards, candidate portals, and microservice APIs using React, TypeScript, Node.js, and PostgreSQL.',
            '• Design responsive React components and state flows\n• Develop secure REST APIs with Express and PostgreSQL\n• Participate in code reviews and production releases',
            '• Strong proficiency in JavaScript/TypeScript, React, Node.js, and SQL\n• Understanding of REST APIs and Git workflows',
            'Full-time', 'Hybrid', 'Pune, Maharashtra', '0–1 years (Fresher Friendly)', 'Information Technology', 'Product & Services',
            4.5, 7.5, 'Annual', 4,
            'both', 'https://placiobridge.com/careers', true,
            'BE / B.Tech / BCA / MCA', 'Computer Engineering, IT, AI & DS', 6.5, 'published'
          ),
          (
            'Cloud Architecture & DevOps Intern',
            'PlacioBridge Cloud Labs',
            'Automate containerized deployments, CI/CD pipelines, Docker builds, and monitoring dashboards across AWS and Railway cloud infrastructure.',
            '• Maintain Docker images and multi-stage build pipelines\n• Monitor API uptime, latency metrics, and database health\n• Automate staging deployments',
            '• Familiarity with Linux, Docker, GitHub Actions, and basic networking\n• Interest in cloud security and observability',
            'Internship', 'Remote', 'Remote (India)', 'Fresher', 'Cloud Infrastructure', 'Product',
            null, null, 'Monthly', 3,
            'both', 'https://placiobridge.com/careers', true,
            'BE / B.Tech / B.Sc IT / MCA', 'All Engineering Branches', 6.0, 'published'
          ),
          (
            'Applied AI & Python Automation Engineer',
            'PlacioBridge AI Solutions',
            'Develop LLM-powered talent matching pipelines, document extraction agents, and intelligent career workflows using Python and FastAPI.',
            '• Build retrieval-augmented generation (RAG) and scoring pipelines\n• Evaluate model accuracy and latency in production\n• Integrate FastAPI endpoints with web clients',
            '• Strong Python skills with FastAPI or Flask\n• Experience working with LLM APIs, JSON schemas, and SQL',
            'Full-time', 'On-site', 'Pune, Maharashtra', '0–2 years (Fresher Friendly)', 'Artificial Intelligence', 'Product',
            5.0, 9.0, 'Annual', 2,
            'both', 'https://placiobridge.com/careers', true,
            'BE / B.Tech / M.Tech / MCA', 'CS, IT, AI & ML, Data Science', 7.0, 'published'
          )
        `);
        console.log('[DB BOOTSTRAP] Seeded initial Nexo-Hire verified roles.');
      }

      if (report) {
        const tablesRes = await pool.query(`
          SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'public'
          ORDER BY table_name
        `);
        const migsRes = await pool.query(`SELECT version, applied_at FROM public.schema_migrations ORDER BY version`);
        return {
          ok: true,
          appliedNow,
          totalMigrations: migsRes.rows.length,
          tables: tablesRes.rows.map((r) => r.table_name)
        };
      }

      return true;
    } catch (err) {
      console.warn('[DB BOOTSTRAP WARNING]', err.message);
      bootstrapPromise = null;
      return report ? { ok: false, error: err.message, code: err.code } : false;
    }
  })();

  if (!force) bootstrapPromise = runner;
  return runner;
}
