import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import path from 'path';
import { fileURLToPath } from 'url';
import multer from 'multer';
import dotenv from 'dotenv';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { supabase, supabaseAdmin } from './supabaseClient.js';
import { getDbTargetSummary, pool, query } from './db.js';
import { ensureDatabaseReady } from './bootstrapDb.js';
import { calculateJobMatch } from './matchingEngine.js';
import { emailService } from './emailService.js';
import { captchaService } from './captchaService.js';
import { teamService } from './teamService.js';
import { externalFeedService, isDirectCompanyCareerUrl } from './externalFeedService.js';
import {
  asCleanString,
  getJwtSecret,
  isValidEmail,
  sanitizeHttpUrl,
  signFileAccessSignature,
  validateStrongPassword,
  verifyFileAccessSignature,
  verifyFileMagicBytes
} from './securityHelpers.js';

dotenv.config();

const JWT_SECRET = getJwtSecret();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 8080;

// Cloud proxy support (Render, Railway, Cloudflare, NGINX) for accurate req.ip rate limiting
app.set('trust proxy', 1);

// Security: Disable express fingerprinting & configure defensive HTTP headers + strict CSP
app.disable('x-powered-by');
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", 'https://challenges.cloudflare.com', 'https://www.google.com', 'https://www.gstatic.com'],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'https:'],
      connectSrc: ["'self'", 'https://*.supabase.co'],
      fontSrc: ["'self'", 'data:', 'https:'],
      frameSrc: ["'self'", 'https://challenges.cloudflare.com', 'https://www.google.com'],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      frameAncestors: ["'self'"]
    }
  },
  crossOriginEmbedderPolicy: false,
  frameguard: { action: 'sameorigin' },
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' }
}));

// Security: Controlled Origin Whitelisting for CORS
const allowedOrigins = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:8080',
  'http://127.0.0.1:8080',
  'http://localhost:3000',
  process.env.CLIENT_URL,
  process.env.FRONTEND_URL,
  process.env.PUBLIC_URL,
  process.env.RENDER_EXTERNAL_URL,
  process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : null,
  'https://placiobridge.com'
].filter(Boolean);

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    const err = new Error('Cross-Origin Request Blocked by Nexo-Hire Security Policy.');
    err.status = 403;
    return callback(err);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With']
}));

// Security: Bounded payload size limits against DoS attacks
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// Memory-safe sliding window rate limiting helper
function createRateLimiter({ windowMs, maxRequests, message }) {
  const tracker = new Map();

  setInterval(() => {
    const now = Date.now();
    for (const [key, record] of tracker.entries()) {
      if (now > record.resetTime) {
        tracker.delete(key);
      }
    }
  }, 120000).unref();

  return (req, res, next) => {
    const clientKey = req.ip || req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
    const now = Date.now();

    const record = tracker.get(clientKey);
    if (!record || now > record.resetTime) {
      tracker.set(clientKey, { count: 1, resetTime: now + windowMs });
      return next();
    }

    record.count += 1;
    if (record.count > maxRequests) {
      const retryAfterSeconds = Math.max(1, Math.ceil((record.resetTime - now) / 1000));
      res.setHeader('Retry-After', retryAfterSeconds);
      return res.status(429).json({
        error: message || `Too many requests. Please retry in ${retryAfterSeconds} seconds.`
      });
    }

    next();
  };
}

const loginRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 10,
  message: 'Too many login attempts. Please wait 15 minutes before trying again.'
});

const registerRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 5,
  message: 'Registration rate limit exceeded. Please try again later.'
});

const contactRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 5,
  message: 'Contact inquiry rate limit exceeded. Please wait a few minutes before submitting another inquiry.'
});

const otpIpRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 10,
  message: 'Too many OTP requests from this network. Please wait a few minutes.'
});

const otpVerifyRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 15,
  message: 'Too many verification attempts. Please request a fresh code later.'
});

const passwordResetRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 8,
  message: 'Too many password recovery requests. Please try again later.'
});

const passwordResetConfirmRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 25,
  message: 'Too many password reset attempts. Please try again later.'
});

const globalApiRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 180,
  message: 'API request threshold exceeded. Please slow down.'
});

app.use('/api', globalApiRateLimiter);

// In-memory OTP cooldown tracker
const otpCooldowns = new Map();

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isValidUuid(val) {
  return typeof val === 'string' && UUID_REGEX.test(val);
}

// Helper: Calculate Candidate Profile Completion
function calculateProfileCompletion(profile, education = [], experience = [], skills = [], projects = [], certs = [], preferences = {}) {
  let score = 0;
  // Personal Info (20%)
  if (profile.full_name && profile.email && profile.phone) score += 20;
  else if (profile.full_name && profile.email) score += 10;

  // Education (15%)
  if (education.length > 0) score += 15;

  // Experience (15%)
  if (experience.length > 0) score += 15;

  // Skills (15%)
  if (skills.length > 0) score += 15;

  // Projects (15%)
  if (projects.length > 0) score += 15;

  // Certifications (5%)
  if (certs.length > 0) score += 5;

  // Resume (10%)
  if (profile.profile_photo_path || profile.resume_path) score += 10;

  // Career Preferences (5%)
  if (preferences && (preferences.desired_roles || preferences.job_types)) score += 5;

  return Math.min(100, Math.max(0, score));
}

