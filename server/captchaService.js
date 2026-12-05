import dotenv from 'dotenv';
dotenv.config();

const captchaEnabled = process.env.CAPTCHA_ENABLED === 'true';
const captchaSecretKey = (process.env.CAPTCHA_SECRET_KEY || '').trim();

export const captchaService = {
  isEnabled() {
    return captchaEnabled;
  },

  async verifyToken(token, remoteIp) {
    if (!captchaEnabled) {
      return { success: true };
    }

    if (!captchaSecretKey) {
      console.error('[CAPTCHA SERVICE] CAPTCHA_ENABLED=true but CAPTCHA_SECRET_KEY is not configured.');
      return { success: false, error: 'CAPTCHA configuration error' };
    }

    if (!token || typeof token !== 'string') {
      return { success: false, error: 'CAPTCHA token is required when CAPTCHA is enabled' };
    }

    try {
      const verifyUrl = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
      const formData = new URLSearchParams();
      formData.append('secret', captchaSecretKey);
      formData.append('response', token.trim());
      if (remoteIp) formData.append('remoteip', remoteIp);

      const res = await fetch(verifyUrl, {
        method: 'POST',
        body: formData,
        signal: AbortSignal.timeout(5000)
      });
      const data = await res.json();
      return {
        success: Boolean(data.success),
        error: Array.isArray(data['error-codes']) ? data['error-codes'].join(', ') : null
      };
    } catch (err) {
      console.error('[CAPTCHA SERVICE] Verification failed:', err.message);
      return { success: false, error: 'CAPTCHA verification service error' };
    }
  }
};
