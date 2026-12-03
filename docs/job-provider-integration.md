# Hire-Placio: Job Provider Integration Plan

## Decision summary

- Existing stack remains React + Vite, Express, Supabase Auth and PostgreSQL.
- Existing `public.jobs` schema and application flow remain unchanged.
- Providers: JobsForce India, Jooble India, and explicitly configured Greenhouse employer boards.
- Scheduled sync cadence: every 3 hours.
- All provider credentials stay on the Express server. Never expose them in Vite/client variables.
- Provider listings enter `public.job_provider_imports` as pending review. Admin approval creates a normal `public.jobs` row using the existing job CRUD conventions. Nothing is auto-published.

## Repository findings

- `server/index.js` is the Express API entry point and already has `authenticateUser`, `requireAdmin`, and PostgreSQL `query` helpers.
- `server/db.js` exports a shared `pg.Pool` and `query`.
- `npm run migrate` executes `supabase_schema.sql`; it does not discover and run files under `database/migrations/`.
- The existing `public.jobs` table has no provider identity/source columns. The separate staging table avoids altering it or changing existing matching/application queries.

## Database setup

Run `database/migrations/20261203_job_provider_imports.sql` once in the Supabase SQL Editor (or through your deployment's migration runner). It creates only `public.job_provider_imports`; it does not modify `public.jobs`.

Suggested RLS posture: deny direct client access to this table. Read/write it only from the trusted Express server using the existing server-side PostgreSQL connection. Do not add a browser-side Supabase policy for imported provider payloads.

## Provider configuration

Add these values to the server deployment environment (not `client/.env`):

```env
JOB_SYNC_ENABLED=false
JOB_SYNC_INTERVAL_HOURS=3
JOB_SYNC_TIMEZONE=Asia/Kolkata
JOB_SYNC_BATCH_SIZE=20

JOBSFORCE_ENABLED=true
JOBSFORCE_BASE_URL=https://jobsforceindia.com/api/public/v1
JOBSFORCE_MAX_PAGES=1
JOBSFORCE_RETENTION_MINUTES=360

JOOBLE_ENABLED=true
JOOBLE_API_BASE_URL=https://in.jooble.org/api
JOOBLE_API_KEY=
JOOBLE_KEYWORDS=software developer,devops engineer,cloud engineer,python developer,react developer,internship
JOOBLE_LOCATION=India
JOOBLE_RESULTS_PER_PAGE=20

GREENHOUSE_ENABLED=true
GREENHOUSE_BOARD_TOKENS=
```

`GREENHOUSE_BOARD_TOKENS` is a comma-separated list of employer-approved public board tokens, for example `company_one,company_two`. Do not guess tokens or crawl the entire Greenhouse customer base.

Jooble's India key must be requested through https://in.jooble.org/api/about. Confirm the approved usage quota and display/attribution terms before enabling production sync. The documented free plan has a per-key daily limit; keep keyword queries bounded and avoid one API request per role.

## Provider adapters

Create one adapter per provider behind a shared interface:

- `fetchJobs()` returns normalized records.
- Each record includes `provider`, `externalId`, `title`, `companyName`, `location`, `jobUrl`, `applyUrl`, `description`, `jobType`, `workMode`, `salaryText`, `postedAt`, `providerUpdatedAt`, and a minimally necessary `payload`.
- Validate URLs as HTTPS and reject malformed/empty titles or links.
- Do not invent employer names, salaries, experience, or work modes. Preserve missing values as null/“Not stated”.
- Preserve original apply URLs. External listings must continue to use the existing external-application path; do not create an internal application flow for third-party listings unless the listing explicitly permits it.

### JobsForce India

- GET `/jobs` from `https://jobsforceindia.com/api/public/v1`.
- Start with a small number of broad, relevant searches and `per_page=20`; obey the 120 requests/minute limit and Retry-After on 429.
- Respect the provider's instruction that data is live and should not be stored for long. Use a short expiry and retain only what is needed for a review queue. The proposed 6-hour expiry is an implementation ceiling, not a substitute for checking the provider's terms.
- When `hiring.type=agency`, display the role as agency-recruited and never attribute it to an undisclosed client company.
- Always show the provider's job/apply link and its required attribution.

### Jooble India

- POST `https://in.jooble.org/api/{API_KEY}` with JSON body containing `keywords` and `location`.
- Use the India-specific key only. Never log the full endpoint (it contains the key), response secrets, or API key.
- Respect quota with a global request budget. With 6 keyword phrases and 8 syncs/day, the nominal budget is 48 requests/day before retries; monitor actual quota.
- Link to Jooble's original job URL and preserve the source attribution.

### Greenhouse

- GET `https://boards-api.greenhouse.io/v1/boards/{board_token}/jobs?content=true`.
- Each configured board is a separate employer feed. The endpoint is public and unauthenticated for listing jobs; application submission is a separate authenticated API and is out of scope.
- Keep the Greenhouse `absolute_url` as the external apply destination.
- Only connect employer boards where Hire-Placio has a legitimate basis/permission to display their listings.

## Sync orchestration

1. Start only when `JOB_SYNC_ENABLED=true`.
2. Run once on process start, then every 3 hours using a single scheduler.
3. Acquire a PostgreSQL advisory lock before a run so multiple Express instances do not run duplicate syncs.
4. Run providers independently with bounded timeouts, retry/backoff for 429/5xx, and per-provider error isolation.
5. Upsert on `(provider, external_id)`; update `last_seen_at`, expiry and changed fields. Never create duplicate staging rows.
6. Never change a pending/rejected record to approved automatically.
7. Expire stale staging records; do not delete or close manually created `public.jobs` rows.
8. Store sync outcomes (provider, started/finished, fetched/upserted/skipped/failed counts) in structured logs. Do not log raw payloads containing personal data.

## Admin API to add in Express

All endpoints must be mounted after the existing authentication middleware and protected by `requireAdmin`:

- `GET /api/admin/job-imports?status=pending&provider=jooble&page=1`
- `POST /api/admin/job-imports/:id/approve`
- `POST /api/admin/job-imports/:id/reject`
- `POST /api/admin/job-imports/sync` (manual sync trigger; same lock and throttling as scheduled sync)
- `GET /api/admin/job-imports/sync-status`

Approval should validate the provider URL, create a row in the existing `public.jobs` table with `status='draft'` by default, set `internal_application_enabled=false`, preserve the external application URL, and save the resulting job ID in `linked_job_id`. The admin can then use the existing job editor/publish action. Do not insert into `applications` during import.

## Required admin UI

Add a section to the existing admin portal, not a new portal:

- Provider filters and Pending / Approved / Rejected / Expired tabs.
- Listing cards show source badge, employer, title, location, posted date, source link and apply link.
- Preview description and salary exactly as provided.
- Approve to Draft, Reject, and Open Original actions.
- Sync status: last run, next expected run, provider health and imported counts.
- Never show API keys or raw provider configuration to browser clients.

## Verification checklist

- Existing auth, candidate dashboard, job listing, matching, job CRUD and application tests still pass.
- Migration is idempotent and does not alter `public.jobs`.
- Each provider can fail independently without stopping other providers.
- Jooble quota guard works; a 429 does not trigger a tight retry loop.
- Duplicate provider IDs update the same staging row.
- Same role across different providers is flagged for admin review rather than blindly merged.
- JobsForce records expire on the configured short retention window.
- Greenhouse jobs preserve `absolute_url` and board token.
- Imported jobs are drafts until reviewed; manual jobs are unaffected.
- Admin-only endpoints return 401/403 to non-admin users.
- No API keys appear in frontend bundles, responses, or logs.

## Activation gate

Do not set `JOB_SYNC_ENABLED=true` until the migration is applied, the Jooble India key is issued, approved Greenhouse board tokens are supplied, and provider terms have been reviewed for Hire-Placio's display/redistribution model.
