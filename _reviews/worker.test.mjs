import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import worker from './worker.mjs';

const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
const origin = 'https://www.jponesource.com';

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  sql.exec(schema);
  t.after(() => sql.close());

  // Run the Worker's actual statements against SQLite with D1's bound-query and atomic-batch interface.
  const session = {
    prepare(query) {
      const statement = sql.prepare(query);
      return {
        bind(...args) {
          return {
            all() { return { results: statement.all(...args) }; },
            execute() {
              if (statement.columns().length) return this.all();
              return { meta: { changes: Number(statement.run(...args).changes) } };
            }
          };
        }
      };
    },
    batch(statements) {
      sql.exec('BEGIN');
      try {
        const responses = statements.map(statement => statement.execute());
        sql.exec('COMMIT');
        return responses;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    }
  };
  const env = { DB: { withSession: () => session }, SUBMIT_LIMIT: { limit: async () => ({success:true}) } };
  const request = (path, init = {}) => worker.fetch(new Request('https://reviews.test' + path, init), env);
  const send = (body, headers = {}) => request('/reviews', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...headers }, body
  });
  return {
    env,
    send,
    post: (fields, headers) => send(JSON.stringify(fields), headers),
    list: (query = '') => request('/reviews' + query, { headers: { Origin: origin } }),
    request
  };
}

function makeReview(fields = {}) {
  return { id: randomUUID(), rating: 4, text: 'Buen servicio.', lang: 'es', publish: true, ...fields };
}

test('public submission is readable by another visitor and exposes only the approved fields', async t => {
  const api = fixture(t);
  assert.deepEqual(await (await api.list()).json(), {reviews:[], nextCursor:null});
  const payload = makeReview({text: '  Rápido y amable.  '});
  const published = {id:payload.id, text:'Rápido y amable.', rating:4, lang:'es'};
  const response = await api.post(payload, {'CF-Connecting-IP':'192.0.2.1'});
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), {review:published});

  const visitor = await api.request('/reviews');
  assert.equal(visitor.status, 200);
  assert.match(visitor.headers.get('Cache-Control'), /no-store/);
  assert.deepEqual(await visitor.json(), {reviews:[published], nextCursor:null});
});

test('a request without explicit publication consent or containing private fields never publishes', async t => {
  const api = fixture(t);
  for (const publish of [false, null, undefined, 'true']) {
    assert.equal((await api.post(makeReview({publish}))).status, 400);
  }
  assert.equal((await api.post(makeReview({email:'person@example.test'}))).status, 400);
  assert.deepEqual((await (await api.list()).json()).reviews, []);
});

test('concurrent duplicate submissions are idempotent and conflicting retries cannot overwrite a review', async t => {
  const api = fixture(t);
  const payload = makeReview();
  const responses = await Promise.all([api.post(payload), api.post(payload)]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 201]);
  const original = (await responses[0].json()).review;
  assert.deepEqual((await responses[1].json()).review, original);
  for (const change of [{text:'different'}, {lang:'en'}, {rating:1}]) {
    assert.equal((await api.post({...payload, ...change})).status, 409);
  }
  assert.deepEqual((await (await api.list()).json()).reviews, [original]);
});

test('pagination stays newest first and complete when another client posts between pages', async t => {
  const api = fixture(t);
  const inserted = [];
  for (let item = 0; item < 25; item++) {
    const row = makeReview({text:'Review ' + item});
    assert.equal((await api.post(row)).status, 201);
    inserted.unshift(row.id);
  }
  const first = await (await api.list()).json();
  assert.ok(first.reviews.length > 0 && first.reviews.length < inserted.length);
  assert.equal(typeof first.nextCursor, 'string');
  const newRow = makeReview();
  await api.post(newRow);
  const second = await (await api.list('?cursor=' + encodeURIComponent(first.nextCursor))).json();
  assert.equal(second.nextCursor, null);
  assert.deepEqual([...first.reviews, ...second.reviews].map(row => row.id), inserted);
  assert.equal((await (await api.list()).json()).reviews[0].id, newRow.id);
});

