import { request, setToken, getToken } from './apiClient';
import { supabase } from './supabaseClient';

export const authService = {
  // Candidate registration (Always explicitly candidate role)
  async register(name, email, password) {
    const data = await request('/auth/register', {
      method: 'POST',
      body: JSON.stringify({ name, email, password })
    });
    if (data.token) {
      setToken(data.token);
    }
    return data;
  },

  // Candidate login with password
  async login(email, password) {
    const data = await request('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password })
    });
    if (data.token) {
      setToken(data.token);
    }
    return data;
  },

  // Candidate Request OTP (Email OTP flow)
  async requestCandidateOtp(email) {
    return request('/auth/request-otp', {
      method: 'POST',
      body: JSON.stringify({ email })
    });
  },

  // Candidate Verify OTP
  async verifyCandidateOtp(email, otp) {
    const data = await request('/auth/verify-otp', {
      method: 'POST',
      body: JSON.stringify({ email, otp })
    });
    if (data.token) {
      setToken(data.token);
    }
    return data;
  },

  // Admin Request OTP (Max 3 authorized admins, cooldown & rate limits)
  async requestAdminOtp(email, captchaToken = '') {
    return request('/admin/auth/request-otp', {
      method: 'POST',
      body: JSON.stringify({ email, captchaToken })
    });
  },

  // Admin Verify OTP
  async verifyAdminOtp(email, otp) {
    const data = await request('/admin/auth/verify-otp', {
      method: 'POST',
      body: JSON.stringify({ email, otp })
    });
    if (data.token) {
      setToken(data.token);
    }
    return data;
  },

  // Get current authenticated session profile
  async getCurrentUser() {
    if (!getToken()) return null;
    return request('/me');
  },

  // Request Password Reset via Nexo-Hire PostgreSQL Backend
  async requestPasswordReset(email) {
    if (!email || !email.includes('@')) {
      throw new Error('Please provide a valid email address.');
    }
    const cleanEmail = email.trim().toLowerCase();
    return request('/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email: cleanEmail })
    });
  },

  // Pre-validate PostgreSQL password recovery token before showing reset form
  async verifyResetToken(token) {
    if (!token) {
      throw new Error('Missing password recovery token.');
    }
    return request(`/auth/reset-password/verify?token=${encodeURIComponent(token)}`);
  },

  // Update Password using single-use PostgreSQL recovery token (with optional Supabase fallback)
  async updatePassword(newPassword, recoveryToken = '') {
    if (recoveryToken) {
      return request('/auth/reset-password', {
        method: 'POST',
        body: JSON.stringify({ token: recoveryToken, password: newPassword })
      });
    }
    if (!supabase) {
      throw new Error('Invalid or expired password recovery session.');
    }
    const { data, error } = await supabase.auth.updateUser({
      password: newPassword
    });
    if (error) {
      throw new Error(error.message || 'Failed to update password. Your recovery session may have expired.');
    }
    return data;
  },

  // Extract token or explicit Supabase recovery indicator
  async getRecoverySession() {
    const hashQuery = window.location.hash.includes('?') ? window.location.hash.split('?')[1] : '';
    const hashParams = new URLSearchParams(hashQuery);
    const searchParams = new URLSearchParams(window.location.search || '');
    const token = hashParams.get('token') || searchParams.get('token');
    if (token) {
      return { token };
    }
    const hash = window.location.hash || '';
    const search = window.location.search || '';
    const hasSupabaseRecoveryParams =
      hash.includes('type=recovery') ||
      hash.includes('access_token=') ||
      search.includes('code=');
    if (!supabase || !hasSupabaseRecoveryParams) return null;
    const { data } = await supabase.auth.getSession();
    return data?.session || { recoveryPending: true };
  },

  async logout() {
    setToken(null);
    window.dispatchEvent(new Event('nexohire-auth-changed'));
    if (supabase) {
      try {
        await supabase.auth.signOut();
      } catch (e) {
        // ignore
      }
    }
  }
};