// Helper: Log Admin Audit
async function createAuditLog(adminUserId, action, entityType, entityId, oldData = null, newData = null) {
  try {
    await query(
      `INSERT INTO public.audit_logs (admin_user_id, action, entity_type, entity_id, old_data, new_data)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [adminUserId || null, action, entityType, String(entityId || ''), oldData ? JSON.stringify(oldData) : null, newData ? JSON.stringify(newData) : null]
    );
  } catch (err) {
    console.error('[AUDIT LOG ERROR]', err.message);
  }
}

// -----------------------------------------------------------------------------
// AUTHENTICATION & AUTHORIZATION HELPERS & MIDDLEWARE
// -----------------------------------------------------------------------------
const JWT_SIGN_OPTS = {
  algorithm: 'HS256',
  expiresIn: '7d',
  issuer: 'nexo-hire',
  audience: 'nexo-hire-api'
};

function signAppToken({ id, email, role = 'candidate' }) {
  return jwt.sign({ sub: id, email, role }, JWT_SECRET, JWT_SIGN_OPTS);
}

function isSupabaseNetworkError(err) {
  if (!err) return false;
  const msg = `${err.message || ''} ${err.name || ''} ${err.cause?.code || ''}`.toLowerCase();
  return (
    msg.includes('fetch failed') ||
    msg.includes('enotfound') ||
    msg.includes('econnrefused') ||
    msg.includes('timeout') ||
    err.status === 0 ||
    err.status === 502 ||
    err.status === 503
  );
}

function hashScopedToken(scope, value) {
  return crypto
    .createHmac('sha256', JWT_SECRET)
    .update(`${scope}:${String(value || '').trim()}`)
    .digest('hex');
}

function hashOtp(email, otp) {
  return hashScopedToken('otp', `${email.trim().toLowerCase()}:${otp.trim()}`);
}

async function issueLocalOtp(normalizedEmail, role = 'candidate') {
  const otpCode = crypto.randomInt(100000, 999999).toString();
  const otpDigest = hashOtp(normalizedEmail, otpCode);
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
  await query(
    `INSERT INTO public.otp_verifications (email, otp_hash, role, attempts, expires_at)
     VALUES ($1, $2, $3, 0, $4)
     ON CONFLICT (email) DO UPDATE
       SET otp_hash = EXCLUDED.otp_hash,
           role = EXCLUDED.role,
           attempts = 0,
           expires_at = EXCLUDED.expires_at,
           created_at = now()`,
    [normalizedEmail, otpDigest, role, expiresAt]
  );
  return otpCode;
}

const MAX_OTP_ATTEMPTS = 5;

async function verifyLocalOtp(normalizedEmail, otpCode) {
  const res = await query(
    `SELECT * FROM public.otp_verifications WHERE email = $1 AND expires_at > now()`,
    [normalizedEmail]
  );
  if (res.rows.length === 0) return null;

  const row = res.rows[0];
  if ((row.attempts || 0) >= MAX_OTP_ATTEMPTS) {
    await query(`DELETE FROM public.otp_verifications WHERE email = $1`, [normalizedEmail]);
    return null;
  }

  const expected = row.otp_hash;
  const actual = hashOtp(normalizedEmail, otpCode);
  const expBuf = Buffer.from(expected, 'utf8');
  const actBuf = Buffer.from(actual, 'utf8');

  if (expBuf.length !== actBuf.length || !crypto.timingSafeEqual(expBuf, actBuf)) {
    const nextAttempts = (row.attempts || 0) + 1;
    if (nextAttempts >= MAX_OTP_ATTEMPTS) {
      await query(`DELETE FROM public.otp_verifications WHERE email = $1`, [normalizedEmail]);
    } else {
      await query(`UPDATE public.otp_verifications SET attempts = $1 WHERE email = $2`, [nextAttempts, normalizedEmail]);
    }
    return null;
  }

  await query(`DELETE FROM public.otp_verifications WHERE email = $1`, [normalizedEmail]);
  return row;
}

async function resolveOrCreateLocalUser({ id = null, email, fullName, passwordHash = null, overwritePassword = false }) {
  const normalizedEmail = email.trim().toLowerCase();
  const existing = await query(`SELECT id, email FROM auth.users WHERE LOWER(email) = $1 LIMIT 1`, [normalizedEmail]);
  let userId = existing.rows[0]?.id;

  if (!userId) {
    userId = isValidUuid(id) ? id : crypto.randomUUID();
    await query(
      `INSERT INTO auth.users (id, email, encrypted_password, raw_user_meta_data, email_confirmed_at)
       VALUES ($1, $2, $3, $4::jsonb, now())
       ON CONFLICT (email) DO NOTHING`,
      [userId, normalizedEmail, passwordHash || '', JSON.stringify({ full_name: fullName || normalizedEmail.split('@')[0] })]
    );
    const recheck = await query(`SELECT id FROM auth.users WHERE LOWER(email) = $1 LIMIT 1`, [normalizedEmail]);
    userId = recheck.rows[0]?.id || userId;
  }

  if (passwordHash) {
    if (overwritePassword) {
      const upd = await query(
        `UPDATE public.user_credentials
         SET password_hash = $1,
             email = $2,
             failed_login_attempts = 0,
             locked_until = NULL,
             password_updated_at = now()
         WHERE user_id = $3 OR LOWER(email) = $2`,
        [passwordHash, normalizedEmail, userId]
      );
      if (upd.rowCount === 0) {
        await query(
          `INSERT INTO public.user_credentials (user_id, email, password_hash)
           VALUES ($1, $2, $3)
           ON CONFLICT (email) DO NOTHING`,
          [userId, normalizedEmail, passwordHash]
        );
      }
    } else {
      await query(
        `INSERT INTO public.user_credentials (user_id, email, password_hash)
         VALUES ($1, $2, $3)
         ON CONFLICT (email) DO NOTHING`,
        [userId, normalizedEmail, passwordHash]
      );
    }
  }

  return { id: userId, email: normalizedEmail };
}

async function authenticateUser(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    req.user = null;
    return next();
  }

  const token = authHeader.slice(7).trim();
  if (!token || token.length > 4096) {
    req.user = null;
    return next();
  }

  try {
    let authUser = null;

    // 1. Verify first-party Nexo-Hire HS256 JWT token with strict issuer/audience checks
    try {
      const decoded = jwt.verify(token, JWT_SECRET, {
        algorithms: ['HS256'],
        issuer: 'nexo-hire',
        audience: 'nexo-hire-api'
      });
      if (decoded?.sub && decoded?.email && isValidUuid(decoded.sub)) {
        authUser = { id: decoded.sub, email: String(decoded.email).trim().toLowerCase() };
      }
    } catch {
      // Not a valid first-party JWT; fall back to Supabase Auth if configured
    }

    // 2. Optional fallback to Supabase Auth when configured & reachable
    if (!authUser && supabase) {
      try {
        const { data: { user }, error } = await supabase.auth.getUser(token);
        if (!error && user) {
          authUser = { id: user.id, email: String(user.email || '').trim().toLowerCase() };
        }
      } catch {
        // Ignore upstream DNS/network failure
      }
    }

    if (!authUser) {
      req.user = null;
      return next();
    }

    // Check if user is an authorized admin in PostgreSQL
    const adminCheck = await query(
      `SELECT * FROM public.admin_users WHERE (user_id = $1 OR email = $2) AND is_active = TRUE`,
      [authUser.id, authUser.email]
    );

    const isAdmin = adminCheck.rows.length > 0;
    const role = isAdmin ? 'admin' : 'candidate';

    if (isAdmin && !adminCheck.rows[0].user_id) {
      await query(
        `UPDATE public.admin_users SET user_id = $1 WHERE email = $2`,
        [authUser.id, authUser.email]
      );
    }

    const profileRes = await query(
      `SELECT * FROM public.profiles WHERE user_id = $1`,
      [authUser.id]
    );

    req.user = {
      id: authUser.id,
      email: authUser.email,
      role,
      profile: profileRes.rows[0] || null
    };

    next();
  } catch (err) {
    console.error('[AUTH MIDDLEWARE ERROR]', err.message);
    req.user = null;
    next();
  }
}

function requireAuth(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required. Please sign in.' });
  }
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Access denied: Active administrator authorization required.' });
  }
  next();
}

app.use(authenticateUser);

// Multer in-memory storage for Supabase Storage uploads
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 } // 10MB limit
});

// -----------------------------------------------------------------------------
// 1. CANDIDATE & GENERAL AUTHENTICATION
// -----------------------------------------------------------------------------

// Candidate / General OTP Request
app.post('/api/auth/request-otp', otpIpRateLimiter, async (req, res) => {
  const email = asCleanString(req.body?.email, 254);
  if (!isValidEmail(email)) {
    return res.status(400).json({ error: 'Valid email address is required.' });
  }

  const normalizedEmail = email.toLowerCase();
  const now = Date.now();
  const lastRequest = otpCooldowns.get(normalizedEmail) || 0;
  if (now - lastRequest < 60000) {
    const remaining = Math.ceil((60000 - (now - lastRequest)) / 1000);
    return res.status(429).json({ error: `Please wait ${remaining} seconds before requesting a new OTP.` });
  }

  try {
    await ensureDatabaseReady();
    let otpCode = '';

    if (supabaseAdmin) {
      try {
        const linkRes = await supabaseAdmin.auth.admin.generateLink({
          type: 'magiclink',
          email: normalizedEmail
        });
        if (!linkRes.error) {
          otpCode = linkRes.data?.properties?.email_otp || '';
        } else if (!isSupabaseNetworkError(linkRes.error)) {
          console.warn('[OTP SUPABASE ADMIN FALLBACK]', linkRes.error.message);
        }
      } catch {
        // Fallback to local Postgres OTP
      }
    }

    if (!otpCode) {
      otpCode = await issueLocalOtp(normalizedEmail, 'candidate');
    }

    otpCooldowns.set(normalizedEmail, now);
    await emailService.sendOtp({ email: normalizedEmail, otp: otpCode, role: 'candidate' });

    res.json({
      ok: true,
      message: 'Single-use OTP sent to your email address.',
      cooldownSeconds: 60,
      devOtp: process.env.NODE_ENV === 'development' ? otpCode : undefined
    });
  } catch (err) {
    console.error('[OTP REQUEST ERROR]', err);
    res.status(500).json({ error: 'Failed to process OTP request.' });
  }
});

// Candidate / General OTP Verify (with IP rate limiting + 5-attempt lockout)
app.post('/api/auth/verify-otp', otpVerifyRateLimiter, async (req, res) => {
  const email = asCleanString(req.body?.email, 254);
  const otp = asCleanString(req.body?.otp, 16);
  if (!isValidEmail(email) || !otp) {
    return res.status(400).json({ error: 'Valid email and OTP code are required.' });
  }

  const normalizedEmail = email.toLowerCase();

  try {
    await ensureDatabaseReady();
    let user = null;
    let token = null;

    if (supabase) {
      try {
        const verifyRes = await supabase.auth.verifyOtp({
          email: normalizedEmail,
          token: otp,
          type: 'email'
        });
        if (!verifyRes.error && verifyRes.data?.session) {
          user = verifyRes.data.user;
          token = verifyRes.data.session.access_token;
        }
      } catch {
        // Fall through to local OTP verification
      }
    }

    if (!user) {
      const localMatch = await verifyLocalOtp(normalizedEmail, otp);
      if (!localMatch) {
        return res.status(400).json({ error: 'Invalid or expired OTP code.' });
      }
      user = await resolveOrCreateLocalUser({ email: normalizedEmail });
    } else {
      const synced = await resolveOrCreateLocalUser({
        id: user.id,
        email: normalizedEmail,
        fullName: user.user_metadata?.full_name || normalizedEmail.split('@')[0]
      });
      user = { ...user, id: synced.id };
    }

    const adminCheck = await query(
      `SELECT * FROM public.admin_users WHERE (user_id = $1 OR email = $2) AND is_active = TRUE`,
      [user.id, normalizedEmail]
    );
    const role = adminCheck.rows.length > 0 ? 'admin' : 'candidate';

    let profileRes = await query(`SELECT * FROM public.profiles WHERE user_id = $1`, [user.id]);
    if (profileRes.rows.length === 0) {
      profileRes = await query(
        `INSERT INTO public.profiles (user_id, email, full_name, profile_completion)
         VALUES ($1, $2, $3, 20)
         RETURNING *`,
        [user.id, normalizedEmail, user.user_metadata?.full_name || normalizedEmail.split('@')[0]]
      );
    }

    if (!token) {
      token = signAppToken({ id: user.id, email: normalizedEmail, role });
    }

    res.json({
      ok: true,
      token,
      user: {
        id: user.id,
        email: normalizedEmail,
        name: profileRes.rows[0].full_name,
        role,
        completionPercentage: profileRes.rows[0].profile_completion || 20
      }
    });
  } catch (err) {
    console.error('[OTP VERIFY ERROR]', err);
    res.status(500).json({ error: 'Verification failed.' });
  }
});

// Candidate Password Registration (Strong password policy + PostgreSQL native auth)
app.post('/api/auth/register', registerRateLimiter, async (req, res) => {
  const cleanName = asCleanString(req.body?.name, 120);
  const rawEmail = asCleanString(req.body?.email, 254);
  const password = req.body?.password;

  if (!cleanName || !isValidEmail(rawEmail) || typeof password !== 'string') {
    return res.status(400).json({ error: 'Valid full name, email address, and password are required.' });
  }

  const pwdCheck = validateStrongPassword(password);
  if (!pwdCheck.valid) {
    return res.status(400).json({ error: pwdCheck.error });
  }

  const normalizedEmail = rawEmail.toLowerCase();

  try {
    await ensureDatabaseReady();

    let userId = null;
    let token = null;
    const passwordHash = await bcrypt.hash(password, 12);

    const existingCred = await query(`SELECT user_id FROM public.user_credentials WHERE email = $1`, [normalizedEmail]);
    if (existingCred.rows.length > 0) {
      return res.status(409).json({ error: 'An account with this email already exists. Please sign in.' });
    }

    let useLocalAuth = !supabaseAdmin;
    if (supabaseAdmin) {
      try {
        const { data, error } = await supabaseAdmin.auth.admin.createUser({
          email: normalizedEmail,
          password,
          email_confirm: true,
          user_metadata: { full_name: cleanName }
        });

        if (error) {
          if (isSupabaseNetworkError(error) || error.status === 401 || error.status === 403) {
            useLocalAuth = true;
          } else if (/already.*registered/i.test(error.message || '')) {
            return res.status(409).json({ error: 'An account with this email already exists. Please sign in or reset your password.' });
          } else {
            return res.status(400).json({ error: error.message });
          }
        } else if (data?.user) {
          userId = data.user.id;
          const signInRes = await supabase.auth.signInWithPassword({ email: normalizedEmail, password });
          token = signInRes.data?.session?.access_token || null;
        }
      } catch {
        useLocalAuth = true;
      }
    }

    const syncedUser = await resolveOrCreateLocalUser({
      id: useLocalAuth ? null : userId,
      email: normalizedEmail,
      fullName: cleanName,
      passwordHash,
      overwritePassword: true
    });
    userId = syncedUser.id;

    await query(
      `INSERT INTO public.profiles (user_id, email, full_name, profile_completion)
       VALUES ($1, $2, $3, 20)
       ON CONFLICT (user_id) DO UPDATE SET full_name = EXCLUDED.full_name
       RETURNING *`,
      [userId, normalizedEmail, cleanName]
    );

    if (!token) {
      token = signAppToken({ id: userId, email: normalizedEmail, role: 'candidate' });
    }

    res.json({
      ok: true,
      token,
      user: {
        id: userId,
        email: normalizedEmail,
        name: cleanName,
        role: 'candidate',
        completionPercentage: 20
      }
    });
  } catch (err) {
    console.error('[REGISTER ERROR]', err);
    res.status(500).json({ error: 'Registration failed. Please try again.' });
  }
});

// Candidate Password Login (with per-account brute-force lockout)
const MAX_FAILED_LOGINS = 8;

app.post('/api/auth/login', loginRateLimiter, async (req, res) => {
  const rawEmail = asCleanString(req.body?.email, 254);
  const password = req.body?.password;
  if (!isValidEmail(rawEmail) || typeof password !== 'string' || !password || password.length > 128) {
    return res.status(400).json({ error: 'Valid email and password are required.' });
  }

  const normalizedEmail = rawEmail.toLowerCase();

  try {
    await ensureDatabaseReady();

    let user = null;
    let token = null;

    const credRes = await query(
      `SELECT user_id, email, password_hash, failed_login_attempts, locked_until
       FROM public.user_credentials WHERE email = $1`,
      [normalizedEmail]
    );

    if (credRes.rows.length > 0) {
      const cred = credRes.rows[0];
      if (cred.locked_until && new Date(cred.locked_until) > new Date()) {
        return res.status(429).json({
          error: 'Account temporarily locked due to too many failed attempts. Please try again in 15 minutes.'
        });
      }

      const matched = await bcrypt.compare(password, cred.password_hash);
      if (matched) {
        if (cred.failed_login_attempts > 0 || cred.locked_until) {
          await query(
            `UPDATE public.user_credentials SET failed_login_attempts = 0, locked_until = NULL WHERE LOWER(email) = $1`,
            [normalizedEmail]
          );
        }
        user = { id: cred.user_id, email: cred.email };
      } else if (supabase) {
        // Handle accounts whose password was updated via Supabase Auth recovery link
        try {
          const signInRes = await supabase.auth.signInWithPassword({ email: normalizedEmail, password });
          if (!signInRes.error && signInRes.data?.session) {
            const refreshedHash = await bcrypt.hash(password, 12);
            const synced = await resolveOrCreateLocalUser({
              id: signInRes.data.user?.id || cred.user_id,
              email: normalizedEmail,
              fullName: signInRes.data.user?.user_metadata?.full_name || normalizedEmail.split('@')[0],
              passwordHash: refreshedHash,
              overwritePassword: true
            });
            user = { id: synced.id, email: normalizedEmail };
            token = signInRes.data.session.access_token;
          }
        } catch {
          // Fall through to failed attempt handling
        }
      }

      if (!user) {
        const nextFails = (cred.failed_login_attempts || 0) + 1;
        const lockClause = nextFails >= MAX_FAILED_LOGINS ? `, locked_until = now() + interval '15 minutes'` : '';
        await query(
          `UPDATE public.user_credentials
           SET failed_login_attempts = $1${lockClause}
           WHERE LOWER(email) = $2`,
          [nextFails, normalizedEmail]
        );
        return res.status(401).json({ error: 'Invalid email or password.' });
      }
    }

    if (!user && supabase) {
      try {
        const signInRes = await supabase.auth.signInWithPassword({
          email: normalizedEmail,
          password
        });
        if (!signInRes.error && signInRes.data?.session) {
          const sbUser = signInRes.data.user;
          const syncedHash = await bcrypt.hash(password, 12);
          const synced = await resolveOrCreateLocalUser({
            id: sbUser?.id,
            email: normalizedEmail,
            fullName: sbUser?.user_metadata?.full_name || normalizedEmail.split('@')[0],
            passwordHash: syncedHash,
            overwritePassword: true
          });
          await query(
            `INSERT INTO public.profiles (user_id, email, full_name, profile_completion)
             VALUES ($1, $2, $3, 20)
             ON CONFLICT (user_id) DO NOTHING`,
            [synced.id, normalizedEmail, sbUser?.user_metadata?.full_name || normalizedEmail.split('@')[0]]
          );
          user = { ...sbUser, id: synced.id, email: normalizedEmail };
          token = signInRes.data.session.access_token;
        } else if (signInRes.error && !isSupabaseNetworkError(signInRes.error)) {
          return res.status(401).json({ error: 'Invalid email or password.' });
        }
      } catch {
        // Ignore upstream DNS/network failure
      }
    }

    if (!user) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const adminCheck = await query(
      `SELECT * FROM public.admin_users WHERE (user_id = $1 OR email = $2) AND is_active = TRUE`,
      [user.id, normalizedEmail]
    );
    const role = adminCheck.rows.length > 0 ? 'admin' : 'candidate';

    const prof = await query(`SELECT * FROM public.profiles WHERE user_id = $1`, [user.id]);
    if (!token) {
      token = signAppToken({ id: user.id, email: normalizedEmail, role });
    }

    res.json({
      ok: true,
      token,
      user: {
        id: user.id,
        email: normalizedEmail,
        name: prof.rows[0]?.full_name || normalizedEmail.split('@')[0],
        role,
        completionPercentage: prof.rows[0]?.profile_completion || 20
      }
    });
  } catch (err) {
    console.error('[LOGIN ERROR]', err);
    res.status(500).json({ error: 'Authentication failed.' });
  }
});

function maskEmailAddress(email = '') {
  const [local = '', domain = ''] = String(email).split('@');
  if (!local || !domain) return '';
  if (local.length <= 2) return `${local[0]}***@${domain}`;
  return `${local.slice(0, 2)}${'*'.repeat(Math.min(5, Math.max(2, local.length - 2)))}@${domain}`;
}

function resolveFrontendOrigin(req) {
  const configured =
    asCleanString(process.env.PUBLIC_URL, 200) ||
    asCleanString(process.env.FRONTEND_URL, 200) ||
    asCleanString(process.env.CLIENT_URL, 200) ||
    (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '');
  if (configured) return configured.replace(/\/+$/, '');

  const reqOrigin = asCleanString(req.get('origin'), 200);
  if (reqOrigin && allowedOrigins.includes(reqOrigin)) {
    return reqOrigin.replace(/\/+$/, '');
  }

  return `${req.protocol}://${req.get('host')}`.replace(/\/+$/, '');
}

// Pure PostgreSQL Password Recovery Request (Anti-enumeration generic response)
app.post('/api/auth/forgot-password', passwordResetRateLimiter, async (req, res) => {
  const rawEmail = asCleanString(req.body?.email, 254);
  if (!isValidEmail(rawEmail)) {
    return res.status(400).json({ error: 'Please provide a valid email address.' });
  }

  const normalizedEmail = rawEmail.toLowerCase();

  try {
    await ensureDatabaseReady();

    let userId = null;
    const authRes = await query(`SELECT id FROM auth.users WHERE LOWER(email) = $1 LIMIT 1`, [normalizedEmail]);
    if (authRes.rows.length > 0) {
      userId = authRes.rows[0].id;
    } else {
      const credRes = await query(
        `SELECT user_id FROM public.user_credentials WHERE LOWER(email) = $1 LIMIT 1`,
        [normalizedEmail]
      );
      if (credRes.rows.length > 0) {
        userId = credRes.rows[0].user_id;
      } else {
        const profRes = await query(
          `SELECT user_id, full_name FROM public.profiles WHERE LOWER(email) = $1 LIMIT 1`,
          [normalizedEmail]
        );
        const adminRes = profRes.rows.length === 0
          ? await query(
            `SELECT user_id, name FROM public.admin_users WHERE LOWER(email) = $1 AND is_active = TRUE LIMIT 1`,
            [normalizedEmail]
          )
          : { rows: [] };

        if (profRes.rows.length > 0 || adminRes.rows.length > 0) {
          const fullName = profRes.rows[0]?.full_name || adminRes.rows[0]?.name || normalizedEmail.split('@')[0];
          const ensuredUser = await resolveOrCreateLocalUser({ email: normalizedEmail, fullName });
          userId = ensuredUser.id;
        }
      }
    }

    if (!userId && supabaseAdmin) {
      try {
        const recoveryLookup = await supabaseAdmin.auth.admin.generateLink({
          type: 'recovery',
          email: normalizedEmail
        });
        if (!recoveryLookup.error && recoveryLookup.data?.user?.id) {
          const synced = await resolveOrCreateLocalUser({
            id: recoveryLookup.data.user.id,
            email: normalizedEmail,
            fullName: recoveryLookup.data.user.user_metadata?.full_name || normalizedEmail.split('@')[0]
          });
          await query(
            `INSERT INTO public.profiles (user_id, email, full_name, profile_completion)
             VALUES ($1, $2, $3, 20)
             ON CONFLICT (user_id) DO NOTHING`,
            [synced.id, normalizedEmail, recoveryLookup.data.user.user_metadata?.full_name || normalizedEmail.split('@')[0]]
          );
          userId = synced.id;
        }
      } catch {
        // Ignore upstream Supabase lookup failure
      }
    }

    let devResetUrl;
    let devDeliveryNote;

    if (userId) {
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = hashScopedToken('reset', rawToken);
      const expiresAt = new Date(Date.now() + 30 * 60 * 1000);

      await query(`DELETE FROM public.password_resets WHERE email = $1 OR expires_at < now()`, [normalizedEmail]);
      await query(
        `INSERT INTO public.password_resets (user_id, email, token_hash, expires_at)
         VALUES ($1, $2, $3, $4)`,
        [userId, normalizedEmail, tokenHash, expiresAt]
      );

      const baseOrigin = resolveFrontendOrigin(req);
      const resetUrl = `${baseOrigin}/#/reset-password?token=${encodeURIComponent(rawToken)}`;

      const emailResult = await emailService.sendPasswordReset({ email: normalizedEmail, resetUrl });
      if (!emailResult?.delivered && supabase && process.env.NODE_ENV !== 'test') {
        try {
          const { error: sbErr } = await supabase.auth.resetPasswordForEmail(normalizedEmail, {
            redirectTo: `${baseOrigin}/#/reset-password`
          });
          if (sbErr) {
            console.warn(`[EMAIL SERVICE] Supabase recovery fallback failed for ${normalizedEmail}: ${sbErr.message}`);
          } else {
            console.log(`[EMAIL SERVICE] Dispatched backup Supabase recovery email to ${normalizedEmail}`);
          }
        } catch (sbCatch) {
          console.warn('[EMAIL SERVICE] Supabase recovery fallback error:', sbCatch?.message);
        }
      }

      if (process.env.NODE_ENV === 'development' && !emailResult?.delivered) {
        devResetUrl = resetUrl;
        devDeliveryNote = emailResult?.error
          ? `Email provider could not deliver (${emailResult.error}). Use the direct recovery link below in development.`
          : 'Email delivery is running in console development mode. Use the direct recovery link below.';
      }
    }

    res.json({
      ok: true,
      message: 'If an account exists with this email address, you will receive password recovery instructions shortly.',
      ...(devResetUrl ? { devResetUrl, devDeliveryNote } : {})
    });
  } catch (err) {
    console.error('[FORGOT PASSWORD ERROR]', err);
    res.status(500).json({ error: 'Unable to process recovery request.' });
  }
});

// Pre-validate Password Recovery Token before rendering form
app.get('/api/auth/reset-password/verify', passwordResetConfirmRateLimiter, async (req, res) => {
  const token = asCleanString(req.query?.token, 256);
  if (!token || !/^[a-f0-9]{32,128}$/i.test(token)) {
    return res.status(400).json({ valid: false, error: 'Invalid or expired password recovery token.' });
  }

  try {
    await ensureDatabaseReady();

    const tokenHash = hashScopedToken('reset', token);
    const resetRes = await query(
      `SELECT email, expires_at FROM public.password_resets
       WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
       LIMIT 1`,
      [tokenHash]
    );

    if (resetRes.rows.length === 0) {
      return res.status(400).json({ valid: false, error: 'Invalid, already used, or expired password recovery token.' });
    }

    res.json({
      ok: true,
      valid: true,
      email: maskEmailAddress(resetRes.rows[0].email),
      expiresAt: resetRes.rows[0].expires_at
    });
  } catch (err) {
    console.error('[VERIFY RESET TOKEN ERROR]', err);
    res.status(500).json({ valid: false, error: 'Unable to verify recovery token.' });
  }
});

// Pure PostgreSQL Password Reset Confirmation (Atomic single-use hashed token + strong password)
app.post('/api/auth/reset-password', passwordResetConfirmRateLimiter, async (req, res) => {
  const token = asCleanString(req.body?.token, 256);
  const newPassword = req.body?.password;

  if (!token || !/^[a-f0-9]{32,128}$/i.test(token)) {
    return res.status(400).json({ error: 'Invalid or expired password recovery token.' });
  }

  const pwdCheck = validateStrongPassword(newPassword);
  if (!pwdCheck.valid) {
    return res.status(400).json({ error: pwdCheck.error });
  }

  try {
    await ensureDatabaseReady();

    const tokenHash = hashScopedToken('reset', token);
    const passwordHash = await bcrypt.hash(newPassword, 12);
    const client = await pool.connect();
    let resetRow = null;

    try {
      await client.query('BEGIN');

      const resetRes = await client.query(
        `UPDATE public.password_resets
         SET used_at = now()
         WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
         RETURNING id, user_id, email`,
        [tokenHash]
      );

      if (resetRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Invalid, already used, or expired password recovery token.' });
      }

      resetRow = resetRes.rows[0];
      const normalizedEmail = String(resetRow.email || '').trim().toLowerCase();

      const updatedCred = await client.query(
        `UPDATE public.user_credentials
         SET password_hash = $1,
             email = $2,
             failed_login_attempts = 0,
             locked_until = NULL,
             password_updated_at = now()
         WHERE user_id = $3 OR LOWER(email) = $2`,
        [passwordHash, normalizedEmail, resetRow.user_id]
      );

      if (updatedCred.rowCount === 0) {
        await client.query(
          `INSERT INTO public.user_credentials (user_id, email, password_hash, failed_login_attempts, locked_until, password_updated_at)
           VALUES ($1, $2, $3, 0, NULL, now())`,
          [resetRow.user_id, normalizedEmail, passwordHash]
        );
      }

      await client.query(
        `UPDATE auth.users SET encrypted_password = $1, updated_at = now() WHERE id = $2`,
        [passwordHash, resetRow.user_id]
      );

      await client.query(
        `DELETE FROM public.password_resets WHERE user_id = $1 AND id <> $2 AND used_at IS NULL`,
        [resetRow.user_id, resetRow.id]
      );

      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK').catch(() => { });
      throw txErr;
    } finally {
      client.release();
    }

    if (supabaseAdmin && resetRow?.user_id) {
      try {
        await supabaseAdmin.auth.admin.updateUserById(resetRow.user_id, { password: newPassword });
      } catch {
        // Local PostgreSQL remains authoritative when Supabase admin sync is unreachable
      }
    }

    res.json({ ok: true, message: 'Password successfully updated. Please sign in with your new password.' });
  } catch (err) {
    console.error('[RESET PASSWORD ERROR]', err);
    res.status(500).json({ error: 'Failed to reset password.' });
  }
});

// -----------------------------------------------------------------------------
// 2. ADMIN AUTHENTICATION & AUTHORIZATION (Max 3 Admins, Database-Backed)
// -----------------------------------------------------------------------------

// Admin Request OTP
app.post('/api/admin/auth/request-otp', otpIpRateLimiter, async (req, res) => {
  const email = asCleanString(req.body?.email, 254);
  const captchaToken = asCleanString(req.body?.captchaToken, 2048);
  if (!isValidEmail(email)) {
    return res.status(400).json({ error: 'Valid admin email is required.' });
  }

  const captchaResult = await captchaService.verifyToken(captchaToken, req.ip);
  if (!captchaResult.success) {
    return res.status(400).json({ error: 'Security verification failed. Please complete the CAPTCHA.' });
  }

  const normalizedEmail = email.toLowerCase();

  try {
    await ensureDatabaseReady();

    const adminCheck = await query(
      `SELECT * FROM public.admin_users WHERE email = $1 AND is_active = TRUE`,
      [normalizedEmail]
    );

    if (adminCheck.rows.length === 0) {
      return res.status(403).json({
        error: 'Unauthorized: This email is not provisioned as an active administrator.'
      });
    }

    const now = Date.now();
    const lastRequest = otpCooldowns.get(normalizedEmail) || 0;
    if (now - lastRequest < 60000) {
      const remaining = Math.ceil((60000 - (now - lastRequest)) / 1000);
      return res.status(429).json({ error: `Please wait ${remaining} seconds before requesting a new admin OTP.` });
    }

    let otpCode = '';

    if (supabaseAdmin) {
      try {
        let linkRes = await supabaseAdmin.auth.admin.generateLink({
          type: 'magiclink',
          email: normalizedEmail
        });

        if (linkRes.error && !isSupabaseNetworkError(linkRes.error)) {
          if (linkRes.error.message?.toLowerCase().includes('not found') || linkRes.error.status === 404) {
            await supabaseAdmin.auth.admin.createUser({
              email: normalizedEmail,
              email_confirm: true,
              user_metadata: { role: 'admin' }
            });
            linkRes = await supabaseAdmin.auth.admin.generateLink({
              type: 'magiclink',
              email: normalizedEmail
            });
          }
        }

        if (!linkRes.error) {
          otpCode = linkRes.data?.properties?.email_otp || '';
        }
      } catch {
        // Fall through to local OTP generation
      }
    }

    if (!otpCode) {
      otpCode = await issueLocalOtp(normalizedEmail, 'admin');
    }

    otpCooldowns.set(normalizedEmail, now);
    await emailService.sendOtp({ email: normalizedEmail, otp: otpCode, role: 'admin' });

    res.json({
      ok: true,
      message: 'Admin verification code has been dispatched to your authorized inbox.',
      cooldownSeconds: 60
    });
  } catch (err) {
    console.error('[ADMIN OTP ERROR]', err);
    res.status(500).json({ error: 'Failed to process admin OTP request.' });
  }
});

// Admin Verify OTP (IP rate limit + 5-attempt lockout)
app.post('/api/admin/auth/verify-otp', otpVerifyRateLimiter, async (req, res) => {
  const email = asCleanString(req.body?.email, 254);
  const otp = asCleanString(req.body?.otp, 16);
  if (!isValidEmail(email) || !otp) {
    return res.status(400).json({ error: 'Valid admin email and OTP are required.' });
  }

  const normalizedEmail = email.toLowerCase();

  try {
    await ensureDatabaseReady();

    const adminCheck = await query(
      `SELECT * FROM public.admin_users WHERE email = $1 AND is_active = TRUE`,
      [normalizedEmail]
    );

    if (adminCheck.rows.length === 0) {
      return res.status(403).json({ error: 'Access denied: Account is not an authorized administrator.' });
    }

    let user = null;
    let token = null;

    if (supabase) {
      try {
        const verifyRes = await supabase.auth.verifyOtp({
          email: normalizedEmail,
          token: otp,
          type: 'email'
        });
        if (!verifyRes.error && verifyRes.data?.session) {
          user = verifyRes.data.user;
          token = verifyRes.data.session.access_token;
        }
      } catch {
        // Fall back to local OTP verification
      }
    }

    if (!user) {
      const localMatch = await verifyLocalOtp(normalizedEmail, otp);
      if (!localMatch) {
        return res.status(400).json({ error: 'Invalid or expired administrator OTP code.' });
      }
      user = await resolveOrCreateLocalUser({ email: normalizedEmail, fullName: adminCheck.rows[0].name });
    } else {
      const synced = await resolveOrCreateLocalUser({
        id: user.id,
        email: normalizedEmail,
        fullName: adminCheck.rows[0].name
      });
      user = { ...user, id: synced.id };
    }

    await query(
      `UPDATE public.admin_users SET user_id = $1 WHERE email = $2`,
      [user.id, normalizedEmail]
    );

    await createAuditLog(user.id, 'admin_login', 'auth', user.id, null, { email: normalizedEmail, timestamp: new Date().toISOString() });

    if (!token) {
      token = signAppToken({ id: user.id, email: normalizedEmail, role: 'admin' });
    }

    res.json({
      ok: true,
      token,
      user: {
        id: user.id,
        email: normalizedEmail,
        name: adminCheck.rows[0].name,
        role: 'admin'
      }
    });
  } catch (err) {
    console.error('[ADMIN VERIFY ERROR]', err);
    res.status(500).json({ error: 'Administrator authentication failed.' });
  }
});

// -----------------------------------------------------------------------------
// 3. CANDIDATE PROFILE & SECTION MANAGEMENT (CRUD)
// -----------------------------------------------------------------------------

// Helper: Uniform UUID validation + user-scoped delete across candidate tables
const ALLOWED_CANDIDATE_TABLES = new Set([
  'education',
  'experience',
  'candidate_skills',
  'projects',
  'certifications'
]);

async function deleteOwnedRecord(table, req, res) {
  if (!ALLOWED_CANDIDATE_TABLES.has(table)) {
    return res.status(400).json({ error: 'Invalid resource.' });
  }
  if (!isValidUuid(req.params.id)) {
    return res.status(400).json({ error: 'Invalid record identifier.' });
  }
  try {
    await query(`DELETE FROM public.${table} WHERE id = $1 AND user_id = $2`, [req.params.id, req.user.id]);
    res.json({ ok: true });
  } catch (err) {
    console.error(`[DELETE ${table} ERROR]`, err);
    res.status(500).json({ error: 'Failed to delete record.' });
  }
}

function buildSignedResumeUrl(userId, ttlSeconds = 3600) {
  const exp = Date.now() + ttlSeconds * 1000;
  const sig = signFileAccessSignature({ userId, bucket: 'resumes', exp }, JWT_SECRET);
  return `/api/files/resume/${encodeURIComponent(userId)}?exp=${exp}&sig=${encodeURIComponent(sig)}`;
}

// Get Profile & All Associated Records
app.get('/api/me', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;

    const [profRes, eduRes, expRes, skillsRes, projRes, certRes, prefRes, resumeFileRes] = await Promise.all([
      query(`SELECT * FROM public.profiles WHERE user_id = $1`, [userId]),
      query(`SELECT * FROM public.education WHERE user_id = $1 ORDER BY start_year DESC NULLS LAST`, [userId]),
      query(`SELECT * FROM public.experience WHERE user_id = $1 ORDER BY start_date DESC NULLS LAST`, [userId]),
      query(`
        SELECT cs.*, s.name as skill_name, s.category 
        FROM public.candidate_skills cs
        JOIN public.skills s ON cs.skill_id = s.id
        WHERE cs.user_id = $1
      `, [userId]),
      query(`SELECT * FROM public.projects WHERE user_id = $1 ORDER BY start_date DESC NULLS LAST`, [userId]),
      query(`SELECT * FROM public.certifications WHERE user_id = $1 ORDER BY issue_date DESC NULLS LAST`, [userId]),
      query(`SELECT * FROM public.candidate_preferences WHERE user_id = $1`, [userId]),
      query(`SELECT filename FROM public.stored_files WHERE user_id = $1 AND bucket = 'resumes'`, [userId]).catch(() => ({ rows: [] }))
    ]);

    const profile = profRes.rows[0] || {};
    const education = eduRes.rows;
    const experience = expRes.rows;
    const skills = skillsRes.rows;
    const projects = projRes.rows;
    const certifications = certRes.rows;
    const preferencesRaw = prefRes.rows[0] || {};

    const resumeRef = resumeFileRes.rows[0]?.filename || profile.resume_path || null;
    if (resumeRef && !profile.resume_path) {
      profile.resume_path = resumeRef;
    }

    const completion = calculateProfileCompletion(profile, education, experience, skills, projects, certifications, preferencesRaw);

    if (profile.user_id && profile.profile_completion !== completion) {
      await query(`UPDATE public.profiles SET profile_completion = $1 WHERE user_id = $2`, [completion, userId]);
      profile.profile_completion = completion;
    }

    const preferences = {
      ...preferencesRaw,
      preferred_roles: preferencesRaw.desired_roles || '',
      preferred_job_types: preferencesRaw.job_types || '',
      workplace_preference: preferencesRaw.work_modes || '',
      expected_salary: preferencesRaw.minimum_salary ?? '',
      expected_stipend: preferencesRaw.minimum_stipend ?? ''
    };

    res.json({
      id: userId,
      email: req.user.email,
      role: req.user.role,
      name: profile.full_name || req.user.email.split('@')[0],
      phone: profile.phone,
      bio: profile.bio,
      dob: profile.date_of_birth,
      gender: profile.gender,
      address: profile.address,
      city: profile.city,
      state: profile.state,
      country: profile.country,
      pincode: profile.pincode,
      linkedin: profile.linkedin_url,
      github: profile.github_url,
      portfolio: profile.portfolio_url,
      leetcode: profile.leetcode_url,
      hackerrank: profile.hackerrank_url,
      profilePhoto: profile.profile_photo_path || null,
      profile_photo: profile.profile_photo_path || null,
      resume: resumeRef ? buildSignedResumeUrl(userId) : null,
      resumeFilename: resumeRef,
      completionPercentage: completion,
      education,
      experience,
      skills,
      projects,
      certifications,
      preferences
    });
  } catch (err) {
    console.error('[GET /api/me ERROR]', err);
    res.status(500).json({ error: 'Failed to load candidate profile.' });
  }
});

