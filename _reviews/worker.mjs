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

async function getPage(db, url, origin) {
  const cursor = url.searchParams.get('cursor');
  if (cursor !== null && (!/^[1-9][0-9]*$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))) {
    return reply({ error: 'invalid_cursor' }, 400, origin);
  }
  const columns = 'SELECT sequence, id, text, rating, lang FROM reviews';
  const ordering = 'ORDER BY sequence DESC LIMIT ?';
  const query = cursor === null
    ? db.prepare(columns + ' ' + ordering).bind(pageSize + 1)
    : db.prepare(columns + ' WHERE sequence < ? ' + ordering).bind(Number(cursor), pageSize + 1);
  const { results } = await query.all();
  const rows = results.slice(0, pageSize);
  const reviews = rows.map(({ id, text, rating, lang }) => ({ id, text, rating, lang }));
  const nextCursor = results.length > pageSize ? String(rows.at(-1).sequence) : null;
  return reply({ reviews, nextCursor }, 200, origin);
}

function validReview(payload) {
  return payload !== null && typeof payload === 'object' && Object.keys(payload).length === 5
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

  const { id, rating, lang } = payload;
  const text = payload.text.trim();
  const db = env.DB.withSession('first-primary');
  const [write, read] = await db.batch([
    db.prepare('INSERT INTO reviews (id, text, rating, lang) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING')
      .bind(id, text, rating, lang),
    db.prepare('SELECT id, text, rating, lang FROM reviews WHERE id = ?').bind(id)
  ]);
  const review = read.results[0];
  if (review.text !== text || review.rating !== rating || review.lang !== lang) {
    return reply({ error: 'id_conflict' }, 409, origin);
  }
  return reply({ review }, write.meta.changes ? 201 : 200, origin);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    if (url.pathname !== '/reviews') return reply({ error: 'not_found' }, 404, origin);
    try {
      switch (request.method) {
        case 'OPTIONS':
          if (!origins.has(origin)) return reply({ error: 'origin' }, 403, origin);
          return reply(null, 204, origin, {
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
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
