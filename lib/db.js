'use strict';
// Postgres access for accounts, leads, saved deals and the RentCast cache.
// Everything here is optional: without DATABASE_URL the app still runs (no accounts, file cache).
const crypto = require('crypto');

let pool = null;

function enabled() { return !!pool; }

async function init() {
  if (!process.env.DATABASE_URL) return false;
  const { Pool } = require('pg');
  const local = /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL);
  // Render's internal URL doesn't use SSL; its external URL requires it.
  const ssl = process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : (local ? false : undefined);
  pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl, max: 5 });
  try {
    await migrate();
  } catch (err) {
    await pool.end().catch(() => {});
    pool = null; // never report "enabled" with a broken database
    throw err;
  }
  return true;
}

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS leads (
      id            BIGSERIAL PRIMARY KEY,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      name          TEXT NOT NULL,
      email         TEXT NOT NULL,
      phone         TEXT,
      contact_consent      BOOLEAN NOT NULL DEFAULT false,
      contact_consent_text TEXT,
      contact_consent_at   TIMESTAMPTZ,
      source        TEXT,
      ip            TEXT,
      user_agent    TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS leads_email_uq ON leads (lower(email));

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash   TEXT PRIMARY KEY,
      lead_id      BIGINT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS lookups (
      id         BIGSERIAL PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      visitor_id TEXT NOT NULL,
      lead_id    BIGINT REFERENCES leads(id) ON DELETE SET NULL,
      address    TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS lookups_visitor_idx ON lookups (visitor_id);

    CREATE TABLE IF NOT EXISTS deals (
      id         BIGSERIAL PRIMARY KEY,
      lead_id    BIGINT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      address    TEXT,
      inputs     JSONB NOT NULL,
      property   JSONB,
      summary    JSONB
    );
    CREATE INDEX IF NOT EXISTS deals_lead_idx ON deals (lead_id);

    CREATE TABLE IF NOT EXISTS finance_requests (
      id         BIGSERIAL PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      lead_id    BIGINT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      deal_id    BIGINT REFERENCES deals(id) ON DELETE SET NULL,
      strategy   TEXT,
      details    JSONB NOT NULL,
      status     TEXT NOT NULL DEFAULT 'new'
    );

    ALTER TABLE leads ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;

    -- One-time sign-in links. Only a hash of the token is stored.
    CREATE TABLE IF NOT EXISTS login_tokens (
      token_hash TEXT PRIMARY KEY,
      lead_id    BIGINT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL,
      used_at    TIMESTAMPTZ
    );

    CREATE TABLE IF NOT EXISTS rentcast_cache (
      cache_key   TEXT PRIMARY KEY,
      url         TEXT NOT NULL,
      data        JSONB,
      total_count TEXT,
      fetched_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const q = (text, params) => pool.query(text, params);

// ---- leads & sessions -------------------------------------------------------
// New accounts only. An existing email is never updated or signed in from an unauthenticated request:
// the owner must prove the address with a sign-in link (see createLoginToken).
async function createLead({ name, email, phone, contactConsent, consentText, source, ip, userAgent }) {
  const r = await q(
    `INSERT INTO leads (name, email, phone, contact_consent, contact_consent_text, contact_consent_at, source, ip, user_agent)
     VALUES ($1,$2,$3,$4,$5, CASE WHEN $4 THEN now() END, $6,$7,$8)
     ON CONFLICT ((lower(email))) DO NOTHING
     RETURNING id, name, email, phone, contact_consent`,
    [name, email, phone || null, !!contactConsent, contactConsent ? consentText : null, source || null, ip || null, userAgent || null]
  );
  return r.rows[0] || null;
}

async function leadByEmail(email) {
  const r = await q('SELECT id, name, email, phone, contact_consent FROM leads WHERE lower(email) = lower($1)', [email]);
  return r.rows[0] || null;
}

async function createLoginToken(leadId, minutes = 20) {
  const token = crypto.randomBytes(32).toString('base64url');
  await q(`INSERT INTO login_tokens (token_hash, lead_id, expires_at) VALUES ($1, $2, now() + make_interval(mins => $3))`,
    [sha256(token), leadId, minutes]);
  return token;
}

// Single use. Marks the email as verified, since only its owner could open the link.
async function consumeLoginToken(token) {
  if (!token) return null;
  const r = await q(
    `UPDATE login_tokens SET used_at = now()
     WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING lead_id`, [sha256(token)]);
  if (!r.rows[0]) return null;
  const l = await q(`UPDATE leads SET email_verified_at = COALESCE(email_verified_at, now()), last_seen_at = now()
     WHERE id = $1 RETURNING id, name, email`, [r.rows[0].lead_id]);
  return l.rows[0] || null;
}

async function createSession(leadId) {
  const token = crypto.randomBytes(32).toString('base64url');
  await q('INSERT INTO sessions (token_hash, lead_id) VALUES ($1,$2)', [sha256(token), leadId]);
  return token;
}

async function leadForSession(token) {
  if (!token) return null;
  const r = await q(
    `UPDATE sessions s SET last_seen_at = now() FROM leads l
     WHERE s.token_hash = $1 AND l.id = s.lead_id
     RETURNING l.id, l.name, l.email, l.phone, l.contact_consent`,
    [sha256(token)]
  );
  return r.rows[0] || null;
}

async function deleteSession(token) {
  if (token) await q('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]);
}

// ---- lookups (free-tier metering) ---------------------------------------------
async function recordLookup(visitorId, leadId, address) {
  await q('INSERT INTO lookups (visitor_id, lead_id, address) VALUES ($1,$2,$3)', [visitorId, leadId || null, address]);
}
async function distinctLookups(visitorId) {
  const r = await q('SELECT count(DISTINCT lower(address))::int AS n FROM lookups WHERE visitor_id = $1', [visitorId]);
  return r.rows[0].n;
}
async function hasLookedUp(visitorId, address) {
  const r = await q('SELECT 1 FROM lookups WHERE visitor_id = $1 AND lower(address) = lower($2) LIMIT 1', [visitorId, address]);
  return r.rowCount > 0;
}

// ---- deals -------------------------------------------------------------------
async function saveDeal(leadId, { id, address, inputs, property, summary }) {
  if (id) {
    const r = await q(
      `UPDATE deals SET address=$3, inputs=$4, property=$5, summary=$6, updated_at=now()
       WHERE id=$1 AND lead_id=$2 RETURNING id`,
      [id, leadId, address, inputs, property, summary]
    );
    if (r.rowCount) return r.rows[0].id;
  }
  const r = await q(
    'INSERT INTO deals (lead_id, address, inputs, property, summary) VALUES ($1,$2,$3,$4,$5) RETURNING id',
    [leadId, address, inputs, property, summary]
  );
  return r.rows[0].id;
}
async function listDeals(leadId) {
  const r = await q('SELECT id, address, summary, updated_at FROM deals WHERE lead_id=$1 ORDER BY updated_at DESC LIMIT 100', [leadId]);
  return r.rows;
}
async function getDeal(leadId, id) {
  const r = await q('SELECT id, address, inputs, property, summary, updated_at FROM deals WHERE lead_id=$1 AND id=$2', [leadId, id]);
  return r.rows[0] || null;
}
async function deleteDeal(leadId, id) {
  await q('DELETE FROM deals WHERE lead_id=$1 AND id=$2', [leadId, id]);
}

// ---- finance requests ------------------------------------------------------------
async function createFinanceRequest(leadId, { dealId, strategy, details }) {
  const r = await q(
    'INSERT INTO finance_requests (lead_id, deal_id, strategy, details) VALUES ($1,$2,$3,$4) RETURNING id, created_at',
    [leadId, dealId || null, strategy || null, details]
  );
  return r.rows[0];
}

// ---- admin --------------------------------------------------------------------------
async function adminLeads() {
  const r = await q(`
    SELECT l.id, l.created_at, l.last_seen_at, l.name, l.email, l.email_verified_at IS NOT NULL AS email_verified, l.phone, l.contact_consent, l.contact_consent_at, l.source,
           (SELECT count(*) FROM deals d WHERE d.lead_id = l.id)::int AS deals,
           (SELECT count(*) FROM lookups k WHERE k.lead_id = l.id)::int AS lookups,
           (SELECT count(*) FROM finance_requests f WHERE f.lead_id = l.id)::int AS finance_requests
    FROM leads l ORDER BY l.created_at DESC LIMIT 1000`);
  return r.rows;
}
async function adminFinanceRequests() {
  const r = await q(`
    SELECT f.id, f.created_at, f.status, f.strategy, f.details, l.name, l.email, l.phone, l.contact_consent,
           d.address, d.summary
    FROM finance_requests f JOIN leads l ON l.id = f.lead_id LEFT JOIN deals d ON d.id = f.deal_id
    ORDER BY f.created_at DESC LIMIT 1000`);
  return r.rows;
}

// ---- RentCast cache -----------------------------------------------------------------
async function cacheGet(key, maxAgeDays) {
  const r = await q(
    `SELECT url, data, total_count, extract(epoch FROM fetched_at) * 1000 AS fetched_at FROM rentcast_cache
     WHERE cache_key = $1 AND fetched_at > now() - make_interval(days => $2)`, [key, maxAgeDays]);
  if (!r.rowCount) return null;
  const row = r.rows[0];
  return { url: row.url, data: row.data, totalCount: row.total_count, fetchedAt: Number(row.fetched_at) };
}
async function cachePut(key, entry) {
  await q(
    `INSERT INTO rentcast_cache (cache_key, url, data, total_count, fetched_at) VALUES ($1,$2,$3,$4, to_timestamp($5/1000.0))
     ON CONFLICT (cache_key) DO UPDATE SET url=EXCLUDED.url, data=EXCLUDED.data, total_count=EXCLUDED.total_count, fetched_at=EXCLUDED.fetched_at`,
    [key, entry.url, JSON.stringify(entry.data), entry.totalCount, entry.fetchedAt]
  );
}

async function close() { if (pool) await pool.end(); pool = null; }

module.exports = {
  init, enabled, close, createLead, leadByEmail, createLoginToken, consumeLoginToken, createSession, leadForSession, deleteSession,
  recordLookup, distinctLookups, hasLookedUp, saveDeal, listDeals, getDeal, deleteDeal,
  createFinanceRequest, adminLeads, adminFinanceRequests, cacheGet, cachePut,
};