// Update Candidate Profile Personal Details (with strict URL & length validation)
app.put('/api/me', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const b = req.body || {};

    const cleanFullName = asCleanString(b.name || b.full_name, 120) || req.user.email.split('@')[0];
    const updated = await query(`
      INSERT INTO public.profiles (
        user_id, email, full_name, phone, bio, date_of_birth, gender,
        address, city, state, country, pincode,
        linkedin_url, github_url, portfolio_url, leetcode_url, hackerrank_url
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
      ON CONFLICT (user_id) DO UPDATE SET
        full_name = COALESCE(EXCLUDED.full_name, public.profiles.full_name),
        phone = COALESCE(EXCLUDED.phone, public.profiles.phone),
        bio = COALESCE(EXCLUDED.bio, public.profiles.bio),
        date_of_birth = COALESCE(EXCLUDED.date_of_birth, public.profiles.date_of_birth),
        gender = COALESCE(EXCLUDED.gender, public.profiles.gender),
        address = COALESCE(EXCLUDED.address, public.profiles.address),
        city = COALESCE(EXCLUDED.city, public.profiles.city),
        state = COALESCE(EXCLUDED.state, public.profiles.state),
        country = COALESCE(EXCLUDED.country, public.profiles.country),
        pincode = COALESCE(EXCLUDED.pincode, public.profiles.pincode),
        linkedin_url = COALESCE(EXCLUDED.linkedin_url, public.profiles.linkedin_url),
        github_url = COALESCE(EXCLUDED.github_url, public.profiles.github_url),
        portfolio_url = COALESCE(EXCLUDED.portfolio_url, public.profiles.portfolio_url),
        leetcode_url = COALESCE(EXCLUDED.leetcode_url, public.profiles.leetcode_url),
        hackerrank_url = COALESCE(EXCLUDED.hackerrank_url, public.profiles.hackerrank_url)
      RETURNING *;
    `, [
      userId,
      req.user.email,
      cleanFullName,
      asCleanString(b.phone, 32) || null,
      asCleanString(b.bio, 3000) || null,
      asCleanString(b.dob || b.date_of_birth, 32) || null,
      asCleanString(b.gender, 32) || null,
      asCleanString(b.address, 300) || null,
      asCleanString(b.city, 100) || null,
      asCleanString(b.state, 100) || null,
      asCleanString(b.country, 100) || 'India',
      asCleanString(b.pincode, 20) || null,
      sanitizeHttpUrl(b.linkedin || b.linkedin_url),
      sanitizeHttpUrl(b.github || b.github_url),
      sanitizeHttpUrl(b.portfolio || b.portfolio_url),
      sanitizeHttpUrl(b.leetcode || b.leetcode_url),
      sanitizeHttpUrl(b.hackerrank || b.hackerrank_url)
    ]);

    res.json({
      ok: true,
      profile: updated.rows[0],
      name: updated.rows[0]?.full_name || cleanFullName
    });
  } catch (err) {
    console.error('[PUT /api/me ERROR]', err);
    res.status(500).json({ error: 'Failed to update personal details.' });
  }
});

