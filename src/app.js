import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { openDb } from './db.js';
import { createMatchEngine, HttpError } from './match.js';
import { createHub } from './hub.js';
import { gzipSync } from 'node:zlib';
import { acceptWebSocket } from './ws.js';
import { createAuth } from './auth.js';
import { createLlm } from './llm.js';
import { createModerator } from './moderation.js';
import { createCommentator } from './commentary.js';
import { createAsker } from './ask.js';
import { createSummariser } from './summary.js';
import { createRedis } from './redis.js';
import { TEAMS } from './scoring.js';

const MATCH = { id: 'demo', title: `${TEAMS[0].name} vs ${TEAMS[1].name}`, teams: TEAMS.map(({ name, short }) => ({ name, short })), status: 'live' };
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript'],
  '/styles.css': ['styles.css', 'text/css'],
  '/sw.js': ['sw.js', 'text/javascript'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};
const SECURITY = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'self'; connect-src 'self' ws: wss:; base-uri 'none'; frame-ancestors 'none'",
};
const CHAT_LIMIT = `redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, ARGV[1]-ARGV[2])
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[3]) then return 0 end
redis.call('ZADD', KEYS[1], ARGV[1], ARGV[4]) redis.call('PEXPIRE', KEYS[1], ARGV[2]) return 1`;
const RELEASE = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`;
const LEADER = `local v = redis.call('GET', KEYS[1])
if v == false or v == ARGV[1] then redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2]) return 1 end return 0`;

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    if ((size += chunk.length) > 10_000) throw new HttpError(413, 'Request too large');
    chunks.push(chunk);
  }
  if (!size) return {};
  let body;
  try { body = JSON.parse(Buffer.concat(chunks)); } catch { throw new HttpError(400, 'Body must be JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Body must be a JSON object');
  return body;
}

export async function createApp(config = {}) {
  const { dbPath = 'data/krikbuzz.db', ballMs = 2500, overs = 5, keepGames = 200, redisUrl, env = process.env, simulate = true } = config;
  const instance = randomUUID();
  const db = openDb(dbPath);
  const engine = createMatchEngine(db, { overs });
  const hub = createHub(db);
  const llm = createLlm(env);
  const auth = createAuth(db, { secret: env.JWT_SECRET });
  await auth.seedAdmin(env.ADMIN_EMAIL, env.ADMIN_PASSWORD);
  const redis = redisUrl ? createRedis(redisUrl) : null;

  const publish = (matchId, message) => {
    hub.publish(matchId, message);
    redis?.command('PUBLISH', 'krik:events', JSON.stringify({ from: instance, matchId, message }))
      .catch((e) => console.warn('publish:', e.message));
  };
  redis?.subscribe('krik:events', (raw) => {
    const { from, matchId, message } = JSON.parse(raw);
    if (from !== instance) hub.publish(matchId, message);
  });

  const isAbusive = createModerator(llm);
  const ask = createAsker({ engine, llm });
  const comment = createCommentator({ db, llm, publish, names: TEAMS.flatMap((t) => t.players) });
  const summarise = createSummariser({ db, engine, llm, publish });

  function deliverBall() {
    const { ball, scored, inningsEnded } = engine.bowl('demo');
    publish('demo', ball); // on the wire first; everything below is optional extra
    setImmediate(() => {
      comment(ball).catch((e) => console.warn('commentary:', e.message));
      if (scored) publish('demo', { type: 'leaderboard', matchId: 'demo', leaderboard: engine.leaderboard('demo') });
      if (inningsEnded) summarise('demo', ball.game, ball.innings).catch((e) => console.warn('summary:', e.message));
      if (ball.game > keepGames && ball.innings === 1 && ball.over === 1 && ball.ball === 1) {
        db.q('DELETE FROM balls WHERE match_id=? AND game<=?').run('demo', ball.game - keepGames);
      }
    });
    return ball;
  }

  // Sliding-window limiter, shared through Redis when there is more than one instance.
  const windows = new Map();
  async function allow(key, max, ms) {
    const now = Date.now();
    if (redis) {
      try { return (await redis.command('EVAL', CHAT_LIMIT, 1, `krik:rl:${key}`, now, ms, max, randomUUID())) === 1; }
      catch { /* fall back to this instance's memory */ }
    }
    const hits = (windows.get(key) ?? []).filter((t) => now - t < ms);
    if (hits.length >= max) return false;
    windows.set(key, [...hits, now]);
    return true;
  }
    // Behind a host's proxy every socket has the proxy's address, so read the real one when told to trust it.
  const clientIp = (req) => (env.TRUST_PROXY === '1' && req.headers['x-real-ip']) || req.socket.remoteAddress;

  // Per-IP limits, generous because many mobile users can share one address.
  async function throttle(req, path) {
    if (!path.startsWith('/api/') || path === '/api/health') return;
    const isAuth = req.method === 'POST' && path.startsWith('/api/auth/');
    const ok = await allow(`${isAuth ? 'auth' : 'api'}:${clientIp(req)}`, isAuth ? 30 : 1200, 60_000);
    if (!ok) throw new HttpError(429, 'Too many requests. Try again in a minute.');
  }

  // Forget idle keys so the in-memory limiter cannot grow forever.
  const sweep = setInterval(() => {
    for (const [key, hits] of windows) if (Date.now() - hits.at(-1) > 60_000) windows.delete(key);
  }, 60_000);
  sweep.unref();

  const matchView = () => {
    const pos = engine.position('demo');
    return { ...MATCH, seq: pos.last?.seq ?? 0, score: engine.snapshot(pos), nextOver: engine.nextOver(pos) };
  };

  const routes = [
    ['GET', /^\/api\/health$/, () => ({ status: 'ok' })],
    ['POST', /^\/api\/auth\/signup$/, async ({ req }) => auth.signup(await readJson(req))],
    ['POST', /^\/api\/auth\/login$/, async ({ req }) => auth.login(await readJson(req), clientIp(req))],
    ['GET', /^\/api\/me$/, ({ req }) => ({ user: auth.require(req) })],
    ['GET', /^\/api\/matches$/, () => ({ matches: [matchView()] })],
    ['GET', /^\/api\/matches\/([\w-]+)$/, () => ({ match: matchView() })],
    ['GET', /^\/api\/matches\/([\w-]+)\/balls$/, ({ id, url }) => {
      const since = Number(url.searchParams.get('since') ?? 0);
      if (!Number.isInteger(since) || since < 0) throw new HttpError(400, 'since must be a non-negative integer');
      return { balls: db.ballsSince(id, since) };
    }],
    ['GET', /^\/api\/matches\/([\w-]+)\/scorecard$/, ({ id }) => engine.scorecard(id)],
    ['GET', /^\/api\/matches\/([\w-]+)\/summaries$/, ({ id }) => ({
      summaries: db.q('SELECT data FROM summaries WHERE match_id=? ORDER BY game DESC, innings DESC LIMIT 2').all(id).map((r) => JSON.parse(r.data)),
    })],
    ['GET', /^\/api\/matches\/([\w-]+)\/leaderboard$/, ({ id }) => ({ leaderboard: engine.leaderboard(id) })],
    ['GET', /^\/api\/matches\/([\w-]+)\/predictions\/me$/, ({ req, id }) => ({
      predictions: db.q(`SELECT game, innings, over_no AS over, bucket, points, status FROM predictions
        WHERE match_id=? AND user_id=? ORDER BY id DESC LIMIT 10`).all(id, auth.require(req).id),
    })],
    ['POST', /^\/api\/matches\/([\w-]+)\/predictions$/, async ({ req, id }) => {
      const user = auth.require(req);
      return { prediction: engine.predict(id, user.id, await readJson(req)) };
    }],
    ['GET', /^\/api\/matches\/([\w-]+)\/chat$/, ({ id }) => ({
      messages: db.q('SELECT id, user_id AS userId, name, text, ts FROM chat WHERE match_id=? ORDER BY id DESC LIMIT 50').all(id).reverse(),
    })],
    ['POST', /^\/api\/matches\/([\w-]+)\/chat$/, async ({ req, id }) => {
      const user = auth.require(req);
      const { text } = await readJson(req);
      const clean = typeof text === 'string' ? text.trim() : '';
      if (!clean || clean.length > 280) throw new HttpError(400, 'Message must be 1 to 280 characters');
      // Counted before moderation, so blocked attempts cannot be used to hammer the model.
      if (!(await allow(`chat:${user.id}`, 5, 10_000))) throw new HttpError(429, 'Slow down: 5 messages per 10 seconds');
      if (await isAbusive(clean)) throw new HttpError(422, 'Message blocked by moderation');
      const ts = Date.now();
      const info = db.q('INSERT INTO chat(match_id, user_id, name, text, ts) VALUES(?,?,?,?,?)').run(id, user.id, user.name, clean, ts);
      const message = { id: Number(info.lastInsertRowid), userId: user.id, name: user.name, text: clean, ts };
      publish(id, { type: 'chat', matchId: id, ...message });
      return { message };
    }],
    ['POST', /^\/api\/matches\/([\w-]+)\/ask$/, async ({ req, id }) => {
      const user = auth.require(req);
      const { question } = await readJson(req);
      if (typeof question !== 'string' || !question.trim() || question.length > 200) throw new HttpError(400, 'Ask a question of up to 200 characters');
      if (!(await allow(`ask:${user.id}`, 10, 30_000))) throw new HttpError(429, 'Too many questions. Wait a moment.');
      return ask(id, question);
    }],
    ['POST', /^\/api\/matches\/([\w-]+)\/simulate$/, async ({ req }) => {
      auth.require(req, 'admin');
      const { count = 1 } = await readJson(req);
      if (!Number.isInteger(count) || count < 1 || count > 36) throw new HttpError(400, 'count must be 1 to 36');
      return { balls: Array.from({ length: count }, deliverBall) };
    }],
  ];

  const server = createServer(async (req, res) => {
    const send = (status, body, type = 'application/json', headers = {}) => {
      res.writeHead(status, { ...SECURITY, 'content-type': type, 'cache-control': 'no-store', ...headers });
      res.end(type === 'application/json' ? JSON.stringify(body) : body);
    };
    try {
      const url = new URL(req.url, 'http://local');
      if (req.method === 'GET' && Object.hasOwn(STATIC, url.pathname)) {
        const [file, type] = STATIC[url.pathname];
                const raw = await readFile(new URL(`../public/${file}`, import.meta.url));
        const gzip = /\bgzip\b/.test(req.headers['accept-encoding'] ?? '');
        return send(200, gzip ? gzipSync(raw) : raw, type,
          { 'cache-control': 'no-cache', vary: 'accept-encoding', ...(gzip && { 'content-encoding': 'gzip' }) });
      }
      await throttle(req, url.pathname);
      for (const [method, pattern, handler] of routes) {
        const m = req.method === method && url.pathname.match(pattern);
        if (!m) continue;
        if (m[1] !== undefined && m[1] !== MATCH.id) throw new HttpError(404, 'Match not found');
        return send(200, await handler({ req, url, id: m[1] }));
      }
      throw new HttpError(404, 'Not found');
    } catch (err) {
      if (err instanceof HttpError) return send(err.status, { error: err.message, ...err.extra });
      console.error(err);
      send(500, { error: 'Something went wrong' });
    }
  });

  const sockets = new Set();
  server.on('upgrade', (req, socket) => {
    socket.on('error', () => socket.destroy());
    const url = new URL(req.url, 'http://local');
    if (url.pathname !== '/ws' || url.searchParams.get('matchId') !== MATCH.id) {
      return socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    }
    const raw = url.searchParams.get('since');
    const since = raw !== null && /^\d{1,15}$/.test(raw) ? Number(raw) : null;
    const conn = acceptWebSocket(req, socket);
    if (!conn) return;
    sockets.add(conn);
    conn.on('close', () => sockets.delete(conn));
    hub.join(conn, MATCH.id, since).catch((e) => { console.error(e); conn.destroy(); });
  });

  let timer = null, stopped = false, next = 0;
  async function tick() {
    let leader = true;
    if (redis) {
      try { leader = (await redis.command('EVAL', LEADER, 1, 'krik:leader', instance, ballMs + 200)) === 1; }
      catch { /* Redis down: keep the match alive; the database still serialises sequence numbers */ }
    }
    if (stopped) return;
    if (!leader) { // poll often, so a dead leader is replaced within about one ball interval
      next = Date.now() + 200;
      timer = setTimeout(tick, 200);
      return;
    }
    try { deliverBall(); } catch (e) { console.error('simulator:', e.message); }
    next = Math.max(next + ballMs, Date.now());
    timer = setTimeout(tick, next - Date.now());
  }
  const heartbeat = setInterval(() => { for (const c of sockets) c.ping(); }, 25_000);

  return {
    server, engine, db, llm, deliverBall,
    async listen(port = 3000, host) {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
      if (simulate) { next = Date.now(); timer = setTimeout(tick, 200); }
      return server.address().port;
    },
    async close() {
      stopped = true;
      clearTimeout(timer);
      clearInterval(heartbeat);
      for (const c of sockets) c.destroy();
      await redis?.command('EVAL', RELEASE, 1, 'krik:leader', instance).catch(() => {});
      redis?.close();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await new Promise((r) => setImmediate(r));
      db.close();
    },
  };
}
