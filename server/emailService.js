import dotenv from 'dotenv';
import { escapeHtml, stripCrlf } from './securityHelpers.js';
dotenv.config();

const apiKey = process.env.RESEND_API_KEY || process.env.EMAIL_API_KEY || '';
const provider = apiKey ? 'resend' : (process.env.EMAIL_PROVIDER || 'console');
const fromEmail = process.env.EMAIL_FROM || 'Nexo-Hire Security <onboarding@resend.dev>';
const contactReceiver = process.env.CONTACT_RECEIVER_EMAIL || 'sahilshaikhcse@gmail.com';

async function dispatchResend(payload) {
  if (provider !== 'resend' || !apiKey) {
    return { ok: true, delivered: false, provider: 'console' };
  }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8000)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.statusCode >= 400) {
    const errMsg = data?.message || `Resend HTTP ${res.status}`;
    console.error(`[EMAIL SERVICE] Resend API rejected (${res.status}): ${errMsg}`);
    return { ok: false, delivered: false, provider: 'resend', status: res.status, error: errMsg, data };
  }
  return { ok: true, delivered: true, provider: 'resend', id: data?.id, data };
}

export const emailService = {
  /**
   * Send single-use OTP for authentication
   */
  async sendOtp({ email, otp, role = 'admin' }) {
    const safeEmail = stripCrlf(email);
    const safeRole = stripCrlf(role).toUpperCase();
    const safeOtp = stripCrlf(otp);
    const displayOtp = process.env.NODE_ENV === 'production' ? '******' : safeOtp;

    console.log(`\n============================================================`);
    console.log(`[SECURITY EMAIL DISPATCHED]`);
    console.log(`Recipient: ${safeEmail}`);
    console.log(`Role:      ${safeRole}`);
    console.log(`OTP Code:  ${displayOtp}`);
    console.log(`Time:      ${new Date().toISOString()}`);
    console.log(`============================================================\n`);

    if (provider === 'resend' && apiKey) {
      try {
        const htmlEmail = escapeHtml(safeEmail);
        const htmlOtp = escapeHtml(safeOtp);
        const data = await dispatchResend({
          from: fromEmail,
          to: safeEmail,
          subject: `[Nexo-Hire] Your Verification Code: ${safeOtp}`,
          text: `Nexo-Hire Portal Security\n\nYour single-use verification code is: ${safeOtp}\n\nThis OTP is valid for 10 minutes. If you did not request this access, please audit your account immediately.\n\n— PlacioBridge Security Team`,
          html: `
            <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #0b0f19; color: #f8fafc; padding: 40px 20px; text-align: center;">
              <div style="max-width: 520px; margin: 0 auto; background: #131b2e; border: 1px solid #1e293b; border-radius: 16px; padding: 36px 30px;">
                <div style="display: inline-block; background: rgba(255, 91, 46, 0.15); border: 1px solid rgba(255, 91, 46, 0.3); border-radius: 99px; padding: 6px 16px; margin-bottom: 20px;">
                  <span style="color: #ff5b2e; font-weight: 700; font-size: 13px; letter-spacing: 1px; text-transform: uppercase;">${escapeHtml(safeRole)} Security Gate</span>
                </div>
                <h2 style="color: #ffffff; margin: 0 0 12px; font-size: 24px; font-weight: 700;">Nexo-Hire Security Code</h2>
                <p style="color: #94a3b8; font-size: 14px; line-height: 1.6; margin: 0 0 28px;">
                  A verification attempt was initiated for <strong>${htmlEmail}</strong>. Use the verification passkey below to continue.
                </p>
                <div style="background: #0b0f19; border: 1px dashed #ff5b2e; border-radius: 12px; padding: 20px; margin-bottom: 28px;">
                  <span style="font-size: 38px; font-weight: 800; letter-spacing: 10px; color: #ff5b2e; font-family: 'Courier New', monospace;">${htmlOtp}</span>
                </div>
                <p style="color: #64748b; font-size: 12px; line-height: 1.5; margin: 0;">
                  This one-time passcode expires in <strong>10 minutes</strong>. Never share this code with anyone.
                </p>
              </div>
              <div style="margin-top: 24px; color: #475569; font-size: 11px;">
                &copy; ${new Date().getFullYear()} PlacioBridge Technologies LLP. All rights reserved.
              </div>
            </div>
          `
        });
        console.log('[EMAIL SERVICE] Resend dispatch result:', data);
        return data;
      } catch (err) {
        console.error('[EMAIL SERVICE] Failed to send via Resend:', err.message);
      }
    }

    return { ok: true, provider: 'console', recipient: safeEmail };
  },

  /**
   * Send Password Recovery Link (Masked in production logs)
   */
  async sendPasswordReset({ email, resetUrl }) {
    const safeEmail = stripCrlf(email);
    const displayUrl = process.env.NODE_ENV === 'production' ? '[REDACTED_RECOVERY_LINK]' : resetUrl;
    console.log(`[EMAIL SERVICE] Password recovery queued for ${safeEmail} -> ${displayUrl}`);

    if (provider === 'resend' && apiKey) {
      try {
        const htmlEmail = escapeHtml(safeEmail);
        const htmlUrl = escapeHtml(resetUrl);
        const result = await dispatchResend({
          from: fromEmail,
          to: safeEmail,
          subject: '[Nexo-Hire] Password Recovery Instructions',
          text: `Nexo-Hire Account Security\n\nUse the single-use link below to reset your password (expires in 30 minutes):\n${resetUrl}\n\nIf you did not request this, safely ignore this message.`,
          html: `
            <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif; background:#0b0f19; color:#f8fafc; padding:32px 20px;">
              <div style="max-width:520px; margin:0 auto; background:#131b2e; border:1px solid #1e293b; border-radius:16px; padding:30px;">
                <h2 style="color:#fff; margin-top:0;">Reset Your Nexo-Hire Password</h2>
                <p style="color:#94a3b8; font-size:14px; line-height:1.6;">
                  A password recovery request was submitted for <strong>${htmlEmail}</strong>. Click the button below within 30 minutes to set a new strong password.
                </p>
                <p style="margin:24px 0;">
                  <a href="${htmlUrl}" style="background:#ff5b2e; color:#fff; padding:12px 22px; border-radius:10px; text-decoration:none; font-weight:700; display:inline-block;">Reset Password</a>
                </p>
                <p style="color:#64748b; font-size:12px;">If you did not request a reset, you can safely ignore this message.</p>
              </div>
            </div>
          `
        });
        return {
          ok: true,
          delivered: Boolean(result?.delivered),
          provider: result?.provider || 'resend',
          status: result?.status || null,
          error: result?.error || null
        };
      } catch (err) {
        console.error('[EMAIL SERVICE] Failed to send recovery email:', err.message);
        return { ok: true, delivered: false, provider: 'resend', error: err.message };
      }
    }
    return { ok: true, delivered: false, provider: 'console' };
  },

  /**
   * Send Application Confirmation
   */
  async sendApplicationConfirmation({ candidateEmail, candidateName, jobTitle, companyName }) {
    const safeEmail = stripCrlf(candidateEmail);
    const safeTitle = stripCrlf(jobTitle);
    const safeCompany = stripCrlf(companyName);
    console.log(`[EMAIL SERVICE] Sending Application Confirmation to ${safeEmail} for ${safeTitle} at ${safeCompany}`);

    if (provider === 'resend' && apiKey) {
      try {
        await dispatchResend({
          from: fromEmail,
          to: safeEmail,
          subject: `Application Received: ${safeTitle} at ${safeCompany}`,
          text: `Hi ${candidateName || 'Candidate'},\n\nYour application for ${safeTitle} at ${safeCompany} has been received by our recruitment team.\n\nYou can track the status of your application in your Nexo-Hire student dashboard.`
        });
      } catch (err) {
        console.error('[EMAIL SERVICE] Failed to send application confirmation:', err.message);
      }
    }
    return { ok: true };
  },

  /**
   * Send Application Status Update
   */
  async sendApplicationStatusUpdate({ candidateEmail, candidateName, jobTitle, newStatus }) {
    const safeEmail = stripCrlf(candidateEmail);
    const safeTitle = stripCrlf(jobTitle);
    const safeStatus = stripCrlf(newStatus);
    console.log(`[EMAIL SERVICE] Sending Status Update (${safeStatus}) to ${safeEmail} for ${safeTitle}`);

    if (provider === 'resend' && apiKey) {
      try {
        await dispatchResend({
          from: fromEmail,
          to: safeEmail,
          subject: `Application Update: ${safeTitle} (${safeStatus.toUpperCase()})`,
          text: `Hi ${candidateName || 'Candidate'},\n\nYour application for ${safeTitle} has been updated to: ${safeStatus}.\n\nLog in to your student portal to review next steps.`
        });
      } catch (err) {
        console.error('[EMAIL SERVICE] Failed to send status update:', err.message);
      }
    }
    return { ok: true };
  },

  /**
   * Route Contact Us form messages
   */
  async sendContactNotification({ name, email, phone, subject, message, company }) {
    const safeEmail = stripCrlf(email);
    const safeName = stripCrlf(name);
    const safeSubject = stripCrlf(subject || 'New Message');
    console.log(`[EMAIL SERVICE] Contact message from ${safeName} (${safeEmail}) routed to ${contactReceiver}`);

    if (provider === 'resend' && apiKey) {
      try {
        await dispatchResend({
          from: fromEmail,
          to: contactReceiver,
          reply_to: safeEmail,
          subject: `[Nexo-Hire Contact Form] ${safeSubject} from ${safeName}`,
          text: `Name: ${safeName}\nEmail: ${safeEmail}\nPhone: ${stripCrlf(phone || 'N/A')}\nOrganization: ${stripCrlf(company || 'N/A')}\n\nMessage:\n${message}`
        });
      } catch (err) {
        console.error('[EMAIL SERVICE] Failed to send contact notification:', err.message);
      }
    }
    return { ok: true };
  }
};
