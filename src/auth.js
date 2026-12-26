import { scrypt, randomBytes, timingSafeEqual, createHmac } from 'node:crypto';
import { promisify } from 'node:util';
import { HttpError } from './match.js';
import { locallyAbusive } from './moderation.js';

const derive = promisify(scrypt);
const b64 = (v) => Buffer.from(v).toString('base64url');

async function hashPassword(password) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await derive(password, salt, 32)).toString('hex')}`;
}

async function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  return timingSafeEqual(await derive(password, Buffer.from(salt, 'hex'), 32), Buffer.from(hash, 'hex'));
}

export function createAuth(db, { secret, ttlSeconds = 7 * 86400 } = {}) {
  if (!secret) { // generated once and shared by instances through the database
    db.q(`INSERT OR IGNORE INTO meta(k,v) VALUES('jwt', ?)`).run(randomBytes(32).toString('hex'));
    secret = db.q(`SELECT v FROM meta WHERE k='jwt'`).get().v;
  }
  const sign = (body) => createHmac('sha256', secret).update(body).digest('base64url');
  const issue = (user) => {
    const body = `${b64('{"alg":"HS256","typ":"JWT"}')}.${b64(JSON.stringify({ sub: user.id, exp: Math.floor(Date.now() / 1000) + ttlSeconds }))}`;
    return `${body}.${sign(body)}`;
  };
  const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role });
  const byEmail = (email) => db.q('SELECT * FROM users WHERE email=?').get(email);
  const session = (u) => ({ token: issue(u), user: publicUser(u) });
  const failures = new Map();

  async function create(email, password, name, role) {
    const info = db.q('INSERT INTO users(email, name, pass, role, created) VALUES(?,?,?,?,?)')
      .run(email, name, await hashPassword(password), role, Date.now());
    return { id: Number(info.lastInsertRowid), email, name, role };
  }

  return {
    async signup({ email, password, name } = {}) {
      email = typeof email === 'string' ? email.trim().toLowerCase() : '';
      name = typeof name === 'string' ? name.trim() : '';
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 120) throw new HttpError(400, 'Enter a valid email');
      if (typeof password !== 'string' || password.length < 8 || password.length > 128) throw new HttpError(400, 'Password needs 8 to 128 characters');
      if (!name || name.length > 40 || locallyAbusive(name)) throw new HttpError(400, 'Choose a different name (1 to 40 characters)');
      if (byEmail(email)) throw new HttpError(409, 'That email is already registered');
      try {
        return session(await create(email, password, name, 'fan')); // the role is never read from the request
      } catch (err) {
        if (String(err.message).includes('UNIQUE')) throw new HttpError(409, 'That email is already registered');
        throw err;
      }
    },

    async login({ email, password } = {}, ip = '') {
      email = String(email ?? '').trim().toLowerCase();
      const key = `${ip}|${email}`, now = Date.now();
      const recent = (failures.get(key) ?? []).filter((t) => now - t < 300_000);
      if (recent.length >= 10) throw new HttpError(429, 'Too many failed attempts. Try again in a few minutes.');
      const user = byEmail(email);
      // Hash even for unknown emails so timing does not reveal which exist.
      const ok = await verifyPassword(String(password ?? '').slice(0, 128), user?.pass ?? `${'00'.repeat(16)}:${'00'.repeat(32)}`);
      if (!user || !ok) {
        failures.set(key, [...recent, now]);
        throw new HttpError(401, 'Wrong email or password');
      }
      failures.delete(key);
      return session(user);
    },

    /** The user for a request. The role comes from the database, never from the token. */
    require(req, role) {
      const [head, body, sig] = (req.headers.authorization?.match(/^Bearer (.+)$/)?.[1] ?? '').split('.');
      if (!sig) throw new HttpError(401, 'Sign in required');
      const expected = Buffer.from(sign(`${head}.${body}`)), given = Buffer.from(sig);
      if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw new HttpError(401, 'Invalid token');
      let claims;
      try { claims = JSON.parse(Buffer.from(body, 'base64url')); } catch { throw new HttpError(401, 'Invalid token'); }
      if (claims.exp < Date.now() / 1000) throw new HttpError(401, 'Session expired');
      const user = db.q('SELECT * FROM users WHERE id=?').get(claims.sub);
      if (!user) throw new HttpError(401, 'Unknown user');
      if (role && user.role !== role) throw new HttpError(403, 'Admins only');
      return publicUser(user);
    },

    async seedAdmin(email, password) {
      if (!email || !password) return;
      email = email.trim().toLowerCase();
      if (password.length < 8) throw new Error('ADMIN_PASSWORD needs at least 8 characters');
      // Refuse to promote an account that someone else may have signed up with.
      const existing = byEmail(email);
      if (!existing) await create(email, password, 'Admin', 'admin').catch((e) => { if (!String(e.message).includes('UNIQUE')) throw e; });
      else if (existing.role !== 'admin') console.warn(`ADMIN_EMAIL ${email} already belongs to a fan account; not promoted`);
    },
  };
}
