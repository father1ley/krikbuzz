import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';

let app, base, fan, admin;
const env = { ADMIN_EMAIL: 'admin@test.dev', ADMIN_PASSWORD: 'admin-pass-123' };

async function call(path, { body, token } = {}) {
  const res = await fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers: { ...(token && { authorization: `Bearer ${token}` }), 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}
const bowl = (count = 1) => call('/api/matches/demo/simulate', { token: admin, body: { count } });
const signup = async (email, name = 'Fan', extra = {}) => (await call('/api/auth/signup', { body: { email, password: 'password123', name, ...extra } })).data;

/** Open a socket and collect ball messages until `done(balls)` is true. */
function listen(query, done, onOpen) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?matchId=demo${query}`);
    const balls = [];
    const timer = setTimeout(() => reject(new Error(`timed out with ${balls.length} balls`)), 5000);
    ws.onopen = () => onOpen?.();
    ws.onmessage = ({ data }) => {
      const m = JSON.parse(data);
      if (m.type !== 'ball') return;
      balls.push(m);
      if (done(balls)) { clearTimeout(timer); ws.close(); resolve(balls); }
    };
    ws.onerror = () => reject(new Error('socket error'));
  });
}

before(async () => {
  app = await createApp({ dbPath: ':memory:', simulate: false, env });
  base = `http://127.0.0.1:${await app.listen(0, '127.0.0.1')}`;
  fan = (await signup('fan@test.dev')).token;
  admin = (await call('/api/auth/login', { body: { email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD } })).data.token;
});
after(() => app.close());

test('health', async () => assert.deepEqual((await call('/api/health')).data, { status: 'ok' }));

test('auth: tokens, roles, bad input', async () => {
  const sneaky = await signup('sneaky@test.dev', 'Sneaky', { role: 'admin' });
  assert.equal(sneaky.user.role, 'fan');
  assert.equal(sneaky.user.pass, undefined);
  assert.equal((await call('/api/matches/demo/simulate', { body: {} })).status, 401);
  assert.equal((await call('/api/matches/demo/simulate', { body: {}, token: sneaky.token })).status, 403);
  assert.equal((await call('/api/matches/demo/simulate', { body: {}, token: `${fan}x` })).status, 401);
  assert.equal((await call('/api/auth/login', { body: { email: 'fan@test.dev', password: 'wrong-password' } })).status, 401);
  assert.equal((await call('/api/auth/signup', { body: { email: 'fan@test.dev', password: 'password123', name: 'x' } })).status, 409);
  assert.equal((await call('/api/matches/nope/leaderboard')).status, 404);
});

test('balls have increasing seq and replay after since', async () => {
  await bowl(5);
  const all = (await call('/api/matches/demo/balls')).data.balls;
  assert.deepEqual(all.map((b) => b.seq), all.map((_, i) => i + 1));
  const later = (await call('/api/matches/demo/balls?since=3')).data.balls;
  assert.equal(later[0].seq, 4);
  assert.equal((await call('/api/matches')).data.matches[0].id, 'demo');
});

test('websocket: replays missed balls in order, then live, with no gap or duplicate', async () => {
  await bowl(3);
  const head = (await call('/api/matches')).data.matches[0].seq;
  const got = await listen('&since=2', (b) => b.at(-1).seq === head + 4, () => bowl(4));
  assert.deepEqual(got.map((b) => b.seq), Array.from({ length: head + 2 }, (_, i) => i + 3));
});

test('50 clients all get a ball within a second', async () => {
  let open = 0, sentAt = 0;
  const clients = Array.from({ length: 50 }, () => listen('', () => true, async () => {
    if (++open === 50) setTimeout(() => { sentAt = Date.now(); bowl(); }, 100);
  }));
  const results = await Promise.all(clients);
  assert.ok(Date.now() - sentAt < 1000);
  assert.equal(new Set(results.map((r) => r[0].seq)).size, 1);
});

test('predictions: one per over, locked once started, scored', async () => {
  const open = (await call('/api/matches')).data.matches[0].nextOver;
  const body = { innings: open.innings, over: open.over, bucket: '6-10' };
  const post = (b) => call('/api/matches/demo/predictions', { token: fan, body: b });
  assert.equal((await post({ ...body, bucket: '7' })).status, 400);
  assert.equal((await post(body)).status, 200);
  assert.equal((await post({ ...body, bucket: '11+' })).status, 409);
  let last;
  do { last = (await bowl()).data.balls[0]; } while (!(last.over === open.over && last.innings === open.innings));
  assert.equal((await post(body)).status, 409); // started
  while (last.nextOver.over === open.over + 1 && !last.score.inningsEnded && !(last.legal && last.ball === 6)) last = (await bowl()).data.balls[0];
  const [row] = (await call('/api/matches/demo/leaderboard')).data.leaderboard;
  assert.ok([0, 3, 10].includes(row.points));
  const [mine] = (await call('/api/matches/demo/predictions/me', { token: fan })).data.predictions;
  assert.equal(mine.status, 'scored');
});

test('chat: moderation 422, rate limit 429, needs sign-in', async () => {
  const token = (await signup('chatty@test.dev')).token;
  const say = (text, t = token) => call('/api/matches/demo/chat', { token: t, body: { text } });
  assert.equal((await say('hi', null)).status, 401);
  assert.equal((await say('you are an 1d10t')).status, 422);
  for (let i = 0; i < 4; i++) assert.equal((await say(`what a shot ${i}`)).status, 200);
  assert.equal((await say('one too many')).status, 429);
});

test('ask: answers from data, refuses the rest', async () => {
  const q = async (question) => (await call('/api/matches/demo/ask', { token: fan, body: { question } })).data;
  assert.match((await q('What is the score?')).answer, /\d+\/\d+ in \d+\.\d overs/);
  assert.equal((await q('Who will win the World Cup?')).grounded, false);
  assert.equal((await q('How many runs has Virat Kohli scored?')).grounded, false);
});

test('a full match loops, seq keeps rising, and summaries are written', async () => {
  for (let i = 0; i < 6; i++) await bowl(36);
  await new Promise((r) => setTimeout(r, 100));
  const { balls } = (await call('/api/matches/demo/balls')).data;
  assert.ok(balls.at(-1).game >= 2);
  assert.ok(balls.every((b, i) => b.seq === i + 1));
  assert.ok((await call('/api/matches/demo/summaries')).data.summaries.length);
});
