import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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
