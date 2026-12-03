import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { pool } from './db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let bootstrapPromise = null;

/**
 * Ensures PostgreSQL has all required tables, auth/storage compatibility stubs
 * (when running on standalone Postgres like Railway/local Postgres instead of hosted Supabase),
 * local credential tables, and initial Nexo-Hire starter roles.
 */
export async function ensureDatabaseReady() {
  if (bootstrapPromise) return bootstrapPromise;

  bootstrapPromise = (async () => {
    try {
      // Quick connectivity check
      await pool.query('SELECT 1');

      // 1. Provide auth & storage schema stubs if not running inside managed Supabase
      const authCheck = await pool.query(`SELECT to_regclass('auth.users') AS exists`);
      if (!authCheck.rows[0]?.exists) {
        await pool.query(`
          CREATE SCHEMA IF NOT EXISTS auth;
          CREATE TABLE IF NOT EXISTS auth.users (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            email TEXT UNIQUE,
            encrypted_password TEXT,
            raw_user_meta_data JSONB DEFAULT '{}'::jsonb,
            email_confirmed_at TIMESTAMPTZ DEFAULT now(),
            created_at TIMESTAMPTZ DEFAULT now(),
            updated_at TIMESTAMPTZ DEFAULT now()
          );
          CREATE OR REPLACE FUNCTION auth.uid()
          RETURNS UUID AS $$
            SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
          $$ LANGUAGE sql STABLE;

          CREATE SCHEMA IF NOT EXISTS storage;
          CREATE TABLE IF NOT EXISTS storage.buckets (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            public BOOLEAN DEFAULT false,
            file_size_limit BIGINT,
            allowed_mime_types TEXT[]
          );
          CREATE TABLE IF NOT EXISTS storage.objects (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            bucket_id TEXT,
            name TEXT,
            owner UUID,
            created_at TIMESTAMPTZ DEFAULT now()
          );
          CREATE OR REPLACE FUNCTION storage.foldername(name TEXT)
          RETURNS TEXT[] AS $$
            SELECT string_to_array(name, '/');
          $$ LANGUAGE sql IMMUTABLE;
        `);
      }

      // 2. Apply full schema if core tables are missing
      const jobsTableCheck = await pool.query(`SELECT to_regclass('public.jobs') AS exists`);
      if (!jobsTableCheck.rows[0]?.exists) {
        const schemaPath = path.resolve(__dirname, '../supabase_schema.sql');
        const schemaSql = fs.readFileSync(schemaPath, 'utf8');
        await pool.query(schemaSql);
        console.log('[DB BOOTSTRAP] Applied supabase_schema.sql successfully.');
      }

      // 3. Ensure local credential & OTP tables exist for standalone JWT/bcrypt authentication
      await pool.query(`
        CREATE TABLE IF NOT EXISTS public.user_credentials (
          user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
          email TEXT NOT NULL UNIQUE,
          password_hash TEXT NOT NULL,
          created_at TIMESTAMPTZ DEFAULT now(),
          updated_at TIMESTAMPTZ DEFAULT now()
        );

        CREATE TABLE IF NOT EXISTS public.otp_verifications (
          email TEXT PRIMARY KEY,
          otp_hash TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'candidate',
          expires_at TIMESTAMPTZ NOT NULL,
          created_at TIMESTAMPTZ DEFAULT now()
        );
      `);

      // 4. Seed initial curated verified jobs if table is empty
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

      return true;
    } catch (err) {
      console.warn('[DB BOOTSTRAP WARNING]', err.message);
      bootstrapPromise = null; // Allow retry on subsequent calls
      return false;
    }
  })();

  return bootstrapPromise;
}
