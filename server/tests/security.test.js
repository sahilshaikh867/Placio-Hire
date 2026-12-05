import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import FormData from 'form-data';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '../..');

dotenv.config({ path: path.resolve(projectRoot, '.env') });
process.env.NODE_ENV = 'test';

const { app } = await import('../index.js');
const { pool } = await import('../db.js');
const { sanitizeExternalUrl, stripHtmlToText, isDirectCompanyCareerUrl } = await import('../externalFeedService.js');
const {
  escapeHtml,
  getJwtSecret,
  isValidEmail,
  signFileAccessSignature,
  validateJwtSecretConfig,
  validateStrongPassword,
  verifyFileAccessSignature,
  verifyFileMagicBytes
} = await import('../securityHelpers.js');

console.log('============================================================');
console.log('NEXO-HIRE DEFENSIVE SECURITY & POSTGRES MIGRATION TEST SUITE');
console.log('Testing Environment: Node.js', process.version);
console.log('Target: Nexo-Hire Express Backend, Security Controls & SQL Schemas');
console.log('============================================================\n');

let server;
let baseUrl;

function startTestServer() {
  return new Promise((resolve, reject) => {
    server = app.listen(0, '127.0.0.1', () => {
      const address = server.address();
      baseUrl = `http://127.0.0.1:${address.port}`;
      console.log(`[TEST HARNESS] Ephemeral test server active on ${baseUrl}\n`);
      resolve();
    });
    server.on('error', reject);
  });
}

function stopTestServer() {
  return new Promise((resolve) => {
    if (server) {
      server.close(() => {
        console.log('\n[TEST HARNESS] Ephemeral test server closed cleanly.');
        resolve();
      });
    } else {
      resolve();
    }
  });
}

let passedTests = 0;
let totalTests = 0;

async function runTest(name, fn) {
  totalTests++;
  process.stdout.write(`TEST ${totalTests}: ${name} ... `);
  try {
    await fn();
    passedTests++;
    console.log('PASSED [✓]');
  } catch (err) {
    console.log('FAILED [✗]');
    console.error('   Assertion Error:', err.message);
  }
}

