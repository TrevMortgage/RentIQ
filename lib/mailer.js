'use strict';
// Transactional email (sign-in links) through Resend's HTTP API. No SDK needed.
// Production: set RESEND_API_KEY and MAIL_FROM (e.g. "RentIQ <signin@rentiqapp.com>", on a domain verified in Resend).
// Local testing only: MAIL_DEV_LOG=1 prints messages to the server log instead of sending.

function configured() {
  return !!(process.env.RESEND_API_KEY && process.env.MAIL_FROM) || process.env.MAIL_DEV_LOG === '1';
}

async function send({ to, subject, html, text }) {
  if (process.env.RESEND_API_KEY && process.env.MAIL_FROM) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: process.env.MAIL_FROM, to: [to], subject, html, text }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`Resend HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return true;
  }
  if (process.env.MAIL_DEV_LOG === '1') {
    console.log(`[mail:dev] to=${to} subject=${subject}\n${text}`);
    return true;
  }
  throw new Error('Email is not configured');
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function signInEmail({ name, link }) {
  const hi = name ? `Hi ${name.split(' ')[0]},` : 'Hi,';
  return {
    subject: 'Your RentIQ sign-in link',
    text: `${hi}\n\nUse this link to sign in to RentIQ. It works once and expires in 20 minutes:\n${link}\n\nIf you didn't ask for this, you can ignore this email.`,
    html: `<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#0f172a">
  <p style="font-size:20px;font-weight:800;margin:0 0 20px">Rent<span style="color:#3b5bdb">IQ</span></p>
  <p>${esc(hi)}</p><p>Use the button below to sign in. It works once and expires in 20 minutes.</p>
  <p style="margin:28px 0"><a href="${esc(link)}" style="background:#3b5bdb;color:#fff;text-decoration:none;padding:12px 22px;border-radius:10px;font-weight:600;display:inline-block">Sign in to RentIQ</a></p>
  <p style="color:#64748b;font-size:13px">If the button doesn't work, paste this link into your browser:<br>${esc(link)}</p>
  <p style="color:#64748b;font-size:13px">If you didn't ask for this, you can ignore this email.</p></div>`,
  };
}

module.exports = { configured, send, signInEmail };
