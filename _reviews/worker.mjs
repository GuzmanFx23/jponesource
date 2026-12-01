import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';

const googleKeys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'), {
  [customFetch]: (...args) => fetch(...args)
});
const clientIdPattern = /^[0-9]+(?:-[A-Za-z0-9_-]+)?\.apps\.googleusercontent\.com$/;
const allowedReviewFields = new Set(['id', 'text', 'rating', 'lang', 'publish', 'showFirstName']);
const origins = new Set(['https://www.jponesource.com', 'https://jponesource.com']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const pageSize = 20;

function reply(data, status, origin, extraHeaders = {}) {
  const headers = { 'Cache-Control': 'no-store', Vary: 'Origin', ...extraHeaders };
  if (origins.has(origin)) headers['Access-Control-Allow-Origin'] = origin;
  const options = { status, headers };
  return data === null ? new Response(null, options) : Response.json(data, options);
}

// Cap the actual stream as clients may omit Content-Length.
async function readPayload(request) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const bytes = new Uint8Array(4096);
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (length + value.length > bytes.length) {
      await reader.cancel();
      return null;
    }
    bytes.set(value, length);
    length += value.length;
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
  } catch {
    return null;
  }
}

function googleClientId(env) {
  if (env.GOOGLE_CLIENT_ID == null) return null;
  if (typeof env.GOOGLE_CLIENT_ID !== 'string' || !clientIdPattern.test(env.GOOGLE_CLIENT_ID)) {
    throw new Error('Invalid Google sign-in configuration');
  }
  return env.GOOGLE_CLIENT_ID;
}

// The hash is scoped to this review. It lets only the original account confirm a retry
// without retaining an email, Google subject, or cross-review account identifier.
async function reviewOwner(id, subject) {
  const source = new TextEncoder().encode('JP OneSource review/' + id + '/' + subject);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', source));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

function profileFirstName(value) {
  if (typeof value !== 'string') return null;
  const name = value.normalize('NFC').trim();
  if (!name || [...name].length > 100 || /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(name)) {
    return null;
  }
  return name;
}

async function reviewIdentity(request, clientId, payload, origin) {
  const authorization = request.headers.get('Authorization');
  if (!clientId) {
    if (authorization || payload.showFirstName) return reply({ error: 'google_sign_in_required' }, 401, origin);
    return { accountHash: null, firstName: null };
  }
  const bearer = /^Bearer ([A-Za-z0-9_.-]+)$/i.exec(authorization || '');
  if (!bearer || bearer[1].length > 12000) return reply({ error: 'google_sign_in_required' }, 401, origin);
  let claims;
  try {
    ({ payload: claims } = await jwtVerify(bearer[1], googleKeys, {
      algorithms: ['RS256'],
      issuer: ['https://accounts.google.com', 'accounts.google.com'],
      audience: clientId,
      requiredClaims: ['sub', 'exp', 'iat'],
      maxTokenAge: '65m',
      clockTolerance: 5
    }));
  } catch (error) {
    if (['ERR_JWT_EXPIRED', 'ERR_JWT_CLAIM_VALIDATION_FAILED', 'ERR_JWT_INVALID', 'ERR_JWS_INVALID',
         'ERR_JOSE_ALG_NOT_ALLOWED', 'ERR_JOSE_NOT_SUPPORTED', 'ERR_JWKS_NO_MATCHING_KEY',
         'ERR_JWS_SIGNATURE_VERIFICATION_FAILED'].includes(error.code)) {
      return reply({ error: 'invalid_google_token' }, 401, origin);
    }
    throw error;
  }
  if (!claims.sub || typeof claims.sub !== 'string' || claims.sub.length > 255 ||
      claims.aud !== clientId || (claims.azp !== undefined && claims.azp !== clientId)) {
    return reply({ error: 'invalid_google_token' }, 401, origin);
  }
  if (claims.email_verified !== true || typeof claims.email !== 'string' ||
      !/^[^@\s]+@(?:gmail|googlemail)\.com$/i.test(claims.email)) {
    return reply({ error: 'gmail_required' }, 403, origin);
  }
  const firstName = payload.showFirstName ? profileFirstName(claims.given_name) : null;
  if (payload.showFirstName && !firstName) return reply({ error: 'given_name_unavailable' }, 422, origin);
  return { accountHash: await reviewOwner(payload.id, claims.sub), firstName };
}

function publicReview(row) {
  const { id, text, rating, lang } = row;
  const review = { id, text, rating, lang };
  if (row.google_verified) {
    review.googleVerified = true;
    if (row.first_name) review.firstName = row.first_name;
  }
  return review;
}

async function getPage(db, url, origin) {
  const cursor = url.searchParams.get('cursor');
  if (cursor !== null && (!/^[1-9][0-9]*$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))) {
    return reply({ error: 'invalid_cursor' }, 400, origin);
  }
  const columns = 'SELECT sequence, id, text, rating, lang, first_name, google_account_hash IS NOT NULL AS google_verified FROM reviews';
  const ordering = 'ORDER BY sequence DESC LIMIT ?';
  const query = cursor === null
    ? db.prepare(columns + ' ' + ordering).bind(pageSize + 1)
    : db.prepare(columns + ' WHERE sequence < ? ' + ordering).bind(Number(cursor), pageSize + 1);
  const { results } = await query.all();
  const rows = results.slice(0, pageSize);
  const reviews = rows.map(publicReview);
  const nextCursor = results.length > pageSize ? String(rows.at(-1).sequence) : null;
  return reply({ reviews, nextCursor }, 200, origin);
}