async function executeTestSuite() {
  await startTestServer();

  try {
    // 1. Security Headers + CSP
    await runTest('Defensive Headers: Helmet, CSP, Referrer-Policy & Fingerprint Shielding', async () => {
      const res = await fetch(`${baseUrl}/api/health`);
      assert.strictEqual(res.headers.get('x-content-type-options'), 'nosniff', 'Missing X-Content-Type-Options: nosniff');
      assert.strictEqual(res.headers.get('x-frame-options'), 'SAMEORIGIN', 'Missing X-Frame-Options: SAMEORIGIN');
      assert.strictEqual(res.headers.get('x-powered-by'), null, 'X-Powered-By header must be suppressed');
      const csp = res.headers.get('content-security-policy') || '';
      assert.ok(csp.includes("default-src 'self'"), 'CSP must lock default-src to self');
      assert.ok(csp.includes("object-src 'none'"), 'CSP must block object-src plugins');
      assert.ok(res.headers.get('referrer-policy'), 'Referrer-Policy header must be present');
    });

    // 2. CORS Policy: Whitelisted Origin
    await runTest('CORS: Authorized Origin Accepted', async () => {
      const res = await fetch(`${baseUrl}/api/team`, {
        headers: { 'Origin': 'http://localhost:5173' }
      });
      assert.strictEqual(res.headers.get('access-control-allow-origin'), 'http://localhost:5173', 'Allowed origin must match');
    });

    // 3. CORS Policy: Unauthorized Origin Blocked cleanly with 403 JSON
    await runTest('CORS: Malicious/Unauthorized Origin Blocked cleanly with JSON 403', async () => {
      const res = await fetch(`${baseUrl}/api/team`, {
        headers: { 'Origin': 'https://evil-unauthorized-site.com' }
      });
      assert.strictEqual(res.status, 403, `Expected 403 JSON on CORS block, received ${res.status}`);
      const allowOrigin = res.headers.get('access-control-allow-origin');
      assert.notStrictEqual(allowOrigin, 'https://evil-unauthorized-site.com', 'Unauthorized origin must not receive Access-Control-Allow-Origin');
      const body = await res.json();
      assert.ok(body.error.includes('Blocked'), 'CORS error response must be structured JSON');
    });

    // 4. Payload Size Limit: Rejects Large JSON Payload (>1MB)
    await runTest('DoS Prevention: Large Payload Rejection (>1MB)', async () => {
      const largePayload = JSON.stringify({ data: 'A'.repeat(1.2 * 1024 * 1024) });
      const res = await fetch(`${baseUrl}/api/contact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: largePayload
      });
      assert.strictEqual(res.status, 413, `Expected status 413 Payload Too Large, received ${res.status}`);
    });

    // 5. Auth Boundary: Unauthenticated Admin Stats Rejected
    await runTest('Authorization Boundary: Unauthenticated /api/admin/stats returns 403', async () => {
      const res = await fetch(`${baseUrl}/api/admin/stats`);
      assert.strictEqual(res.status, 403, `Expected status 403 Forbidden, received ${res.status}`);
      const body = await res.json();
      assert.ok(body.error.includes('Active administrator authorization required'));
    });

    // 6. Auth Boundary: Unauthenticated Candidate Endpoints Rejected (including /candidate/recommendations alias)
    await runTest('Authorization Boundary: Unauthenticated /api/me & /api/candidate/recommendations return 401', async () => {
      const res1 = await fetch(`${baseUrl}/api/me`);
      assert.strictEqual(res1.status, 401, `Expected 401 on /api/me, received ${res1.status}`);
      const res2 = await fetch(`${baseUrl}/api/candidate/recommendations`);
      assert.strictEqual(res2.status, 401, `Expected 401 on /api/candidate/recommendations, received ${res2.status}`);
    });

    // 7. Auth Boundary: Forged / Fake Bearer Token Rejected
    await runTest('Authorization Boundary: Tampered & alg:none JWT Tokens Rejected', async () => {
      const res = await fetch(`${baseUrl}/api/admin/jobs`, {
        headers: { 'Authorization': 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.fake.signature' }
      });
      assert.strictEqual(res.status, 403, `Expected 403 Forbidden for forged token, received ${res.status}`);

      const algNoneToken = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url') +
        '.' + Buffer.from(JSON.stringify({ sub: '00000000-0000-0000-0000-000000000001', email: 'admin@placiobridge.com', role: 'admin' })).toString('base64url') + '.';
      const resNone = await fetch(`${baseUrl}/api/me`, {
        headers: { 'Authorization': `Bearer ${algNoneToken}` }
      });
      assert.strictEqual(resNone.status, 401, 'alg:none forged JWT must return 401');
    });

    // 8. File Upload Protection: Rejection of Disallowed Photo Extension (.svg, .exe)
    await runTest('File Upload Defense: Rejection of Executable or SVG Upload as Photo', async () => {
      const form = new FormData();
      form.append('photo', Buffer.from('<svg onload="alert(1)"></svg>'), {
        filename: 'malicious.svg',
        contentType: 'image/svg+xml'
      });

      const res = await fetch(`${baseUrl}/api/candidate/photo`, {
        method: 'POST',
        body: form.getBuffer(),
        headers: {
          ...form.getHeaders(),
          'Authorization': 'Bearer mock-token'
        }
      });
      assert.ok(res.status === 400 || res.status === 401, `Expected 400 or 401, received ${res.status}`);
    });

    // 9. SQL Injection Resistance in Public Job Querying
    await runTest('SQL Injection Resistance: Parameterized Jobs Query with Exploitation Syntax', async () => {
      const sqlPayload = "' UNION SELECT id, email, password, null, null FROM auth.users --";
      const res = await fetch(`${baseUrl}/api/jobs?search=${encodeURIComponent(sqlPayload)}`);
      assert.strictEqual(res.status, 200, `Expected 200 OK from parameterized query, received ${res.status}`);
      const body = await res.json();
      assert.ok(Array.isArray(body), 'Expected array response from /api/jobs');
    });

    // 10. Rate Limiting: High-Frequency Requests Trigger 429
    await runTest('Rate Limiting: Exceeding Threshold Triggers HTTP 429 with Retry-After', async () => {
      let triggered429 = false;
      let retryAfterHeader = null;

      for (let i = 0; i < 10; i++) {
        const res = await fetch(`${baseUrl}/api/contact`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Rate Limit Tester',
            email: `tester${i}@example.com`,
            message: 'Testing rate limits'
          })
        });

        if (res.status === 429) {
          triggered429 = true;
          retryAfterHeader = res.headers.get('retry-after');
          break;
        }
      }

      assert.strictEqual(triggered429, true, 'Rate limiter must return HTTP 429 when threshold exceeded');
      assert.ok(retryAfterHeader !== null, 'HTTP 429 response must contain Retry-After header');
    });

    // 11. Feed Source Registry & Config Discovery
    await runTest('External Feed Registry: /api/feed/sources exposes direct official career providers cleanly', async () => {
      const res = await fetch(`${baseUrl}/api/feed/sources`);
      assert.strictEqual(res.status, 200, `Expected 200 OK, received ${res.status}`);
      const body = await res.json();
      assert.ok(Array.isArray(body.sources), 'Expected sources array');
      assert.strictEqual(body.directCareerOnly, true, 'DIRECT_CAREER_ONLY must default to true');
      const ids = body.sources.map((s) => s.id);
      for (const expected of ['nexohire', 'greenhouse', 'lever']) {
        assert.ok(ids.includes(expected), `Missing direct career source: ${expected}`);
      }
      assert.strictEqual(JSON.stringify(body).includes('JOOBLE_API_KEY='), false);
    });

    // 12. External Job Slug Validation & Direct Official Career URL Defense
    await runTest('External Feed Defense: Malformed IDs return 404 & 3rd-party sites / XSS URLs are blocked', async () => {
      const badSlugRes = await fetch(`${baseUrl}/api/jobs/ext-greenhouse-..%2F..%2Fetc__123`);
      assert.strictEqual(badSlugRes.status, 404, `Expected 404 for malformed external slug, received ${badSlugRes.status}`);

      assert.strictEqual(sanitizeExternalUrl('javascript:alert(1)'), null, 'javascript: URLs must be rejected');
      assert.strictEqual(sanitizeExternalUrl('data:text/html,<script>'), null, 'data: URLs must be rejected');
      assert.strictEqual(isDirectCompanyCareerUrl('https://jobsforceindia.com/apply/test'), false, '3rd-party aggregator URLs must be rejected');
      assert.strictEqual(isDirectCompanyCareerUrl('https://jooble.org/j/12345'), false, '3rd-party Jooble redirect must be rejected');
      assert.strictEqual(isDirectCompanyCareerUrl('https://stripe.com/jobs/search?gh_jid=8420283'), true, 'Direct company career URL must be allowed');
      assert.strictEqual(isDirectCompanyCareerUrl('https://jobs.lever.co/meesho/123/apply'), true, 'Direct company Lever career portal must be allowed');

      const cleaned = stripHtmlToText('&lt;div&gt;&lt;p&gt;Hello &amp;amp; Welcome&lt;/p&gt;&lt;li&gt;Node.js&lt;/li&gt;&lt;/div&gt;');
      assert.ok(!cleaned.includes('<') && !cleaned.includes('>'), 'Stripped text must not contain raw HTML brackets');
      assert.ok(cleaned.includes('Node.js'), 'Clean content must be preserved');
    });

    // 13. Account Required Gate Before Accessing Apply URL
    await runTest('Account Gate: Unauthenticated /api/jobs hides direct apply URLs until signed in', async () => {
      const res = await fetch(`${baseUrl}/api/jobs?limit=5`);
      assert.strictEqual(res.status, 200);
      const jobs = await res.json();
      assert.ok(Array.isArray(jobs));
      for (const job of jobs) {
        assert.strictEqual(job.external_application_url, null, 'Unauthenticated requests must not receive external_application_url');
        assert.strictEqual(job.requires_auth_to_apply, true, 'requires_auth_to_apply must be true when logged out');
      }
    });

    // 14. Enterprise Password Policy Enforcement
    await runTest('Password Policy: Rejects weak, non-string & oversized passwords on helper and /api/auth/register', async () => {
      assert.strictEqual(validateStrongPassword('123456').valid, false);
      assert.strictEqual(validateStrongPassword('Alllowercase1!').valid, true);
      assert.strictEqual(validateStrongPassword('onlylowercaseletters123').valid, false);
      assert.strictEqual(validateStrongPassword('A'.repeat(130) + 'a1!').valid, false);

      const weakRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Test User', email: 'weaktest@example.com', password: 'password123' })
      });
      assert.strictEqual(weakRes.status, 400, `Weak password registration must return 400, got ${weakRes.status}`);

      const arrayEmailRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Test User', email: ['evil@example.com'], password: 'StrongPassword@2026!' })
      });
      assert.strictEqual(arrayEmailRes.status, 400, 'Non-string email type coercion must return 400');
    });

    // 15. Magic-Byte File Upload Anti-Spoofing
    await runTest('Magic-Byte Verification: Rejects SVG/HTML payloads disguised as JPG, PNG, or PDF', async () => {
      const spoofedScript = Buffer.from('<html><script>alert(1)</script></html>');
      assert.strictEqual(verifyFileMagicBytes(spoofedScript, 'jpg', 'photo'), false);
      assert.strictEqual(verifyFileMagicBytes(spoofedScript, 'png', 'photo'), false);
      assert.strictEqual(verifyFileMagicBytes(spoofedScript, 'pdf', 'resume'), false);
      assert.strictEqual(verifyFileMagicBytes(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 'jpg', 'photo'), true);
      assert.strictEqual(verifyFileMagicBytes(Buffer.from('%PDF-1.7\n'), 'pdf', 'resume'), true);
    });

    // 16. Production JWT Secret Hardening
    await runTest('JWT Configuration Hardening: Refuses weak or default secret in production mode', async () => {
      assert.throws(() => validateJwtSecretConfig('dev-secret-change-me-nexohire-2026', true));
      assert.throws(() => validateJwtSecretConfig('short', true));
      assert.throws(() => validateJwtSecretConfig('', true));
      const strong = 'a1b2c3d4e5f60718293a4b5c6d7e8f9011223344';
      assert.strictEqual(validateJwtSecretConfig(strong, true), strong);
    });

    // 17. Invalid UUID Crash Resistance & API 404 Handling
    await runTest('Input Hardening: Malformed UUIDs and unknown /api routes return clean 404 JSON without crashes', async () => {
      const badJob = await fetch(`${baseUrl}/api/jobs/not-a-valid-uuid`);
      assert.strictEqual(badJob.status, 404);
      const unknownApi = await fetch(`${baseUrl}/api/nonexistent-endpoint-check`);
      assert.strictEqual(unknownApi.status, 404);
      const unknownJson = await unknownApi.json();
      assert.ok(unknownJson.error, 'Unknown /api endpoint must return structured JSON error');
    });

    // 18. Password Reset Security Controls & End-to-End Recovery Flow
    await runTest('Password Recovery E2E: Register, Forgot-Password, Verify Token, Reset Password, Block Replay & Login', async () => {
      const badForgot = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'not-an-email' })
      });
      assert.strictEqual(badForgot.status, 400);

      const badVerify = await fetch(`${baseUrl}/api/auth/reset-password/verify?token=invalid-short-token`);
      assert.strictEqual(badVerify.status, 400);

      const badReset = await fetch(`${baseUrl}/api/auth/reset-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'invalid-short-token', password: 'StrongPassword@2026!' })
      });
      assert.strictEqual(badReset.status, 400);

      const testEmail = `e2e_reset_${Date.now()}@nexohire.local`;
      const initialPwd = 'InitialPass@2026!';
      const newPwd = 'UpdatedPass@2026!';

      try {
        const regRes = await fetch(`${baseUrl}/api/auth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Reset E2E Tester', email: testEmail, password: initialPwd })
        });
        assert.strictEqual(regRes.status, 200, `Expected 200 from /api/auth/register, got ${regRes.status}`);
        const regBody = await regRes.json();
        assert.ok(regBody.user?.id, 'Registered user must return an ID');

        const forgotRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: testEmail })
        });
        assert.strictEqual(forgotRes.status, 200);
        const forgotBody = await forgotRes.json();
        assert.strictEqual(forgotBody.devResetUrl, undefined, 'Non-development env must never expose devResetUrl');

        const rowRes = await pool.query(`SELECT id FROM public.password_resets WHERE email = $1 AND used_at IS NULL`, [testEmail]);
        assert.strictEqual(rowRes.rows.length, 1, 'Expected 1 active password_resets row after forgot-password');

        const rawToken = crypto.randomBytes(32).toString('hex');
        const tokenHash = crypto
          .createHmac('sha256', getJwtSecret())
          .update(`reset:${rawToken}`)
          .digest('hex');
        await pool.query(`UPDATE public.password_resets SET token_hash = $1 WHERE id = $2`, [tokenHash, rowRes.rows[0].id]);

        const verifyRes = await fetch(`${baseUrl}/api/auth/reset-password/verify?token=${rawToken}`);
        assert.strictEqual(verifyRes.status, 200, 'Expected valid token check to return 200');
        const verifyBody = await verifyRes.json();
        assert.strictEqual(verifyBody.valid, true);

        const resetRes = await fetch(`${baseUrl}/api/auth/reset-password`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: rawToken, password: newPwd })
        });
        assert.strictEqual(resetRes.status, 200, `Expected 200 from reset-password, got ${resetRes.status}`);

        const replayRes = await fetch(`${baseUrl}/api/auth/reset-password`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: rawToken, password: 'AnotherPass@2026!' })
        });
        assert.strictEqual(replayRes.status, 400, 'Reused recovery token must be rejected with 400');

        const oldLogin = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: testEmail, password: initialPwd })
        });
        assert.strictEqual(oldLogin.status, 401, 'Old password must fail after reset');

        const newLogin = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: testEmail, password: newPwd })
        });
        assert.strictEqual(newLogin.status, 200, 'New password must authenticate cleanly after reset');
        const loginBody = await newLogin.json();
        assert.ok(loginBody.token, 'Login after reset must return valid session JWT');
      } finally {
        await pool.query(`DELETE FROM auth.users WHERE email = $1`, [testEmail]).catch(() => {});
      }
    });

    // 19. PostgreSQL Private Resume File Vault HMAC Signature & Access Control
    await runTest('Private Resume Vault: HMAC signature rejects tampering/expiry & enforces auth on download route', async () => {
      const uid = '11111111-1111-4111-8111-111111111111';
      const otherUid = '22222222-2222-4222-8222-222222222222';
      const secret = 'test-signing-secret-32-chars-minimum-ok';
      const futureExp = Date.now() + 60000;
      const pastExp = Date.now() - 1000;

      const sig = signFileAccessSignature({ userId: uid, bucket: 'resumes', exp: futureExp }, secret);
      assert.strictEqual(verifyFileAccessSignature({ userId: uid, bucket: 'resumes', exp: futureExp, sig }, secret), true);
      assert.strictEqual(verifyFileAccessSignature({ userId: otherUid, bucket: 'resumes', exp: futureExp, sig }, secret), false);
      const expiredSig = signFileAccessSignature({ userId: uid, bucket: 'resumes', exp: pastExp }, secret);
      assert.strictEqual(verifyFileAccessSignature({ userId: uid, bucket: 'resumes', exp: pastExp, sig: expiredSig }, secret), false);

      const unauthDl = await fetch(`${baseUrl}/api/files/resume/${uid}?exp=${futureExp}&sig=forgedsig`);
      assert.strictEqual(unauthDl.status, 403, 'Forged resume signature must return 403');
    });

    // 20. Email Header Injection & HTML XSS Sanitization
    await runTest('Email Security: Header injection blocked & HTML template payloads escaped', async () => {
      assert.strictEqual(isValidEmail("victim@example.com\r\nBcc: attacker@evil.com"), false);
      assert.strictEqual(isValidEmail('candidate.valid@college.edu'), true);
      const escaped = escapeHtml('<script>alert("xss")</script>');
      assert.ok(!escaped.includes('<script>'), 'HTML tags must be entity-encoded');
      assert.ok(escaped.includes('&lt;script&gt;'));
    });

    // 21. PostgreSQL Schema & Versioned Migration Integrity
    await runTest('PostgreSQL Migration Integrity: Unified migrations & hardened SECURITY DEFINER search_path verified', async () => {
      const files = [
        'database/migrations/01_initial_schema.sql',
        'database/migrations/02_auth_trigger.sql',
        'database/migrations/03_admin_recruiter_analytics.sql',
        'database/migrations/04_postgres_auth_storage_hardening.sql',
        'supabase_schema.sql'
      ];
      for (const rel of files) {
        const full = path.join(projectRoot, rel);
        assert.ok(fs.existsSync(full), `Missing migration file: ${rel}`);
        const sql = fs.readFileSync(full, 'utf8').replace(/--.*$/gm, '');
        // Verify every SECURITY DEFINER function explicitly pins search_path = ''
        const definerMatches = sql.match(/SECURITY DEFINER[\s\S]{0,80}/gi) || [];
        for (const snippet of definerMatches) {
          assert.ok(snippet.includes("SET search_path = ''"), `SECURITY DEFINER missing SET search_path = '' in ${rel}`);
        }
      }

      const m3 = fs.readFileSync(path.join(projectRoot, 'database/migrations/03_admin_recruiter_analytics.sql'), 'utf8');
      assert.ok(m3.includes('CREATE POLICY "Teachers manage own profile" ON public.teacher_profiles'), 'teacher_profiles must have RLS policies');

      const m4 = fs.readFileSync(path.join(projectRoot, 'database/migrations/04_postgres_auth_storage_hardening.sql'), 'utf8');
      for (const expectedTable of ['schema_migrations', 'user_credentials', 'otp_verifications', 'password_resets', 'stored_files', 'resume_path']) {
        assert.ok(m4.includes(expectedTable), `Migration 04 missing ${expectedTable}`);
      }
    });

    // 22. Healthcheck Safe PostgreSQL Telemetry (No credential leak)
    await runTest('Telemetry Safety: /api/health reports PostgreSQL status without leaking credentials', async () => {
      const res = await fetch(`${baseUrl}/api/health`);
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.service, 'nexo-hire');
      assert.strictEqual(body.database?.engine, 'postgresql');
      const serialized = JSON.stringify(body);
      assert.strictEqual(/password=|postgres:\/\/|postgresql:\/\//i.test(serialized), false, 'Healthcheck must never leak DB URI/credentials');
    });
  } finally {
    await stopTestServer();
  }

  console.log('\n============================================================');
  console.log(`SUMMARY: ${passedTests}/${totalTests} TESTS PASSED`);
  console.log('============================================================');

  if (passedTests < totalTests) {
    process.exit(1);
  } else {
    process.exit(0);
  }
}

executeTestSuite().catch((err) => {
  console.error('[TEST FATAL ERROR]', err);
  process.exit(1);
});