test('invalid review content and cursors return client errors without storing data', async t => {
  const api = fixture(t);
  for (const fields of [
    {id:'invalid'}, {text:''}, {text:' \n '}, {text:'x'.repeat(501)}, {text:'a\u0000b'},
    {text:22}, {rating:0}, {rating:6}, {rating:2.5}, {rating:'4'}, {lang:'de'}
  ]) {
    assert.equal((await api.post(makeReview(fields))).status, 400);
  }
  for (const body of ['{', 'null', '[]', JSON.stringify('x'.repeat(5000))]) {
    assert.ok([400,413].includes((await api.send(body)).status));
  }
  assert.equal((await api.send('hello', {'Content-Type':'text/plain'})).status, 415);
  for (const cursor of ['0', '-1', 'foo', '1.5', '9007199254740992']) {
    assert.equal((await api.list('?cursor=' + cursor)).status, 400);
  }
  assert.deepEqual((await (await api.list()).json()).reviews, []);
});

test('origin checks and rate limiting prevent a write while approved browser origins pass preflight', async t => {
  const api = fixture(t);
  for (const allowed of [origin, 'https://jponesource.com']) {
    const res = await api.request('/reviews', {method:'OPTIONS', headers:{Origin:allowed}});
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), allowed);
    assert.match(res.headers.get('Access-Control-Allow-Methods'), /POST/);
  }
  const blocked = await api.post(makeReview(), {Origin:'https://other.example'});
  assert.equal(blocked.status, 403);
  assert.equal(blocked.headers.get('Access-Control-Allow-Origin'), null);
  api.env.SUBMIT_LIMIT.limit = async () => ({success:false});
  const limited = await api.post(makeReview());
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('Retry-After')) > 0);
  assert.deepEqual((await (await api.list()).json()).reviews, []);
});

const googleClient = '123456789012-1234567890abcdefghijklmnopqrstuv.apps.googleusercontent.com';
const signingKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
const testKey = { ...signingKey.publicKey.export({ format: 'jwk' }), kty: 'RSA', kid: 'fixture-key', alg: 'RS256', use: 'sig' };

function googleFixture(t) {
  const api = fixture(t);
  api.env.GOOGLE_CLIENT_ID = googleClient;
  t.mock.method(globalThis, 'fetch', async input => {
    const url = input instanceof Request ? input.url : String(input);
    assert.equal(url, 'https://www.googleapis.com/oauth2/v3/certs');
    return Response.json({ keys: [testKey] }, { headers: { 'Cache-Control': 'public, max-age=3600' } });
  });
  return api;
}

function googleHeaders(claims = {}, key = signingKey.privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: 'https://accounts.google.com', aud: googleClient, sub: '111222333444555666777',
    iat: now - 10, exp: now + 1800, email: 'review-fixture@gmail.com', email_verified: true,
    given_name: 'Ana', family_name: 'Prueba', name: 'Ana Prueba', ...claims
  };
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const signed = encode({ alg: 'RS256', kid: testKey.kid, typ: 'JWT' }) + '.' + encode(payload);
  return { Authorization: 'Bearer ' + signed + '.' + sign('sha256', Buffer.from(signed), key).toString('base64url') };
}

test('sign-in config and cross-origin preflight expose only the intended public settings', async t => {
  const api = fixture(t);
  const config = () => api.request('/reviews/config', { headers: { Origin: origin } });
  assert.deepEqual(await (await config()).json(), { googleClientId: null });
  api.env.GOOGLE_CLIENT_ID = googleClient;
  const configured = await config();
  assert.equal(configured.status, 200);
  assert.equal(configured.headers.get('Access-Control-Allow-Origin'), origin);
  assert.deepEqual(await configured.json(), { googleClientId: googleClient });
  const preflight = await api.request('/reviews', {
    method: 'OPTIONS',
    headers: { Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' }
  });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('Access-Control-Allow-Headers'), /authorization/i);
});