function validReview(payload) {
  return payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    && Object.keys(payload).every(key => allowedReviewFields.has(key))
    && (payload.showFirstName === undefined || typeof payload.showFirstName === 'boolean')
    && payload.publish === true
    && typeof payload.id === 'string' && uuid.test(payload.id)
    && ['en', 'es'].includes(payload.lang)
    && Number.isInteger(payload.rating) && payload.rating >= 1 && payload.rating <= 5
    && typeof payload.text === 'string' && payload.text.trim().length > 0
    && [...payload.text.trim()].length <= 500 && !payload.text.includes('\u0000');
}

async function publish(request, env, origin) {
  if (!origins.has(origin)) return reply({ error: 'origin' }, 403, origin);
  const contentType = request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') return reply({ error: 'content_type' }, 415, origin);
  const payload = await readPayload(request);
  if (!validReview(payload)) return reply({ error: 'invalid_review' }, 400, origin);
  const limit = await env.SUBMIT_LIMIT.limit({ key: request.headers.get('CF-Connecting-IP') || 'unknown' });
  if (!limit.success) return reply({ error: 'rate_limit' }, 429, origin, { 'Retry-After': '60' });

  const identity = await reviewIdentity(request, googleClientId(env), payload, origin);
  if (identity instanceof Response) return identity;
  const { id, rating, lang } = payload;
  const text = payload.text.trim();
  const db = env.DB.withSession('first-primary');
  const [write, read] = await db.batch([
    db.prepare('INSERT INTO reviews (id, text, rating, lang, first_name, google_account_hash) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING')
      .bind(id, text, rating, lang, identity.firstName, identity.accountHash),
    db.prepare('SELECT id, text, rating, lang, first_name, google_account_hash, google_account_hash IS NOT NULL AS google_verified FROM reviews WHERE id = ?').bind(id)
  ]);
  const review = read.results[0];
  if (review.text !== text || review.rating !== rating || review.lang !== lang ||
      review.google_account_hash !== identity.accountHash || Boolean(review.first_name) !== Boolean(identity.firstName)) {
    return reply({ error: 'id_conflict' }, 409, origin);
  }
  return reply({ review: publicReview(review) }, write.meta.changes ? 201 : 200, origin);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    try {
      if (url.pathname === '/reviews/config') {
        if (request.method !== 'GET') return reply({ error: 'method' }, 405, origin, { Allow: 'GET' });
        return reply({ googleClientId: googleClientId(env) }, 200, origin);
      }
      if (url.pathname !== '/reviews') return reply({ error: 'not_found' }, 404, origin);
      switch (request.method) {
        case 'OPTIONS':
          if (!origins.has(origin)) return reply({ error: 'origin' }, 403, origin);
          return reply(null, 204, origin, {
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization',
            'Access-Control-Max-Age': '600'
          });
        case 'GET':
          return await getPage(env.DB.withSession('first-primary'), url, origin);
        case 'POST':
          return await publish(request, env, origin);
        default:
          return reply({ error: 'method' }, 405, origin, { Allow: 'GET, POST, OPTIONS' });
      }
    } catch {
      return reply({ error: 'unavailable' }, 503, origin);
    }
  }
};