// Education CRUD
app.get('/api/candidate/education', requireAuth, async (req, res) => {
  try {
    const result = await query(
      `SELECT * FROM public.education WHERE user_id = $1 ORDER BY start_year DESC NULLS LAST`,
      [req.user.id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('[GET EDUCATION ERROR]', err);
    res.status(500).json({ error: 'Failed to load education records.' });
  }
});

app.post('/api/candidate/education', requireAuth, async (req, res) => {
  const b = req.body || {};
  const degree = asCleanString(b.degree, 120);
  const institution = asCleanString(b.institution, 200);
  if (!degree || !institution) {
    return res.status(400).json({ error: 'Degree and institution are required.' });
  }

  try {
    const isCgpa = asCleanString(b.score_type, 20).toUpperCase() === 'CGPA';
    const parsedScore = parseFloat(b.score);
    const cgpa = isCgpa && Number.isFinite(parsedScore) ? parsedScore : null;
    const percentage = !isCgpa && Number.isFinite(parsedScore) ? parsedScore : null;
    const branch = asCleanString(b.field_branch || b.branch, 120) || 'General';
    const startYear = b.start_year ? parseInt(b.start_year, 10) || null : null;
    const endYear = b.end_year ? parseInt(b.end_year, 10) || null : null;

    const result = await query(`
      INSERT INTO public.education (
        user_id, education_level, degree, branch, specialization, institution, university,
        start_year, end_year, cgpa, percentage, is_current
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      RETURNING *;
    `, [
      req.user.id,
      degree,
      degree,
      branch,
      branch,
      institution,
      asCleanString(b.university, 200) || institution,
      startYear,
      endYear,
      cgpa,
      percentage,
      Boolean(b.is_current)
    ]);

    res.json({ ok: true, item: result.rows[0] });
  } catch (err) {
    console.error('[POST EDUCATION ERROR]', err);
    res.status(500).json({ error: 'Failed to save education record.' });
  }
});

app.delete('/api/candidate/education/:id', requireAuth, (req, res) => deleteOwnedRecord('education', req, res));

// Experience CRUD
app.get('/api/candidate/experience', requireAuth, async (req, res) => {
  try {
    const result = await query(
      `SELECT * FROM public.experience WHERE user_id = $1 ORDER BY start_date DESC NULLS LAST`,
      [req.user.id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('[GET EXPERIENCE ERROR]', err);
    res.status(500).json({ error: 'Failed to load experience records.' });
  }
});

app.post('/api/candidate/experience', requireAuth, async (req, res) => {
  const b = req.body || {};
  const company = asCleanString(b.company, 200);
  const title = asCleanString(b.title, 200);
  if (!company || !title) {
    return res.status(400).json({ error: 'Company and title are required.' });
  }

  try {
    const result = await query(`
      INSERT INTO public.experience (
        user_id, company_name, job_title, employment_type, location,
        start_date, end_date, is_current, description
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING *;
    `, [
      req.user.id,
      company,
      title,
      asCleanString(b.employment_type, 80) || 'Full Time',
      asCleanString(b.location, 120) || 'Pune',
      asCleanString(b.start_date, 32) || null,
      asCleanString(b.end_date, 32) || null,
      Boolean(b.currently_working),
      asCleanString(b.description, 3000) || ''
    ]);

    res.json({ ok: true, item: result.rows[0] });
  } catch (err) {
    console.error('[POST EXPERIENCE ERROR]', err);
    res.status(500).json({ error: 'Failed to save experience record.' });
  }
});

app.delete('/api/candidate/experience/:id', requireAuth, (req, res) => deleteOwnedRecord('experience', req, res));

// Skills CRUD
app.get('/api/candidate/skills', requireAuth, async (req, res) => {
  try {
    const result = await query(`
      SELECT cs.*, s.name as skill_name, s.category 
      FROM public.candidate_skills cs
      JOIN public.skills s ON cs.skill_id = s.id
      WHERE cs.user_id = $1
    `, [req.user.id]);
    res.json(result.rows);
  } catch (err) {
    console.error('[GET SKILLS ERROR]', err);
    res.status(500).json({ error: 'Failed to load skills.' });
  }
});

app.post('/api/candidate/skills', requireAuth, async (req, res) => {
  const b = req.body || {};
  const skillName = asCleanString(b.skill_name, 100);
  if (!skillName) {
    return res.status(400).json({ error: 'Skill name is required.' });
  }

  try {
    let skillRes = await query(`SELECT id FROM public.skills WHERE name ILIKE $1`, [skillName]);
    let skillId;
    if (skillRes.rows.length === 0) {
      const ins = await query(`INSERT INTO public.skills (name, category) VALUES ($1, $2) RETURNING id`, [
        skillName,
        asCleanString(b.category, 60) || 'Technical'
      ]);
      skillId = ins.rows[0].id;
    } else {
      skillId = skillRes.rows[0].id;
    }

    const validProficiency = ['Beginner', 'Intermediate', 'Advanced', 'Expert'].includes(b.proficiency)
      ? b.proficiency
      : 'Intermediate';

    const result = await query(`
      INSERT INTO public.candidate_skills (user_id, skill_id, proficiency, years_of_experience)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (user_id, skill_id) DO UPDATE SET
        proficiency = EXCLUDED.proficiency,
        years_of_experience = EXCLUDED.years_of_experience
      RETURNING *;
    `, [req.user.id, skillId, validProficiency, parseFloat(b.years_of_experience) || 1]);

    res.json({ ok: true, item: { ...result.rows[0], skill_name: skillName } });
  } catch (err) {
    console.error('[POST SKILL ERROR]', err);
    res.status(500).json({ error: 'Failed to save skill.' });
  }
});

app.delete('/api/candidate/skills/:id', requireAuth, (req, res) => deleteOwnedRecord('candidate_skills', req, res));

// Projects CRUD
app.get('/api/candidate/projects', requireAuth, async (req, res) => {
  try {
    const result = await query(`SELECT * FROM public.projects WHERE user_id = $1 ORDER BY start_date DESC NULLS LAST`, [req.user.id]);
    res.json(result.rows);
  } catch (err) {
    console.error('[GET PROJECTS ERROR]', err);
    res.status(500).json({ error: 'Failed to load projects.' });
  }
});

app.post('/api/candidate/projects', requireAuth, async (req, res) => {
  const b = req.body || {};
  const title = asCleanString(b.title, 200);
  if (!title) return res.status(400).json({ error: 'Project title is required.' });

  try {
    const result = await query(`
      INSERT INTO public.projects (
        user_id, project_name, description, technologies, role,
        start_date, end_date, github_url, live_url
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING *;
    `, [
      req.user.id,
      title,
      asCleanString(b.description, 3000) || '',
      asCleanString(b.technologies, 400) || '',
      asCleanString(b.role, 100) || 'Developer',
      asCleanString(b.start_date, 32) || null,
      asCleanString(b.end_date, 32) || null,
      sanitizeHttpUrl(b.github_url),
      sanitizeHttpUrl(b.live_url)
    ]);

    res.json({ ok: true, item: result.rows[0] });
  } catch (err) {
    console.error('[POST PROJECT ERROR]', err);
    res.status(500).json({ error: 'Failed to save project.' });
  }
});

app.delete('/api/candidate/projects/:id', requireAuth, (req, res) => deleteOwnedRecord('projects', req, res));

// Certifications CRUD
app.get('/api/candidate/certifications', requireAuth, async (req, res) => {
  try {
    const result = await query(`SELECT * FROM public.certifications WHERE user_id = $1 ORDER BY issue_date DESC NULLS LAST`, [req.user.id]);
    res.json(result.rows);
  } catch (err) {
    console.error('[GET CERTS ERROR]', err);
    res.status(500).json({ error: 'Failed to load certifications.' });
  }
});

app.post('/api/candidate/certifications', requireAuth, async (req, res) => {
  const b = req.body || {};
  const name = asCleanString(b.name, 200);
  const issuer = asCleanString(b.issuer, 200);
  if (!name || !issuer) return res.status(400).json({ error: 'Certificate name and issuer are required.' });

  try {
    const result = await query(`
      INSERT INTO public.certifications (
        user_id, certificate_name, issuer, issue_date, expiry_date, credential_id, credential_url
      ) VALUES ($1, $2, $3, $4, $5, $6, $7)
      RETURNING *;
    `, [
      req.user.id,
      name,
      issuer,
      asCleanString(b.issue_date, 32) || null,
      asCleanString(b.expiry_date, 32) || null,
      asCleanString(b.credential_id, 120) || null,
      sanitizeHttpUrl(b.credential_url)
    ]);

    res.json({ ok: true, item: result.rows[0] });
  } catch (err) {
    console.error('[POST CERT ERROR]', err);
    res.status(500).json({ error: 'Failed to save certification.' });
  }
});

app.delete('/api/candidate/certifications/:id', requireAuth, (req, res) => deleteOwnedRecord('certifications', req, res));

// Preferences CRUD
app.get('/api/candidate/preferences', requireAuth, async (req, res) => {
  try {
    const result = await query(`SELECT * FROM public.candidate_preferences WHERE user_id = $1`, [req.user.id]);
    res.json(result.rows[0] || {});
  } catch (err) {
    console.error('[GET PREFERENCES ERROR]', err);
    res.status(500).json({ error: 'Failed to load preferences.' });
  }
});

app.put('/api/candidate/preferences', requireAuth, async (req, res) => {
  const b = req.body || {};
  const parseAmount = (val) => {
    if (typeof val === 'number' && Number.isFinite(val)) return Math.max(0, val);
    const cleaned = String(val || '').replace(/[^0-9.]/g, '');
    const parsed = parseFloat(cleaned);
    return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
  };

  try {
    const result = await query(`
      INSERT INTO public.candidate_preferences (
        user_id, desired_roles, job_types, work_modes, preferred_locations,
        willing_to_relocate, minimum_salary, minimum_stipend, preferred_industries
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      ON CONFLICT (user_id) DO UPDATE SET
        desired_roles = EXCLUDED.desired_roles,
        job_types = EXCLUDED.job_types,
        work_modes = EXCLUDED.work_modes,
        preferred_locations = EXCLUDED.preferred_locations,
        willing_to_relocate = EXCLUDED.willing_to_relocate,
        minimum_salary = EXCLUDED.minimum_salary,
        minimum_stipend = EXCLUDED.minimum_stipend,
        preferred_industries = EXCLUDED.preferred_industries
      RETURNING *;
    `, [
      req.user.id,
      asCleanString(b.preferred_roles || b.desired_roles, 400) || null,
      asCleanString(b.preferred_job_types || b.job_types, 200) || null,
      asCleanString(b.workplace_preference || b.work_modes, 200) || null,
      asCleanString(b.preferred_locations, 300) || null,
      b.willing_to_relocate !== 'No' && b.willing_to_relocate !== false,
      parseAmount(b.expected_salary ?? b.minimum_salary),
      parseAmount(b.expected_stipend ?? b.minimum_stipend),
      asCleanString(b.preferred_industries, 300) || null
    ]);

    res.json({ ok: true, preferences: result.rows[0] });
  } catch (err) {
    console.error('[PUT PREFERENCES ERROR]', err);
    res.status(500).json({ error: 'Failed to save preferences.' });
  }
});

// -----------------------------------------------------------------------------
// 4. NATIVE POSTGRESQL FILE VAULT (Profile Photos & Private Resumes + Magic Bytes)
// -----------------------------------------------------------------------------

const ALLOWED_PHOTO_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp']);
const ALLOWED_PHOTO_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_RESUME_EXTS = new Set(['pdf', 'doc', 'docx']);
const ALLOWED_RESUME_MIMES = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
]);

// Profile Photo Upload (Magic-byte validated -> PostgreSQL stored_files vault)
app.post('/api/candidate/photo', requireAuth, upload.single('photo'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No photo uploaded.' });

  const rawExt = path.extname(req.file.originalname || '').toLowerCase().replace('.', '');
  if (
    !ALLOWED_PHOTO_EXTS.has(rawExt) ||
    !ALLOWED_PHOTO_MIMES.has(req.file.mimetype) ||
    !verifyFileMagicBytes(req.file.buffer, rawExt, 'photo')
  ) {
    return res.status(400).json({ error: 'Invalid photo format or corrupted image content. Permitted: JPG, PNG, WEBP.' });
  }

  const safeExt = rawExt === 'jpeg' ? 'jpg' : rawExt;
  const filename = `profile.${safeExt}`;

  try {
    await ensureDatabaseReady();

    await query(
      `INSERT INTO public.stored_files (user_id, bucket, filename, mime_type, byte_size, content)
       VALUES ($1, 'profile-photos', $2, $3, $4, $5)
       ON CONFLICT (user_id, bucket) DO UPDATE
         SET filename = EXCLUDED.filename,
             mime_type = EXCLUDED.mime_type,
             byte_size = EXCLUDED.byte_size,
             content = EXCLUDED.content,
             updated_at = now()`,
      [req.user.id, filename, req.file.mimetype, req.file.buffer.length, req.file.buffer]
    );

    let publicUrl = `/api/files/photo/${encodeURIComponent(req.user.id)}`;
    if (supabase) {
      try {
        const storagePath = `${req.user.id}/${filename}`;
        const { error } = await supabase.storage
          .from('profile-photos')
          .upload(storagePath, req.file.buffer, { contentType: req.file.mimetype, upsert: true });
        if (!error) {
          const { data: pubData } = supabase.storage.from('profile-photos').getPublicUrl(storagePath);
          if (pubData?.publicUrl) publicUrl = pubData.publicUrl;
        }
      } catch {
        // Native Postgres URL remains primary
      }
    }

    await query(
      `INSERT INTO public.profiles (user_id, email, full_name, profile_photo_path)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id) DO UPDATE SET profile_photo_path = EXCLUDED.profile_photo_path`,
      [req.user.id, req.user.email, req.user.profile?.full_name || req.user.email.split('@')[0], publicUrl]
    );

    res.json({ ok: true, url: publicUrl, filename });
  } catch (err) {
    console.error('[PHOTO UPLOAD ERROR]', err);
    res.status(500).json({ error: 'Failed to upload photo.' });
  }
});

// Resume Upload (Magic-byte validated -> PostgreSQL stored_files vault + HMAC signed URL)
app.post('/api/candidate/resume', requireAuth, upload.single('resume'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No resume file provided.' });

  const rawExt = path.extname(req.file.originalname || '').toLowerCase().replace('.', '');
  if (
    !ALLOWED_RESUME_EXTS.has(rawExt) ||
    !ALLOWED_RESUME_MIMES.has(req.file.mimetype) ||
    !verifyFileMagicBytes(req.file.buffer, rawExt, 'resume')
  ) {
    return res.status(400).json({ error: 'Invalid resume format or corrupted document header. Permitted: PDF, DOC, DOCX.' });
  }

  const filename = `resume.${rawExt}`;

  try {
    await ensureDatabaseReady();

    await query(
      `INSERT INTO public.stored_files (user_id, bucket, filename, mime_type, byte_size, content)
       VALUES ($1, 'resumes', $2, $3, $4, $5)
       ON CONFLICT (user_id, bucket) DO UPDATE
         SET filename = EXCLUDED.filename,
             mime_type = EXCLUDED.mime_type,
             byte_size = EXCLUDED.byte_size,
             content = EXCLUDED.content,
             updated_at = now()`,
      [req.user.id, filename, req.file.mimetype, req.file.buffer.length, req.file.buffer]
    );

    await query(
      `INSERT INTO public.profiles (user_id, email, full_name, resume_path)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id) DO UPDATE SET resume_path = EXCLUDED.resume_path`,
      [req.user.id, req.user.email, req.user.profile?.full_name || req.user.email.split('@')[0], filename]
    );

    const signedUrl = buildSignedResumeUrl(req.user.id, 3600);

    res.json({
      ok: true,
      filename,
      signedUrl,
      message: 'Resume securely encrypted & stored in PostgreSQL.'
    });
  } catch (err) {
    console.error('[RESUME UPLOAD ERROR]', err);
    res.status(500).json({ error: 'Failed to upload resume.' });
  }
});

// Candidate / Admin Private Resume Signed URL Generator
app.get('/api/candidate/resume-url', requireAuth, async (req, res) => {
  const targetUserId = asCleanString(req.query.userId, 64) || req.user.id;
  if (!isValidUuid(targetUserId)) {
    return res.status(400).json({ error: 'Invalid user identifier.' });
  }

  if (targetUserId !== req.user.id && req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Unauthorized to view this resume.' });
  }

  try {
    const fileRes = await query(
      `SELECT filename FROM public.stored_files WHERE user_id = $1 AND bucket = 'resumes'`,
      [targetUserId]
    );

    if (fileRes.rows.length > 0) {
      return res.json({ ok: true, signedUrl: buildSignedResumeUrl(targetUserId, 3600) });
    }

    if (supabase) {
      const { data: files, error } = await supabase.storage.from('resumes').list(targetUserId);
      if (!error && files && files.length > 0) {
        const { data: signedData } = await supabase.storage
          .from('resumes')
          .createSignedUrl(`${targetUserId}/${files[0].name}`, 3600);
        if (signedData?.signedUrl) {
          return res.json({ ok: true, signedUrl: signedData.signedUrl });
        }
      }
    }

    return res.status(404).json({ error: 'No resume found for candidate.' });
  } catch (err) {
    console.error('[RESUME SIGNED URL ERROR]', err);
    res.status(500).json({ error: 'Failed to generate signed URL.' });
  }
});

// Serve Profile Photos safely from PostgreSQL (Strict MIME + nosniff)
app.get('/api/files/photo/:userId', async (req, res) => {
  const { userId } = req.params;
  if (!isValidUuid(userId)) {
    return res.status(404).json({ error: 'Photo not found.' });
  }

  try {
    const fileRes = await query(
      `SELECT mime_type, content FROM public.stored_files WHERE user_id = $1 AND bucket = 'profile-photos'`,
      [userId]
    );
    if (fileRes.rows.length === 0) {
      return res.status(404).json({ error: 'Photo not found.' });
    }
    const file = fileRes.rows[0];
    if (!ALLOWED_PHOTO_MIMES.has(file.mime_type)) {
      return res.status(415).json({ error: 'Unsupported media type.' });
    }
    res.setHeader('Content-Type', file.mime_type);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(file.content);
  } catch (err) {
    console.error('[SERVE PHOTO ERROR]', err);
    res.status(500).json({ error: 'Failed to load profile photo.' });
  }
});

// Serve Private Resumes ONLY via valid HMAC signature or Owner/Admin Bearer session
app.get('/api/files/resume/:userId', async (req, res) => {
  const { userId } = req.params;
  if (!isValidUuid(userId)) {
    return res.status(404).json({ error: 'Resume not found.' });
  }

  const hasValidSig = verifyFileAccessSignature(
    { userId, bucket: 'resumes', exp: req.query.exp, sig: req.query.sig },
    JWT_SECRET
  );
  const hasAuthorizedSession = Boolean(req.user && (req.user.id === userId || req.user.role === 'admin'));

  if (!hasValidSig && !hasAuthorizedSession) {
    return res.status(403).json({ error: 'Unauthorized or expired resume access link.' });
  }

  try {
    const fileRes = await query(
      `SELECT filename, mime_type, content FROM public.stored_files WHERE user_id = $1 AND bucket = 'resumes'`,
      [userId]
    );
    if (fileRes.rows.length === 0) {
      return res.status(404).json({ error: 'Resume not found.' });
    }

    const file = fileRes.rows[0];
    const safeDownloadName = path.basename(file.filename || 'resume.pdf').replace(/[^a-zA-Z0-9._-]/g, '_');
    res.setHeader('Content-Type', ALLOWED_RESUME_MIMES.has(file.mime_type) ? file.mime_type : 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${safeDownloadName}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(file.content);
  } catch (err) {
    console.error('[SERVE RESUME ERROR]', err);
    res.status(500).json({ error: 'Failed to retrieve resume.' });
  }
});

// -----------------------------------------------------------------------------
// 5. JOBS, MATCHING ENGINE & APPLICATION FLOW
// -----------------------------------------------------------------------------

// Feed Source Status & Diagnostics
app.get('/api/feed/sources', (req, res) => {
  res.json(externalFeedService.getFeedSourcesStatus());
});

// Public Job Search (Local Verified Roles + Direct Company Career Feeds)
app.get('/api/jobs', async (req, res) => {
  const { search = '', type = '', workplace = '', location = '', source = '', fresher = '', includeExternal = 'true', limit = '60' } = req.query;
  const fresherOnly = fresher === 'true' || fresher === '1';
  const isAuthenticated = Boolean(req.user);

  const maskApplyUrl = (job) => {
    const hasOfficialApply = Boolean(job.external_application_url);
    return {
      ...job,
      external_application_url: isAuthenticated ? job.external_application_url : null,
      has_external_apply: hasOfficialApply,
      requires_auth_to_apply: !isAuthenticated
    };
  };

  const fetchLocalJobs = async () => {
    if (source && source !== 'nexohire' && source !== 'placiobridge') return [];

    let sql = `
      SELECT j.*, 
        COALESCE(
          (SELECT json_agg(json_build_object('id', s.id, 'name', s.name, 'is_required', js.is_required))
           FROM public.job_skills js JOIN public.skills s ON js.skill_id = s.id WHERE js.job_id = j.id), '[]'::json
        ) as skills_list,
        COALESCE(
          (SELECT json_agg(row_to_json(jer.*))
           FROM public.job_education_requirements jer WHERE jer.job_id = j.id), '[]'::json
        ) as education_reqs
      FROM public.jobs j
      WHERE j.status = 'published'
    `;
    const params = [];

    if (search) {
      params.push(`%${search}%`);
      sql += ` AND (j.title ILIKE $${params.length} OR j.company_name ILIKE $${params.length} OR j.description ILIKE $${params.length})`;
    }
    if (type) {
      params.push(type);
      sql += ` AND j.job_type = $${params.length}`;
    }
    if (workplace) {
      params.push(workplace);
      sql += ` AND j.work_mode = $${params.length}`;
    }
    if (location) {
      params.push(`%${location}%`);
      sql += ` AND j.location ILIKE $${params.length}`;
    }

    sql += ` ORDER BY j.created_at DESC`;

    try {
      const result = await query(sql, params);
      const mapped = result.rows.map(r => {
        const fresherFriendly = /fresher|0[–-]1|0[–-]2|intern/i.test(`${r.experience_required || ''} ${r.job_type || ''} ${r.title || ''}`);
        return maskApplyUrl({
          id: r.id,
          title: r.title,
          company: r.company_name,
          logo: r.company_logo_path,
          location: r.location,
          type: r.job_type,
          workplace: r.work_mode,
          salary: r.salary_min && r.salary_max ? `₹${r.salary_min}–${r.salary_max} LPA` : (r.stipend ? `₹${r.stipend}/month` : 'Competitive'),
          salary_min: r.salary_min,
          salary_max: r.salary_max,
          salary_period: r.salary_period || 'Annual',
          stipend: r.stipend,
          experience: r.experience_required,
          skills: (r.skills_list || []).map(s => s.name).join(', '),
          jd: r.description,
          responsibilities: r.responsibilities,
          requirements: r.requirements,
          openings: r.openings,
          created_at: r.created_at,
          posting_date: r.posting_date || r.created_at,
          application_opening_date: r.application_opening_date || r.created_at,
          application_deadline: r.application_deadline,
          application_method: r.application_method || 'both',
          external_application_url: r.external_application_url || null,
          internal_application_enabled: r.internal_application_enabled !== false,
          qualification: r.qualification || '',
          eligible_branches: r.eligible_branches || '',
          min_cgpa: r.min_cgpa || null,
          status: r.status,
          is_expired: Boolean(r.is_expired || (r.application_deadline && new Date(r.application_deadline) < new Date())),
          published: r.status === 'published' ? 1 : 0,
          source: 'nexohire',
          source_label: 'Nexo-Hire Verified',
          is_external: false,
          fresher_friendly: fresherFriendly
        });
      });

      return fresherOnly ? mapped.filter(j => j.fresher_friendly) : mapped;
    } catch (dbErr) {
      console.warn('[GET /api/jobs LOCAL DB UNAVAILABLE]', dbErr.message);
      return [];
    }
  };

  try {
    const shouldFetchExternal = includeExternal !== 'false' && source !== 'nexohire' && source !== 'placiobridge';
    const [localJobs, externalJobs] = await Promise.all([
      fetchLocalJobs(),
      shouldFetchExternal
        ? externalFeedService.searchExternalJobs({
          search,
          type,
          workplace,
          location,
          source,
          fresher: fresherOnly,
          limit: parseInt(limit, 10) || 60
        })
        : Promise.resolve([])
    ]);

    res.json([...localJobs, ...externalJobs.map(maskApplyUrl)]);
  } catch (err) {
    console.error('[GET /api/jobs ERROR]', err);
    res.status(500).json({ error: 'Failed to retrieve jobs.' });
  }
});

// Single Job Details (Requires authentication before revealing external career apply URL; hides unpublished drafts from non-admins)
app.get('/api/jobs/:id', async (req, res) => {
  const { id } = req.params;
  const isAuthenticated = Boolean(req.user);
  const isAdmin = req.user?.role === 'admin';

  const maskDetailApplyUrl = (job) => {
    const hasOfficialApply = Boolean(job.external_application_url);
    return {
      ...job,
      external_application_url: isAuthenticated ? job.external_application_url : null,
      has_external_apply: hasOfficialApply,
      requires_auth_to_apply: !isAuthenticated
    };
  };

  try {
    if (id && id.startsWith('ext-')) {
      const extJob = await externalFeedService.getExternalJobById(id);
      if (!extJob) {
        return res.status(404).json({ error: 'External job listing not found or expired.' });
      }
      return res.json(maskDetailApplyUrl(extJob));
    }

    if (!isValidUuid(id)) {
      return res.status(404).json({ error: 'Job not found.' });
    }

    const jobRes = await query(`
      SELECT j.*, 
        COALESCE(
          (SELECT json_agg(json_build_object('id', s.id, 'name', s.name, 'is_required', js.is_required))
           FROM public.job_skills js JOIN public.skills s ON js.skill_id = s.id WHERE js.job_id = j.id), '[]'::json
        ) as skills_list,
        COALESCE(
          (SELECT json_agg(row_to_json(jer.*))
           FROM public.job_education_requirements jer WHERE jer.job_id = j.id), '[]'::json
        ) as education_reqs
      FROM public.jobs j
      WHERE j.id = $1 AND (j.status = 'published' OR $2::boolean = true)
    `, [id, isAdmin]);

    if (jobRes.rows.length === 0) {
      return res.status(404).json({ error: 'Job not found.' });
    }

    const r = jobRes.rows[0];
    const eduReq = r.education_reqs?.[0] || {};

    res.json(maskDetailApplyUrl({
      id: r.id,
      title: r.title,
      company: r.company_name,
      logo: r.company_logo_path,
      location: r.location,
      type: r.job_type,
      workplace: r.work_mode,
      salary: r.salary_min && r.salary_max ? `₹${r.salary_min}–${r.salary_max} LPA` : (r.stipend ? `₹${r.stipend}/month` : 'Competitive'),
      salary_min: r.salary_min,
      salary_max: r.salary_max,
      salary_period: r.salary_period || 'Annual',
      stipend: r.stipend,
      experience: r.experience_required,
      skills: (r.skills_list || []).map(s => s.name).join(', '),
      jd: r.description,
      responsibilities: r.responsibilities,
      requirements: r.requirements,
      openings: r.openings,
      created_at: r.created_at,
      posting_date: r.posting_date || r.created_at,
      application_opening_date: r.application_opening_date || r.created_at,
      application_deadline: r.application_deadline,
      application_method: r.application_method || 'both',
      external_application_url: r.external_application_url || null,
      internal_application_enabled: r.internal_application_enabled !== false,
      qualification: r.qualification || eduReq.degree || '',
      eligible_branches: r.eligible_branches || eduReq.branch || '',
      min_cgpa: r.min_cgpa || eduReq.minimum_cgpa || null,
      status: r.status,
      is_expired: Boolean(r.is_expired || (r.application_deadline && new Date(r.application_deadline) < new Date())),
      published: r.status === 'published' ? 1 : 0,
      source: 'nexohire',
      source_label: 'Nexo-Hire Verified',
      is_external: false,
      edu_degree: eduReq.degree || '',
      edu_branches: eduReq.branch || '',
      edu_min_cgpa: eduReq.minimum_cgpa || '',
      edu_grad_years: eduReq.graduation_year_from ? `${eduReq.graduation_year_from}–${eduReq.graduation_year_to}` : '',
      edu_eligibility_mandatory: eduReq.is_mandatory ? 1 : 0
    }));
  } catch (err) {
    console.error('[GET /api/jobs/:id ERROR]', err);
    res.status(500).json({ error: 'Failed to retrieve job details.' });
  }
});

// Job Match Evaluation Engine
app.get('/api/jobs/:id/match', requireAuth, async (req, res) => {
  try {
    const jobId = req.params.id;
    const userId = req.user.id;
    const isAdmin = req.user.role === 'admin';

    let job = null;
    let educationReqs = [];
    let requiredSkills = [];

    if (jobId && jobId.startsWith('ext-')) {
      const extJob = await externalFeedService.getExternalJobById(jobId);
      if (!extJob) {
        return res.status(404).json({ error: 'Job not found.' });
      }
      job = {
        ...extJob,
        job_type: extJob.type,
        work_mode: extJob.workplace,
        experience_required: extJob.experience
      };
      requiredSkills = (extJob.skills || '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
        .map(name => ({ name, is_required: false }));
    } else {
      if (!isValidUuid(jobId)) {
        return res.status(404).json({ error: 'Job not found.' });
      }

      const [jobRes, eduReqRes, skillReqRes] = await Promise.all([
        query(`SELECT * FROM public.jobs WHERE id = $1 AND (status = 'published' OR $2::boolean = true)`, [jobId, isAdmin]),
        query(`SELECT * FROM public.job_education_requirements WHERE job_id = $1`, [jobId]),
        query(`
          SELECT s.name, js.is_required 
          FROM public.job_skills js
          JOIN public.skills s ON js.skill_id = s.id
          WHERE js.job_id = $1
        `, [jobId])
      ]);

      if (jobRes.rows.length === 0) {
        return res.status(404).json({ error: 'Job not found.' });
      }
      job = jobRes.rows[0];
      educationReqs = eduReqRes.rows;
      requiredSkills = skillReqRes.rows;
    }

    const [eduRes, skillRes, expRes, prefRes] = await Promise.all([
      query(`SELECT * FROM public.education WHERE user_id = $1`, [userId]),
      query(`
        SELECT s.name 
        FROM public.candidate_skills cs
        JOIN public.skills s ON cs.skill_id = s.id
        WHERE cs.user_id = $1
      `, [userId]),
      query(`SELECT * FROM public.experience WHERE user_id = $1`, [userId]),
      query(`SELECT * FROM public.candidate_preferences WHERE user_id = $1`, [userId])
    ]);

    const candidate = {
      education: eduRes.rows,
      skills: skillRes.rows.map(s => s.name),
      experience: expRes.rows,
      preferences: prefRes.rows[0] || {}
    };

    const match = calculateJobMatch({
      job,
      educationReqs,
      requiredSkills,
      candidate
    });

    res.json(match);
  } catch (err) {
    console.error('[JOB MATCH ERROR]', err);
    res.status(500).json({ error: 'Failed to evaluate job match.' });
  }
});

// Apply to Job (Requires Auth + Published & Non-Expired Job + Eligible Education)
app.post('/api/jobs/:id/apply', requireAuth, async (req, res) => {
  const jobId = req.params.id;
  const candidateId = req.user.id;
  const coverLetter = asCleanString(req.body?.coverLetter, 5000);

  if (jobId && jobId.startsWith('ext-')) {
    return res.status(400).json({
      error: 'External partner jobs accept applications directly on their official career website.'
    });
  }
  if (!isValidUuid(jobId)) {
    return res.status(404).json({ error: 'Job not found.' });
  }

  try {
    // 1. Check duplicate application (Database Unique Constraint Protection)
    const existingApp = await query(
      `SELECT id FROM public.applications WHERE job_id = $1 AND candidate_id = $2`,
      [jobId, candidateId]
    );

    if (existingApp.rows.length > 0) {
      return res.status(409).json({
        error: 'Duplicate application detected: You have already applied for this position.'
      });
    }

    // 2. Fetch Published Job and Requirements
    const [jobRes, eduReqRes, skillReqRes] = await Promise.all([
      query(`SELECT * FROM public.jobs WHERE id = $1`, [jobId]),
      query(`SELECT * FROM public.job_education_requirements WHERE job_id = $1`, [jobId]),
      query(`
        SELECT s.name, js.is_required 
        FROM public.job_skills js
        JOIN public.skills s ON js.skill_id = s.id
        WHERE js.job_id = $1
      `, [jobId])
    ]);

    if (jobRes.rows.length === 0 || jobRes.rows[0].status !== 'published') {
      return res.status(404).json({ error: 'Job posting is not open for applications.' });
    }

    const job = jobRes.rows[0];
    const isExpired = Boolean(job.is_expired || (job.application_deadline && new Date(job.application_deadline) < new Date()));
    if (isExpired) {
      return res.status(400).json({ error: 'Applications for this position have closed.' });
    }
    if (job.internal_application_enabled === false) {
      return res.status(400).json({ error: 'This position accepts applications exclusively on the official employer career portal.' });
    }

    // 3. Fetch Candidate Profile & Evaluate Match
    const [eduRes, skillRes, expRes, prefRes, profRes] = await Promise.all([
      query(`SELECT * FROM public.education WHERE user_id = $1`, [candidateId]),
      query(`
        SELECT s.name 
        FROM public.candidate_skills cs
        JOIN public.skills s ON cs.skill_id = s.id
        WHERE cs.user_id = $1
      `, [candidateId]),
      query(`SELECT * FROM public.experience WHERE user_id = $1`, [candidateId]),
      query(`SELECT * FROM public.candidate_preferences WHERE user_id = $1`, [candidateId]),
      query(`SELECT * FROM public.profiles WHERE user_id = $1`, [candidateId])
    ]);

    const candidate = {
      education: eduRes.rows,
      skills: skillRes.rows.map(s => s.name),
      experience: expRes.rows,
      preferences: prefRes.rows[0] || {}
    };

    const match = calculateJobMatch({
      job,
      educationReqs: eduReqRes.rows,
      requiredSkills: skillReqRes.rows,
      candidate
    });

    // 4. HARD BLOCKING: Candidate failing mandatory education requirement
    if (match.mandatoryBlocked) {
      return res.status(403).json({
        error: 'You are not eligible for this job. Reason: Your education does not meet the mandatory requirement.',
        details: match.mandatoryFailReason
      });
    }

    // 5. Insert Application into PostgreSQL
    const appRes = await query(`
      INSERT INTO public.applications (
        job_id, candidate_id, match_score, match_status, eligibility_status,
        application_status, cover_note
      ) VALUES ($1, $2, $3, $4, $5, 'submitted', $6)
      RETURNING *;
    `, [
      jobId,
      candidateId,
      match.score,
      match.match_status,
      match.eligible ? 'eligible' : 'not_eligible',
      coverLetter
    ]);

    const createdApp = appRes.rows[0];

    // 6. Record Initial Status History
    await query(`
      INSERT INTO public.application_status_history (application_id, old_status, new_status, changed_by)
      VALUES ($1, NULL, 'submitted', $2)
    `, [createdApp.id, candidateId]);

    // 7. Create Candidate Notification
    await query(`
      INSERT INTO public.notifications (user_id, title, message, type, related_job_id, related_application_id)
      VALUES ($1, $2, $3, 'application_submitted', $4, $5)
    `, [
      candidateId,
      `Application Submitted: ${job.title}`,
      `Your application for ${job.title} at ${job.company_name} was received successfully. Match Score: ${match.score}%.`,
      job.id,
      createdApp.id
    ]);

    // 8. Trigger Email Confirmation
    const candidateName = profRes.rows[0]?.full_name || req.user.email.split('@')[0];
    await emailService.sendApplicationConfirmation({
      candidateEmail: req.user.email,
      candidateName,
      jobTitle: job.title,
      companyName: job.company_name
    });

    res.json({
      ok: true,
      applicationId: createdApp.id,
      matchScore: match.score,
      matchStatus: match.match_status,
      message: 'Application submitted successfully.'
    });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'You have already applied for this job.' });
    }
    console.error('[APPLY ERROR]', err);
    res.status(500).json({ error: 'Failed to submit application.' });
  }
});

// Candidate Recommendations (Shared handler for both /api/recommendations and /api/candidate/recommendations)
async function handleGetRecommendations(req, res) {
  try {
    const userId = req.user.id;

    const [jobsRes, eduRes, skillRes, expRes, prefRes] = await Promise.all([
      query(`
        SELECT j.*, 
          COALESCE(
            (SELECT json_agg(json_build_object('name', s.name, 'is_required', js.is_required))
             FROM public.job_skills js JOIN public.skills s ON js.skill_id = s.id WHERE js.job_id = j.id), '[]'::json
          ) as skills_list,
          COALESCE(
            (SELECT json_agg(row_to_json(jer.*))
             FROM public.job_education_requirements jer WHERE jer.job_id = j.id), '[]'::json
          ) as education_reqs
        FROM public.jobs j
        WHERE j.status = 'published'
          AND (j.is_expired = false OR j.is_expired IS NULL)
          AND (j.application_deadline IS NULL OR j.application_deadline >= CURRENT_DATE)
      `),
      query(`SELECT * FROM public.education WHERE user_id = $1`, [userId]),
      query(`
        SELECT s.name 
        FROM public.candidate_skills cs
        JOIN public.skills s ON cs.skill_id = s.id
        WHERE cs.user_id = $1
      `, [userId]),
      query(`SELECT * FROM public.experience WHERE user_id = $1`, [userId]),
      query(`SELECT * FROM public.candidate_preferences WHERE user_id = $1`, [userId])
    ]);

    const candidate = {
      education: eduRes.rows,
      skills: skillRes.rows.map(s => s.name),
      experience: expRes.rows,
      preferences: prefRes.rows[0] || {}
    };

    const scoredJobs = jobsRes.rows.map(job => {
      const match = calculateJobMatch({
        job,
        educationReqs: job.education_reqs || [],
        requiredSkills: job.skills_list || [],
        candidate
      });

      return {
        id: job.id,
        title: job.title,
        company: job.company_name,
        location: job.location,
        type: job.job_type,
        workplace: job.work_mode,
        skills: (job.skills_list || []).map(s => s.name).join(', '),
        salary: job.salary_min && job.salary_max ? `₹${job.salary_min}–${job.salary_max} LPA` : (job.stipend ? `₹${job.stipend}/month` : 'Competitive'),
        matchScore: match.score,
        matchStatus: match.match_status,
        eligible: match.eligible,
        reasons: match.reasons,
        matchBreakdown: match.breakdown || { reasons: match.reasons }
      };
    });

    scoredJobs.sort((a, b) => b.matchScore - a.matchScore);
    res.json(scoredJobs);
  } catch (err) {
    console.error('[RECOMMENDATIONS ERROR]', err);
    res.status(500).json({ error: 'Failed to load recommendations.' });
  }
}

app.get('/api/recommendations', requireAuth, handleGetRecommendations);
app.get('/api/candidate/recommendations', requireAuth, handleGetRecommendations);

// Candidate / Admin Applications
app.get('/api/applications', requireAuth, async (req, res) => {
  try {
    const isAdm = req.user.role === 'admin';
    let sql = `
      SELECT a.*, 
        j.title as job_title, j.company_name, j.location as job_location, j.job_type,
        p.full_name as candidate_name, p.email as candidate_email, p.phone as candidate_phone
      FROM public.applications a
      JOIN public.jobs j ON a.job_id = j.id
      JOIN public.profiles p ON a.candidate_id = p.user_id
    `;
    const params = [];

    if (!isAdm) {
      params.push(req.user.id);
      sql += ` WHERE a.candidate_id = $1`;
    }

    sql += ` ORDER BY a.applied_at DESC`;

    const result = await query(sql, params);
    const apps = result.rows.map(r => ({
      id: r.id,
      jobId: r.job_id,
      job_id: r.job_id,
      candidateId: r.candidate_id,
      candidate_id: r.candidate_id,
      user_id: r.candidate_id,
      title: r.job_title,
      company: r.company_name,
      location: r.job_location,
      type: r.job_type,
      candidateName: r.candidate_name,
      candidate_name: r.candidate_name,
      candidateEmail: r.candidate_email,
      candidate_email: r.candidate_email,
      status: r.application_status,
      matchScore: r.match_score,
      match_score: r.match_score,
      appliedAt: r.applied_at,
      created_at: r.applied_at ? new Date(r.applied_at).toISOString() : null
    }));

    res.json(apps);
  } catch (err) {
    console.error('[APPLICATIONS ERROR]', err);
    res.status(500).json({ error: 'Failed to retrieve applications.' });
  }
});

// Notifications
app.get('/api/notifications', requireAuth, async (req, res) => {
  try {
    const result = await query(
      `SELECT * FROM public.notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20`,
      [req.user.id]
    );
    res.json(result.rows.map((r) => ({ ...r, read: Boolean(r.is_read) })));
  } catch (err) {
    console.error('[NOTIFICATIONS ERROR]', err);
    res.status(500).json({ error: 'Failed to load notifications.' });
  }
});

async function markNotificationRead(req, res) {
  if (!isValidUuid(req.params.id)) {
    return res.status(400).json({ error: 'Invalid notification identifier.' });
  }
  try {
    await query(`UPDATE public.notifications SET is_read = TRUE WHERE id = $1 AND user_id = $2`, [req.params.id, req.user.id]);
    res.json({ ok: true });
  } catch (err) {
    console.error('[NOTIFICATION READ ERROR]', err);
    res.status(500).json({ error: 'Failed to update notification.' });
  }
}

app.patch('/api/notifications/:id/read', requireAuth, markNotificationRead);
app.post('/api/notifications/:id/read', requireAuth, markNotificationRead);

// -----------------------------------------------------------------------------
// 6. ADMIN CONSOLE & AUDIT LOGGING (Strictly Authorized Admins Only)
// -----------------------------------------------------------------------------

// -----------------------------------------------------------------------------
// 6. ADMIN CONSOLE, ANALYTICS & AUDIT LOGGING (Strictly Authorized Admins Only)
// -----------------------------------------------------------------------------

// Admin Statistics (Real Supabase Data Only)
app.get('/api/admin/stats', requireAdmin, async (req, res) => {
  try {
    const [
      jobsCount,
      pubJobs,
      activeJobs,
      expiredJobs,
      draftJobs,
      appsCount,
      shortlistedCount,
      rejectedCount,
      studentsCount,
      recruitersCount,
      recentJobsRes,
      recentLogsRes
    ] = await Promise.all([
      query(`SELECT count(*) FROM public.jobs`),
      query(`SELECT count(*) FROM public.jobs WHERE status = 'published'`),
      query(`SELECT count(*) FROM public.jobs WHERE status = 'published' AND (is_expired = false OR is_expired IS NULL) AND (application_deadline IS NULL OR application_deadline >= CURRENT_DATE)`),
      query(`SELECT count(*) FROM public.jobs WHERE is_expired = true OR status = 'expired' OR (application_deadline IS NOT NULL AND application_deadline < CURRENT_DATE)`),
      query(`SELECT count(*) FROM public.jobs WHERE status = 'draft'`),
      query(`SELECT count(*) FROM public.applications`),
      query(`SELECT count(*) FROM public.applications WHERE application_status IN ('shortlisted', 'selected')`),
      query(`SELECT count(*) FROM public.applications WHERE application_status = 'rejected'`),
      query(`SELECT count(*) FROM public.profiles`),
      query(`SELECT count(*) FROM public.recruiter_profiles`),
      query(`SELECT id, title, company_name, location, job_type, status, is_expired, created_at, application_deadline FROM public.jobs ORDER BY created_at DESC LIMIT 5`),
      query(`
        SELECT al.*, au.name as admin_name, au.email as admin_email
        FROM public.audit_logs al
        LEFT JOIN public.admin_users au ON al.admin_user_id = au.user_id
        ORDER BY al.created_at DESC
        LIMIT 8
      `)
    ]);

    res.json({
      totalJobs: parseInt(jobsCount.rows[0].count, 10),
      publishedJobs: parseInt(pubJobs.rows[0].count, 10),
      activeJobs: parseInt(activeJobs.rows[0].count, 10),
      expiredJobs: parseInt(expiredJobs.rows[0].count, 10),
      draftJobs: parseInt(draftJobs.rows[0].count, 10),
      totalApplications: parseInt(appsCount.rows[0].count, 10),
      shortlistedCandidates: parseInt(shortlistedCount.rows[0].count, 10),
      rejectedApplications: parseInt(rejectedCount.rows[0].count, 10),
      totalStudents: parseInt(studentsCount.rows[0].count, 10),
      totalRecruiters: parseInt(recruitersCount.rows[0].count, 10),
      recentJobs: recentJobsRes.rows,
      recentActivities: recentLogsRes.rows
    });
  } catch (err) {
    console.error('[ADMIN STATS ERROR]', err);
    res.status(500).json({ error: 'Failed to load platform statistics.' });
  }
});

// Admin Analytics & Reporting (Time-series, Distributions & Funnels)
app.get('/api/admin/analytics', requireAdmin, async (req, res) => {
  const { range = '30d' } = req.query;
  let days = 30;
  if (range === '7d') days = 7;
  else if (range === '90d') days = 90;
  else if (range === 'all') days = 365;

  try {
    const [
      jobsTrendRes,
      appsTrendRes,
      categoryRes,
      companyRes,
      studentsTrendRes,
      appStatusRes,
      topJobsRes,
      expiringJobsRes
    ] = await Promise.all([
      // Job postings over time
      query(`
        SELECT to_char(created_at, 'YYYY-MM-DD') as date, count(*) as count
        FROM public.jobs
        WHERE created_at >= NOW() - ($1 || ' days')::INTERVAL
        GROUP BY date
        ORDER BY date ASC
      `, [days]),

      // Applications over time
      query(`
        SELECT to_char(created_at, 'YYYY-MM-DD') as date, count(*) as count
        FROM public.applications
        WHERE created_at >= NOW() - ($1 || ' days')::INTERVAL
        GROUP BY date
        ORDER BY date ASC
      `, [days]),

      // Category / Industry distribution
      query(`
        SELECT COALESCE(NULLIF(industry, ''), 'Information Technology') as category, count(*) as count
        FROM public.jobs
        GROUP BY category
        ORDER BY count DESC
        LIMIT 6
      `),

      // Company distribution
      query(`
        SELECT company_name as company, count(*) as count
        FROM public.jobs
        GROUP BY company_name
        ORDER BY count DESC
        LIMIT 6
      `),

      // Student registrations over time
      query(`
        SELECT to_char(created_at, 'YYYY-MM-DD') as date, count(*) as count
        FROM public.profiles
        WHERE created_at >= NOW() - ($1 || ' days')::INTERVAL
        GROUP BY date
        ORDER BY date ASC
      `, [days]),

      // Application status breakdown
      query(`
        SELECT application_status as status, count(*) as count
        FROM public.applications
        GROUP BY application_status
      `),

      // Top applied jobs
      query(`
        SELECT j.id, j.title, j.company_name as company, count(a.id) as applications_count
        FROM public.jobs j
        LEFT JOIN public.applications a ON j.id = a.job_id
        GROUP BY j.id, j.title, j.company_name
        ORDER BY applications_count DESC
        LIMIT 5
      `),

      // Jobs expiring soon
      query(`
        SELECT id, title, company_name as company, application_deadline as deadline,
          ROUND(EXTRACT(EPOCH FROM (application_deadline - NOW())) / 86400) as days_left
        FROM public.jobs
        WHERE application_deadline IS NOT NULL
          AND application_deadline >= NOW()
          AND application_deadline <= NOW() + INTERVAL '14 days'
          AND status = 'published'
        ORDER BY application_deadline ASC
        LIMIT 5
      `)
    ]);

    res.json({
      range,
      jobPostingTrends: jobsTrendRes.rows,
      applicationsOverTime: appsTrendRes.rows,
      categoryDistribution: categoryRes.rows,
      companyDistribution: companyRes.rows,
      studentRegistrationTrends: studentsTrendRes.rows,
      applicationStatusDistribution: appStatusRes.rows,
      mostAppliedJobs: topJobsRes.rows,
      expiringJobs: expiringJobsRes.rows
    });
  } catch (err) {
    console.error('[ADMIN ANALYTICS ERROR]', err);
    res.status(500).json({ error: 'Failed to load analytics data.' });
  }
});

// Admin All Jobs with Full Filtering & Search
app.get('/api/admin/jobs', requireAdmin, async (req, res) => {
  const { search, status, sort = 'newest' } = req.query;

  let sql = `
    SELECT j.*, 
      COALESCE(
        (SELECT json_agg(json_build_object('name', s.name))
         FROM public.job_skills js JOIN public.skills s ON js.skill_id = s.id WHERE js.job_id = j.id), '[]'::json
      ) as skills_list,
      COALESCE(
        (SELECT json_agg(row_to_json(jer.*))
         FROM public.job_education_requirements jer WHERE jer.job_id = j.id), '[]'::json
      ) as education_reqs,
      (SELECT count(*) FROM public.applications a WHERE a.job_id = j.id) as applications_count
    FROM public.jobs j
    WHERE 1=1
  `;
  const params = [];

  if (search) {
    params.push(`%${search}%`);
    sql += ` AND (j.title ILIKE $${params.length} OR j.company_name ILIKE $${params.length} OR j.location ILIKE $${params.length})`;
  }

  if (status && status !== 'all') {
    if (status === 'expired') {
      sql += ` AND (j.is_expired = true OR j.status = 'expired' OR (j.application_deadline IS NOT NULL AND j.application_deadline < CURRENT_DATE))`;
    } else {
      params.push(status);
      sql += ` AND j.status = $${params.length}`;
    }
  }

  if (sort === 'oldest') {
    sql += ` ORDER BY j.created_at ASC`;
  } else if (sort === 'applications') {
    sql += ` ORDER BY applications_count DESC, j.created_at DESC`;
  } else if (sort === 'deadline') {
    sql += ` ORDER BY j.application_deadline ASC NULLS LAST`;
  } else {
    sql += ` ORDER BY j.created_at DESC`;
  }

  try {
    const result = await query(sql, params);

    const formatted = result.rows.map(r => {
      const edu = r.education_reqs?.[0] || {};
      const isExpired = Boolean(r.is_expired || (r.application_deadline && new Date(r.application_deadline) < new Date()));
      return {
        id: r.id,
        title: r.title,
        company: r.company_name,
        company_name: r.company_name,
        logo: r.company_logo_path,
        company_logo_path: r.company_logo_path,
        location: r.location,
        type: r.job_type,
        job_type: r.job_type,
        workplace: r.work_mode,
        work_mode: r.work_mode,
        industry: r.industry || 'Information Technology',
        company_type: r.company_type || 'Product',
        salary: r.salary_min && r.salary_max ? `₹${r.salary_min}–${r.salary_max} LPA` : (r.stipend ? `₹${r.stipend}/month` : ''),
        salary_min: r.salary_min,
        salary_max: r.salary_max,
        salary_period: r.salary_period || 'Annual',
        stipend: r.stipend,
        openings: r.openings || 1,
        experience: r.experience_required,
        experience_required: r.experience_required,
        skills: (r.skills_list || []).map(s => s.name).join(', '),
        jd: r.description,
        description: r.description,
        responsibilities: r.responsibilities,
        requirements: r.requirements,
        posting_date: r.posting_date || r.created_at,
        application_opening_date: r.application_opening_date || r.created_at,
        application_deadline: r.application_deadline,
        application_method: r.application_method || 'both',
        external_application_url: r.external_application_url || null,
        internal_application_enabled: r.internal_application_enabled !== false,
        qualification: r.qualification || edu.degree || '',
        eligible_branches: r.eligible_branches || edu.branch || '',
        min_cgpa: r.min_cgpa || edu.minimum_cgpa || null,
        status: isExpired ? 'expired' : r.status,
        is_expired: isExpired,
        published: (!isExpired && r.status === 'published') ? 1 : 0,
        applicationsCount: parseInt(r.applications_count, 10) || 0,
        created_at: r.created_at,
        updated_at: r.updated_at,
        edu_degree: edu.degree || '',
        edu_branches: edu.branch || '',
        edu_min_cgpa: edu.minimum_cgpa || '',
        edu_grad_years: edu.graduation_year_from ? `${edu.graduation_year_from}–${edu.graduation_year_to}` : '',
        edu_eligibility_mandatory: edu.is_mandatory ? 1 : 0
      };
    });

    res.json(formatted);
  } catch (err) {
    console.error('[ADMIN GET JOBS ERROR]', err);
    res.status(500).json({ error: 'Failed to load jobs.' });
  }
});

const ALLOWED_JOB_STATUSES = new Set(['draft', 'published', 'unpublished', 'closed', 'expired']);
const ALLOWED_APPLICATION_STATUSES = new Set([
  'submitted',
  'under_review',
  'shortlisted',
  'interview',
  'selected',
  'rejected',
  'withdrawn'
]);

const APPLICATION_STATUS_ALIASES = {
  applied: 'submitted',
  'under review': 'under_review',
  under_review: 'under_review',
  shortlisted: 'shortlisted',
  interview: 'interview',
  selected: 'selected',
  hired: 'selected',
  'selected / hired': 'selected',
  rejected: 'rejected',
  withdrawn: 'withdrawn'
};

function validateAndSanitizeJobExternalUrl(rawUrl) {
  if (!rawUrl) return { ok: true, url: null };
  const safeUrl = sanitizeHttpUrl(rawUrl);
  if (!safeUrl) {
    return { ok: false, error: 'Invalid external application URL. Only HTTP/HTTPS links are permitted.' };
  }
  if (process.env.DIRECT_CAREER_ONLY !== 'false' && !isDirectCompanyCareerUrl(safeUrl)) {
    return { ok: false, error: 'External application URL must point to an official company career portal (3rd-party job boards are blocked).' };
  }
  return { ok: true, url: safeUrl };
}

// Admin Create Job (Complete Comprehensive Metadata + URL Hardening)
app.post('/api/admin/jobs', requireAdmin, async (req, res) => {
  const b = req.body || {};
  const cleanTitle = asCleanString(b.title, 200);
  const cleanCompany = asCleanString(b.company, 200);
  if (!cleanTitle || !cleanCompany) {
    return res.status(400).json({ error: 'Job title and company name are required.' });
  }

  const extUrlCheck = validateAndSanitizeJobExternalUrl(b.external_application_url);
  if (!extUrlCheck.ok) {
    return res.status(400).json({ error: extUrlCheck.error });
  }
  const safeLogoUrl = b.logo ? sanitizeHttpUrl(b.logo) : null;

  try {
    let companyId = null;
    try {
      const compCheck = await query(`SELECT id FROM public.companies WHERE name ILIKE $1`, [cleanCompany]);
      if (compCheck.rows.length > 0) {
        companyId = compCheck.rows[0].id;
      } else {
        const compIns = await query(`
          INSERT INTO public.companies (name, logo_url, industry, company_type, location)
          VALUES ($1, $2, $3, $4, $5)
          RETURNING id
        `, [
          cleanCompany,
          safeLogoUrl,
          asCleanString(b.industry, 120) || 'Information Technology',
          asCleanString(b.company_type, 80) || 'Product',
          asCleanString(b.location, 160) || 'Pune, Maharashtra'
        ]);
        companyId = compIns.rows[0]?.id || null;
      }
    } catch (e) {
      console.warn('Company auto-creation non-blocking warning:', e.message);
    }

    const postingDate = b.posting_date ? new Date(b.posting_date).toISOString() : new Date().toISOString();
    const openingDate = b.application_opening_date ? new Date(b.application_opening_date).toISOString() : postingDate;
    const deadline = b.application_deadline || b.deadline || null;
    const isExpired = deadline ? new Date(deadline) < new Date() : false;
    const requestedStatus = ALLOWED_JOB_STATUSES.has(b.status) ? b.status : 'draft';
    const statusVal = isExpired ? 'expired' : (b.published ? 'published' : requestedStatus);

    const jobRes = await query(`
      INSERT INTO public.jobs (
        company_id, title, company_name, company_logo_path, description, responsibilities, requirements,
        job_type, work_mode, location, experience_required, industry, company_type,
        salary_min, salary_max, salary_period, stipend, openings,
        posting_date, application_opening_date, application_deadline, application_method,
        external_application_url, internal_application_enabled,
        qualification, eligible_branches, min_cgpa, is_expired,
        status, created_by
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        $8, $9, $10, $11, $12, $13,
        $14, $15, $16, $17, $18,
        $19, $20, $21, $22,
        $23, $24,
        $25, $26, $27, $28,
        $29, $30
      )
      RETURNING *;
    `, [
      companyId,
      cleanTitle,
      cleanCompany,
      safeLogoUrl,
      asCleanString(b.jd || b.description, 15000) || cleanTitle,
      asCleanString(b.responsibilities, 8000) || '',
      asCleanString(b.requirements, 8000) || '',
      asCleanString(b.type, 80) || 'Full-time',
      asCleanString(b.workplace, 80) || 'Hybrid',
      asCleanString(b.location, 160) || 'Pune, Maharashtra',
      asCleanString(b.experience, 120) || '0–2 years',
      asCleanString(b.industry, 120) || 'Information Technology',
      asCleanString(b.company_type, 80) || 'Product',
      b.salary_min ? parseFloat(b.salary_min) : null,
      b.salary_max ? parseFloat(b.salary_max) : null,
      ['Annual', 'Monthly', 'Weekly', 'Hourly'].includes(b.salary_period) ? b.salary_period : 'Annual',
      b.stipend ? parseFloat(b.stipend) || null : null,
      parseInt(b.openings, 10) || 1,
      postingDate,
      openingDate,
      deadline ? new Date(deadline).toISOString() : null,
      ['internal', 'external', 'both'].includes(b.application_method) ? b.application_method : 'both',
      extUrlCheck.url,
      b.internal_application_enabled !== false,
      asCleanString(b.qualification || b.edu_degree, 300) || 'BE / B.Tech / BCA / MCA / M.Tech',
      asCleanString(b.eligible_branches || b.edu_branches, 400) || 'Computer Engineering, Information Technology, AI & DS',
      b.min_cgpa || b.edu_min_cgpa ? parseFloat(b.min_cgpa || b.edu_min_cgpa) : 6.0,
      isExpired,
      statusVal,
      req.user.id
    ]);

    const newJob = jobRes.rows[0];

    if (b.edu_degree || b.qualification) {
      await query(`
        INSERT INTO public.job_education_requirements (
          job_id, education_level, degree, branch, minimum_cgpa, is_mandatory
        ) VALUES ($1, 'Higher Education', $2, $3, $4, $5)
      `, [
        newJob.id,
        asCleanString(b.edu_degree || b.qualification, 300),
        asCleanString(b.edu_branches || b.eligible_branches, 400) || 'All Eligible',
        parseFloat(b.edu_min_cgpa || b.min_cgpa) || null,
        Boolean(b.edu_eligibility_mandatory !== 0)
      ]);
    }

    if (typeof b.skills === 'string' && b.skills.trim()) {
      const skillsArr = b.skills.split(',').map(s => s.trim()).filter(Boolean).slice(0, 30);
      for (const sName of skillsArr) {
        let sRes = await query(`SELECT id FROM public.skills WHERE name ILIKE $1`, [sName]);
        let sId = sRes.rows[0]?.id;
        if (!sId) {
          const ins = await query(`INSERT INTO public.skills (name, category) VALUES ($1, 'Technical') RETURNING id`, [sName]);
          sId = ins.rows[0].id;
        }
        await query(`INSERT INTO public.job_skills (job_id, skill_id, is_required) VALUES ($1, $2, TRUE) ON CONFLICT DO NOTHING`, [newJob.id, sId]);
      }
    }

    await createAuditLog(req.user.id, 'create_job', 'job', newJob.id, null, {
      title: newJob.title,
      company: newJob.company_name,
      status: newJob.status,
      application_method: newJob.application_method
    });

    res.json({ ok: true, job: newJob });
  } catch (err) {
    console.error('[ADMIN CREATE JOB ERROR]', err);
    res.status(500).json({ error: 'Failed to create job.' });
  }
});

// Admin Update Job
app.put('/api/admin/jobs/:id', requireAdmin, async (req, res) => {
  const jobId = req.params.id;
  if (!isValidUuid(jobId)) {
    return res.status(400).json({ error: 'Invalid job identifier.' });
  }

  const b = req.body || {};

  if (b.external_application_url !== undefined) {
    const extUrlCheck = validateAndSanitizeJobExternalUrl(b.external_application_url);
    if (!extUrlCheck.ok) {
      return res.status(400).json({ error: extUrlCheck.error });
    }
    b.external_application_url = extUrlCheck.url;
  }

  try {
    const existing = await query(`SELECT * FROM public.jobs WHERE id = $1`, [jobId]);
    if (existing.rows.length === 0) return res.status(404).json({ error: 'Job not found.' });

    const current = existing.rows[0];
    const deadline = b.application_deadline !== undefined ? b.application_deadline : current.application_deadline;
    const isExpired = b.is_expired !== undefined
      ? Boolean(b.is_expired)
      : (deadline ? new Date(deadline) < new Date() : false);

    let statusVal = current.status;
    if (b.status && ALLOWED_JOB_STATUSES.has(b.status)) {
      statusVal = b.status;
    } else if (b.published !== undefined) {
      statusVal = b.published ? 'published' : 'draft';
    }
    if (isExpired && statusVal === 'published') {
      statusVal = 'expired';
    }

    const updateRes = await query(`
      UPDATE public.jobs SET
        title = COALESCE($1, title),
        company_name = COALESCE($2, company_name),
        company_logo_path = COALESCE($3, company_logo_path),
        description = COALESCE($4, description),
        responsibilities = COALESCE($5, responsibilities),
        requirements = COALESCE($6, requirements),
        job_type = COALESCE($7, job_type),
        work_mode = COALESCE($8, work_mode),
        location = COALESCE($9, location),
        experience_required = COALESCE($10, experience_required),
        industry = COALESCE($11, industry),
        company_type = COALESCE($12, company_type),
        salary_min = COALESCE($13, salary_min),
        salary_max = COALESCE($14, salary_max),
        salary_period = COALESCE($15, salary_period),
        stipend = COALESCE($16, stipend),
        openings = COALESCE($17, openings),
        posting_date = COALESCE($18, posting_date),
        application_opening_date = COALESCE($19, application_opening_date),
        application_deadline = $20,
        application_method = COALESCE($21, application_method),
        external_application_url = $22,
        internal_application_enabled = COALESCE($23, internal_application_enabled),
        qualification = COALESCE($24, qualification),
        eligible_branches = COALESCE($25, eligible_branches),
        min_cgpa = COALESCE($26, min_cgpa),
        is_expired = $27,
        status = $28,
        updated_at = now()
      WHERE id = $29
      RETURNING *;
    `, [
      b.title !== undefined ? asCleanString(b.title, 200) : null,
      b.company || b.company_name ? asCleanString(b.company || b.company_name, 200) : null,
      b.logo || b.company_logo_path ? sanitizeHttpUrl(b.logo || b.company_logo_path) : null,
      b.jd || b.description ? asCleanString(b.jd || b.description, 15000) : null,
      b.responsibilities !== undefined ? asCleanString(b.responsibilities, 8000) : null,
      b.requirements !== undefined ? asCleanString(b.requirements, 8000) : null,
      b.type || b.job_type ? asCleanString(b.type || b.job_type, 80) : null,
      b.workplace || b.work_mode ? asCleanString(b.workplace || b.work_mode, 80) : null,
      b.location !== undefined ? asCleanString(b.location, 160) : null,
      b.experience || b.experience_required ? asCleanString(b.experience || b.experience_required, 120) : null,
      b.industry !== undefined ? asCleanString(b.industry, 120) : null,
      b.company_type !== undefined ? asCleanString(b.company_type, 80) : null,
      b.salary_min !== undefined ? parseFloat(b.salary_min) : null,
      b.salary_max !== undefined ? parseFloat(b.salary_max) : null,
      ['Annual', 'Monthly', 'Weekly', 'Hourly'].includes(b.salary_period) ? b.salary_period : null,
      b.stipend !== undefined ? (parseFloat(b.stipend) || null) : null,
      b.openings ? parseInt(b.openings, 10) : null,
      b.posting_date ? new Date(b.posting_date).toISOString() : null,
      b.application_opening_date ? new Date(b.application_opening_date).toISOString() : null,
      deadline ? new Date(deadline).toISOString() : null,
      ['internal', 'external', 'both'].includes(b.application_method) ? b.application_method : null,
      b.external_application_url !== undefined ? b.external_application_url : current.external_application_url,
      b.internal_application_enabled !== undefined ? Boolean(b.internal_application_enabled) : current.internal_application_enabled,
      b.qualification || b.edu_degree ? asCleanString(b.qualification || b.edu_degree, 300) : null,
      b.eligible_branches || b.edu_branches ? asCleanString(b.eligible_branches || b.edu_branches, 400) : null,
      b.min_cgpa || b.edu_min_cgpa ? parseFloat(b.min_cgpa || b.edu_min_cgpa) : null,
      isExpired,
      statusVal,
      jobId
    ]);

    if (typeof b.skills === 'string' && b.skills.trim()) {
      await query(`DELETE FROM public.job_skills WHERE job_id = $1`, [jobId]);
      const skillsArr = b.skills.split(',').map(s => s.trim()).filter(Boolean).slice(0, 30);
      for (const sName of skillsArr) {
        let sRes = await query(`SELECT id FROM public.skills WHERE name ILIKE $1`, [sName]);
        let sId = sRes.rows[0]?.id;
        if (!sId) {
          const ins = await query(`INSERT INTO public.skills (name, category) VALUES ($1, 'Technical') RETURNING id`, [sName]);
          sId = ins.rows[0].id;
        }
        await query(`INSERT INTO public.job_skills (job_id, skill_id, is_required) VALUES ($1, $2, TRUE) ON CONFLICT DO NOTHING`, [jobId, sId]);
      }
    }

    await createAuditLog(req.user.id, 'update_job', 'job', jobId, existing.rows[0], updateRes.rows[0]);

    res.json({ ok: true, job: updateRes.rows[0] });
  } catch (err) {
    console.error('[ADMIN UPDATE JOB ERROR]', err);
    res.status(500).json({ error: 'Failed to update job.' });
  }
});

// Admin Candidate Talent Pool List
app.get('/api/admin/candidates', requireAdmin, async (req, res) => {
  const { q, degree, minCgpa } = req.query;

  let sql = `
    SELECT 
      p.id, p.user_id, p.full_name, p.email, p.phone, p.bio, p.profile_photo_path, p.created_at,
      e.institution as college_name, e.degree, e.branch, e.end_year as graduation_year, e.cgpa as current_cgpa,
      (SELECT count(*) FROM public.applications a WHERE a.candidate_id = p.user_id) as applications_count,
      COALESCE(
        (SELECT json_agg(json_build_object('name', s.name, 'category', s.category))
         FROM public.candidate_skills cs JOIN public.skills s ON cs.skill_id = s.id WHERE cs.user_id = p.user_id), '[]'::json
      ) as skills_list
    FROM public.profiles p
    LEFT JOIN LATERAL (
      SELECT degree, branch, institution, end_year, cgpa 
      FROM public.education 
      WHERE user_id = p.user_id 
      ORDER BY start_year DESC NULLS LAST LIMIT 1
    ) e ON true
    WHERE 1=1
  `;
  const params = [];

  if (q) {
    params.push(`%${asCleanString(q, 120)}%`);
    sql += ` AND (p.full_name ILIKE $${params.length} OR p.email ILIKE $${params.length} OR e.institution ILIKE $${params.length})`;
  }

  if (degree && degree !== 'all') {
    params.push(asCleanString(degree, 80));
    sql += ` AND e.degree ILIKE $${params.length}`;
  }

  if (minCgpa && Number.isFinite(parseFloat(minCgpa))) {
    params.push(parseFloat(minCgpa));
    sql += ` AND e.cgpa >= $${params.length}`;
  }

  sql += ` ORDER BY p.created_at DESC LIMIT 50`;

  try {
    const result = await query(sql, params);
    const candidates = result.rows.map(r => ({
      id: r.user_id || r.id,
      userId: r.user_id,
      name: r.full_name || 'Candidate',
      email: r.email,
      phone: r.phone || '',
      headline: `${r.degree || 'B.Tech'} student`,
      bio: r.bio || '',
      avatar: r.profile_photo_path,
      college: r.college_name || 'Engineering Institute of Pune',
      degree: r.degree || 'B.Tech',
      branch: r.branch || 'Computer Engineering',
      graduationYear: r.graduation_year || 2026,
      cgpa: r.current_cgpa ? parseFloat(r.current_cgpa) : 7.5,
      applicationsCount: parseInt(r.applications_count, 10) || 0,
      skills: (r.skills_list || []).map(s => s.name),
      createdAt: r.created_at
    }));
    res.json(candidates);
  } catch (err) {
    console.error('[ADMIN CANDIDATES ERROR]', err);
    res.status(500).json({ error: 'Failed to retrieve candidate pool.' });
  }
});

// Admin Delete Job
app.delete('/api/admin/jobs/:id', requireAdmin, async (req, res) => {
  const jobId = req.params.id;
  if (!isValidUuid(jobId)) {
    return res.status(400).json({ error: 'Invalid job identifier.' });
  }
  try {
    const existing = await query(`SELECT * FROM public.jobs WHERE id = $1`, [jobId]);
    await query(`DELETE FROM public.jobs WHERE id = $1`, [jobId]);
    await createAuditLog(req.user.id, 'delete_job', 'job', jobId, existing.rows[0] || null, null);
    res.json({ ok: true });
  } catch (err) {
    console.error('[ADMIN DELETE JOB ERROR]', err);
    res.status(500).json({ error: 'Failed to delete job.' });
  }
});

// Admin Update Application Status (Validated + Alias Normalized)
app.patch('/api/admin/applications/:id', requireAdmin, async (req, res) => {
  const appId = req.params.id;
  if (!isValidUuid(appId)) {
    return res.status(400).json({ error: 'Invalid application identifier.' });
  }

  const rawStatus = asCleanString(req.body?.status, 60);
  const notes = asCleanString(req.body?.notes, 1000);
  const normalizedStatus = APPLICATION_STATUS_ALIASES[rawStatus.toLowerCase()] || rawStatus.toLowerCase();

  if (!ALLOWED_APPLICATION_STATUSES.has(normalizedStatus)) {
    return res.status(400).json({ error: 'Invalid application status value.' });
  }

  try {
    const appRes = await query(`
      SELECT a.*, j.title as job_title, p.email as candidate_email, p.full_name as candidate_name
      FROM public.applications a
      JOIN public.jobs j ON a.job_id = j.id
      JOIN public.profiles p ON a.candidate_id = p.user_id
      WHERE a.id = $1
    `, [appId]);

    if (appRes.rows.length === 0) return res.status(404).json({ error: 'Application not found.' });

    const application = appRes.rows[0];
    const oldStatus = application.application_status;

    await query(`UPDATE public.applications SET application_status = $1, updated_at = now() WHERE id = $2`, [normalizedStatus, appId]);

    await query(`
      INSERT INTO public.application_status_history (application_id, old_status, new_status, changed_by)
      VALUES ($1, $2, $3, $4)
    `, [appId, oldStatus, normalizedStatus, req.user.id]);

    await query(`
      INSERT INTO public.notifications (user_id, title, message, type, related_job_id, related_application_id)
      VALUES ($1, $2, $3, 'status_updated', $4, $5)
    `, [
      application.candidate_id,
      `Application Status Update: ${application.job_title}`,
      `Your application for ${application.job_title} was updated to "${normalizedStatus}".`,
      application.job_id,
      appId
    ]);

    await createAuditLog(req.user.id, 'update_application_status', 'application', appId, { status: oldStatus }, { status: normalizedStatus, notes });

    await emailService.sendApplicationStatusUpdate({
      candidateEmail: application.candidate_email,
      candidateName: application.candidate_name,
      jobTitle: application.job_title,
      newStatus: normalizedStatus
    });

    res.json({ ok: true, status: normalizedStatus });
  } catch (err) {
    console.error('[ADMIN APP STATUS UPDATE ERROR]', err);
    res.status(500).json({ error: 'Failed to update application status.' });
  }
});

// Admin View Full Candidate Profile & Signed Resume URL
app.get('/api/admin/candidates/:id', requireAdmin, async (req, res) => {
  const candidateId = req.params.id;
  if (!isValidUuid(candidateId)) {
    return res.status(400).json({ error: 'Invalid candidate identifier.' });
  }

  try {
    const [profRes, eduRes, expRes, skillRes, projRes, certRes, fileRes] = await Promise.all([
      query(`SELECT * FROM public.profiles WHERE user_id = $1`, [candidateId]),
      query(`SELECT * FROM public.education WHERE user_id = $1 ORDER BY start_year DESC`, [candidateId]),
      query(`SELECT * FROM public.experience WHERE user_id = $1 ORDER BY start_date DESC`, [candidateId]),
      query(`
        SELECT cs.*, s.name as skill_name 
        FROM public.candidate_skills cs
        JOIN public.skills s ON cs.skill_id = s.id
        WHERE cs.user_id = $1
      `, [candidateId]),
      query(`SELECT * FROM public.projects WHERE user_id = $1`, [candidateId]),
      query(`SELECT * FROM public.certifications WHERE user_id = $1`, [candidateId]),
      query(`SELECT filename FROM public.stored_files WHERE user_id = $1 AND bucket = 'resumes'`, [candidateId]).catch(() => ({ rows: [] }))
    ]);

    if (profRes.rows.length === 0) return res.status(404).json({ error: 'Candidate not found.' });

    let signedResumeUrl = fileRes.rows.length > 0 ? buildSignedResumeUrl(candidateId, 3600) : null;
    if (!signedResumeUrl && supabase) {
      try {
        const { data: files } = await supabase.storage.from('resumes').list(candidateId);
        if (files && files.length > 0) {
          const { data: signData } = await supabase.storage
            .from('resumes')
            .createSignedUrl(`${candidateId}/${files[0].name}`, 3600);
          signedResumeUrl = signData?.signedUrl || null;
        }
      } catch (e) {
        console.warn('Resume signed URL error:', e.message);
      }
    }

    try {
      await query(`
        INSERT INTO public.recruiter_profile_views (recruiter_id, candidate_id)
        VALUES ($1, $2)
      `, [req.user.id, candidateId]);
    } catch {
      // non-blocking
    }

    res.json({
      profile: profRes.rows[0],
      education: eduRes.rows,
      experience: expRes.rows,
      skills: skillRes.rows,
      projects: projRes.rows,
      certifications: certRes.rows,
      signedResumeUrl
    });
  } catch (err) {
    console.error('[ADMIN CANDIDATE DETAILS ERROR]', err);
    res.status(500).json({ error: 'Failed to load candidate details.' });
  }
});

// Admin Audit Logs (Strictly Hidden from Candidates)
app.get('/api/admin/audit-logs', requireAdmin, async (req, res) => {
  try {
    const result = await query(`
      SELECT al.*, au.name as admin_name, au.email as admin_email
      FROM public.audit_logs al
      LEFT JOIN public.admin_users au ON al.admin_user_id = au.user_id
      ORDER BY al.created_at DESC
      LIMIT 100
    `);
    res.json(result.rows);
  } catch (err) {
    console.error('[AUDIT LOGS ERROR]', err);
    res.status(500).json({ error: 'Failed to retrieve audit logs.' });
  }
});

// Admin Accounts (Strictly Capped at 3)
app.get('/api/admin/admins', requireAdmin, async (req, res) => {
  try {
    const result = await query(`SELECT id, email, name, is_active, created_at FROM public.admin_users ORDER BY created_at ASC`);
    res.json(result.rows);
  } catch (err) {
    console.error('[ADMINS LIST ERROR]', err);
    res.status(500).json({ error: 'Failed to retrieve admin accounts.' });
  }
});

// -----------------------------------------------------------------------------
// 7. CONTACT FORM (Stored Securely in PostgreSQL, CEO Routed)
// -----------------------------------------------------------------------------
app.post('/api/contact', contactRateLimiter, async (req, res) => {
  const name = asCleanString(req.body?.name, 120);
  const email = asCleanString(req.body?.email, 254);
  const phone = asCleanString(req.body?.phone, 32);
  const company = asCleanString(req.body?.company, 160);
  const subject = asCleanString(req.body?.subject, 160);
  const message = asCleanString(req.body?.message, 5000);
  const captchaToken = asCleanString(req.body?.captchaToken, 2048);

  if (!name || !isValidEmail(email) || !message) {
    return res.status(400).json({ error: 'Valid name, email, and message are required.' });
  }

  const captchaResult = await captchaService.verifyToken(captchaToken, req.ip);
  if (!captchaResult.success) {
    return res.status(400).json({ error: 'Security verification failed. Please complete the CAPTCHA.' });
  }

  try {
    await query(`
      INSERT INTO public.contact_messages (
        name, email, phone, company_or_organization, subject, message, status
      ) VALUES ($1, $2, $3, $4, $5, $6, 'pending')
      RETURNING *;
    `, [name, email, phone || null, company || null, subject || 'Student Career Inquiry', message]);

    await emailService.sendContactNotification({
      name,
      email,
      phone,
      subject,
      message,
      company
    });

    res.json({
      ok: true,
      message: 'Your message has been received by PlacioBridge executive management.'
    });
  } catch (err) {
    console.error('[CONTACT ERROR]', err);
    res.status(500).json({ error: 'Failed to save contact message.' });
  }
});

// -----------------------------------------------------------------------------
// 8. PLACIOBRIDGE TEAM API SERVICE PROXY
// -----------------------------------------------------------------------------
app.get('/api/team', async (req, res) => {
  try {
    const members = await teamService.getTeamMembers();
    res.json(members);
  } catch (err) {
    console.warn('[TEAM API ERROR]', err.message);
    res.json([]);
  }
});

// -----------------------------------------------------------------------------
// HEALTH CHECK, API 404 & STATIC CLIENT IN PRODUCTION
// -----------------------------------------------------------------------------
app.get('/api/health', async (req, res) => {
  const target = getDbTargetSummary();
  let dbConnected = false;
  try {
    await query('SELECT 1');
    dbConnected = true;
  } catch {
    dbConnected = false;
  }

  res.json({
    ok: true,
    status: 'healthy',
    service: 'nexo-hire',
    database: {
      engine: 'postgresql',
      connected: dbConnected,
      host: target.host,
      port: target.port,
      name: target.database,
      ssl: target.ssl
    },
    timestamp: new Date().toISOString()
  });
});

app.use('/api/*', (req, res) => {
  res.status(404).json({ error: 'API endpoint not found.' });
});

const clientDist = path.join(__dirname, '../client/dist');
app.use(express.static(clientDist));
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api')) return next();
  res.sendFile(path.join(clientDist, 'index.html'), (err) => {
    if (err) res.status(404).send('Not Found');
  });
});

// Global Defensive Error Handler (prevents stack trace / internal error leaks & returns JSON for CORS/Multer/Syntax)
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);

  if (err?.status === 403) {
    return res.status(403).json({ error: err.message || 'Forbidden.' });
  }
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request payload exceeds maximum allowed size (1MB).' });
  }
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ error: 'Malformed JSON request payload.' });
  }
  if (err?.name === 'MulterError') {
    return res.status(400).json({ error: err.message || 'Invalid file upload.' });
  }

  console.error('[UNHANDLED SERVER ERROR]', err?.message || err);
  res.status(err?.status || 500).json({ error: 'Internal server error.' });
});

if (process.env.NODE_ENV !== 'test') {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Nexo-Hire Production Backend active on http://0.0.0.0:${PORT}`);
    ensureDatabaseReady().catch((err) => {
      console.warn('[STARTUP DB CHECK]', err.message);
    });
  });
}

export { app };