test('configured site rejects missing, unsuitable, or unverified credentials before publishing', async t => {
  const api = googleFixture(t);
  const now = Math.floor(Date.now() / 1000);
  const otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  for (const headers of [
    {}, { Authorization: 'Bearer invalid' }, googleHeaders({}, otherKey),
    googleHeaders({ aud: 'other-client.apps.googleusercontent.com' }),
    googleHeaders({ iss: 'https://example.test' }), googleHeaders({ exp: now - 180 }),
    googleHeaders({ azp: 'other.apps.googleusercontent.com' }),
    googleHeaders({ email_verified: false }), googleHeaders({ email: 'reviewer@example.test' })
  ]) {
    const response = await api.post(makeReview({ showFirstName: false }), headers);
    assert.ok([401, 403].includes(response.status), 'expected authentication rejection, received ' + response.status);
  }
  assert.deepEqual((await (await api.list()).json()).reviews, []);
});

test('existing anonymous reviews retain their attribution and new reviews expose only consented profile fields', async t => {
  const api = googleFixture(t);
  delete api.env.GOOGLE_CLIENT_ID;
  const old = makeReview();
  assert.equal((await api.post(old)).status, 201);
  api.env.GOOGLE_CLIENT_ID = googleClient;
  const expectedOld = { id: old.id, text: old.text, rating: old.rating, lang: old.lang };
  const expectedNewestFirst = [expectedOld];
  for (const showFirstName of [false, true]) {
    const posted = makeReview({ showFirstName });
    const response = await api.post(posted, googleHeaders());
    assert.equal(response.status, 201);
    const expected = { id: posted.id, text: posted.text, rating: posted.rating, lang: posted.lang, googleVerified: true };
    if (showFirstName) expected.firstName = 'Ana';
    assert.deepEqual(await response.json(), { review: expected });
    expectedNewestFirst.unshift(expected);
  }
  assert.deepEqual((await (await api.list()).json()).reviews, expectedNewestFirst);

  for (const extra of [{ firstName: 'Entered by visitor' }, { googleVerified: true }, { email: 'private@example.test' }]) {
    assert.equal((await api.post(makeReview({ showFirstName: true, ...extra }), googleHeaders())).status, 400);
  }
});

test('verified publication retries reuse the saved review only for the same account and consent', async t => {
  const api = googleFixture(t);
  const review = makeReview({ showFirstName: true });
  const headers = googleHeaders();
  const created = await api.post(review, headers);
  assert.equal(created.status, 201);
  const retry = await api.post(review, headers);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), await created.json());

  const otherAccount = googleHeaders({ sub: '222333444555666777888', email: 'other-review-fixture@gmail.com' });
  assert.equal((await api.post(review, otherAccount)).status, 409);
  assert.equal((await api.post({ ...review, showFirstName: false }, headers)).status, 409);
  assert.equal((await (await api.list()).json()).reviews.length, 1);
});

test('a missing Google given name requires anonymity and never falls back to other profile fields', async t => {
  const api = googleFixture(t);
  const headers = googleHeaders({ email: 'review-fixture@googlemail.com', given_name: undefined });
  assert.equal((await api.post(makeReview({ showFirstName: true }), headers)).status, 422);
  const anonymous = makeReview({ showFirstName: false });
  const response = await api.post(anonymous, headers);
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { review: {
    id: anonymous.id, rating: anonymous.rating, text: anonymous.text, lang: anonymous.lang, googleVerified: true
  } });
});

test('the database upgrade preserves an older review without assigning a verified identity', t => {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec(`CREATE TABLE reviews (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, rating INTEGER NOT NULL,
    text TEXT NOT NULL, lang TEXT NOT NULL
  )`);
  const id = randomUUID();
  sql.prepare('INSERT INTO reviews(id, rating, text, lang) VALUES (?, ?, ?, ?)').run(id, 4, 'Older review', 'en');
  sql.exec(readFileSync(new URL('./001_google_reviews.sql', import.meta.url), 'utf8'));
  const row = sql.prepare('SELECT id, text, first_name, google_account_hash FROM reviews').get();
  assert.deepEqual({ ...row }, { id, text: 'Older review', first_name: null, google_account_hash: null });
});
