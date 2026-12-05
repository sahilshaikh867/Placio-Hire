import crypto from 'crypto';
import { sanitizeExternalUrl } from './externalFeedService.js';

const INSECURE_DEFAULT_SECRETS = new Set([
  'dev-secret-change-me-nexohire-2026',
  'super-secret-jwt-key-change-in-production',
  'secret',
  'changeme'
]);

let cachedJwtSecret = null;

export function validateJwtSecretConfig(envSecret, isProd = false) {
  const trimmed = String(envSecret || '').trim();
  if (isProd) {
    if (!trimmed || trimmed.length < 32 || INSECURE_DEFAULT_SECRETS.has(trimmed)) {
      throw new Error(
        'FATAL SECURITY ERROR: JWT_SECRET must be set to a unique cryptographically random string (>= 32 characters) in production.'
      );
    }
    return trimmed;
  }
  if (!trimmed || INSECURE_DEFAULT_SECRETS.has(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * Enforces high-entropy JWT signing secret in production while providing
 * safe deterministic handling during test/dev execution.
 */
export function getJwtSecret() {
  if (cachedJwtSecret) return cachedJwtSecret;

  const isProd = process.env.NODE_ENV === 'production';
  const validated = validateJwtSecretConfig(process.env.JWT_SECRET, isProd);

  if (!validated) {
    console.warn('[SECURITY WARNING] JWT_SECRET missing or default in non-production; generating ephemeral runtime secret.');
    cachedJwtSecret = crypto.randomBytes(32).toString('hex');
    return cachedJwtSecret;
  }

  if (validated.length < 32) {
    console.warn('[SECURITY WARNING] JWT_SECRET is shorter than 32 characters. Rotate to >= 32 chars before deploying.');
  }
  cachedJwtSecret = validated;
  return cachedJwtSecret;
}

/**
 * Reject non-string payloads (arrays/objects) and bound length safely.
 */
export function asCleanString(val, maxLen = 500) {
  if (typeof val !== 'string') return '';
  return val.trim().slice(0, maxLen);
}

/**
 * Validates clean single-line email syntax to block malformed inputs & header injection.
 */
export function isValidEmail(email) {
  if (typeof email !== 'string') return false;
  const trimmed = email.trim();
  if (!trimmed || trimmed.length > 254 || /[\r\n]/.test(trimmed)) return false;
  return /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(trimmed);
}

/**
 * Enforces Nexo-Hire enterprise password policy (matches frontend passwordValidator.js):
 * - 12 to 128 characters
 * - Uppercase, lowercase, digit, special character
 */
export function validateStrongPassword(password) {
  if (typeof password !== 'string') {
    return { valid: false, error: 'Password must be a valid string.' };
  }
  if (password.length < 12) {
    return { valid: false, error: 'Password must be at least 12 characters long.' };
  }
  if (password.length > 128) {
    return { valid: false, error: 'Password must not exceed 128 characters.' };
  }
  if (!/[A-Z]/.test(password) || !/[a-z]/.test(password) || !/[0-9]/.test(password) || !/[^A-Za-z0-9]/.test(password)) {
    return {
      valid: false,
      error: 'Password must include uppercase, lowercase, a number, and a special character.'
    };
  }
  return { valid: true };
}

export function sanitizeHttpUrl(rawUrl) {
  return sanitizeExternalUrl(rawUrl);
}

export function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function stripCrlf(str = '') {
  return String(str).replace(/[\r\n]+/g, ' ').trim();
}

/**
 * Verifies true binary file signatures (magic bytes) to defeat extension & MIME spoofing.
 */
export function verifyFileMagicBytes(buffer, ext, kind) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
  const e = String(ext || '').toLowerCase();

  if (kind === 'photo') {
    if (e === 'jpg' || e === 'jpeg') {
      return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    }
    if (e === 'png') {
      return (
        buffer.length >= 8 &&
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47 &&
        buffer[4] === 0x0d &&
        buffer[5] === 0x0a &&
        buffer[6] === 0x1a &&
        buffer[7] === 0x0a
      );
    }
    if (e === 'webp') {
      return (
        buffer.length >= 12 &&
        buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buffer.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    }
    return false;
  }

  if (kind === 'resume') {
    if (e === 'pdf') {
      return buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-';
    }
    if (e === 'doc') {
      return (
        buffer.length >= 8 &&
        buffer[0] === 0xd0 &&
        buffer[1] === 0xcf &&
        buffer[2] === 0x11 &&
        buffer[3] === 0xe0 &&
        buffer[4] === 0xa1 &&
        buffer[5] === 0xb1 &&
        buffer[6] === 0x1a &&
        buffer[7] === 0xe1
      );
    }
    if (e === 'docx') {
      return buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
    }
    return false;
  }

  return false;
}

export function signFileAccessSignature({ userId, bucket, exp }, secret) {
  return crypto
    .createHmac('sha256', secret)
    .update(`${bucket}:${userId}:${exp}`)
    .digest('hex');
}

export function verifyFileAccessSignature({ userId, bucket, exp, sig }, secret) {
  if (!userId || !bucket || !exp || !sig) return false;
  const expiresAtMs = Number(exp);
  if (!Number.isFinite(expiresAtMs) || Date.now() > expiresAtMs) return false;
  const expected = signFileAccessSignature({ userId, bucket, exp: expiresAtMs }, secret);
  const expBuf = Buffer.from(expected, 'utf8');
  const sigBuf = Buffer.from(String(sig), 'utf8');
  return expBuf.length === sigBuf.length && crypto.timingSafeEqual(expBuf, sigBuf);
}
