import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS users(
      id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
      pass TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('fan','admin')), created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS balls(
      match_id TEXT NOT NULL, seq INTEGER NOT NULL, game INTEGER NOT NULL, innings INTEGER NOT NULL,
      over_no INTEGER NOT NULL, data TEXT NOT NULL, commentary TEXT, PRIMARY KEY(match_id, seq));
    CREATE INDEX IF NOT EXISTS balls_innings ON balls(match_id, game, innings, seq);
    CREATE TABLE IF NOT EXISTS predictions(
      id INTEGER PRIMARY KEY, match_id TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id),
      game INTEGER NOT NULL, innings INTEGER NOT NULL, over_no INTEGER NOT NULL, bucket TEXT NOT NULL,
      points INTEGER, status TEXT NOT NULL DEFAULT 'open', created INTEGER NOT NULL,
      UNIQUE(match_id, user_id, game, innings, over_no));
    CREATE TABLE IF NOT EXISTS chat(
      id INTEGER PRIMARY KEY, match_id TEXT NOT NULL, user_id INTEGER NOT NULL, name TEXT NOT NULL,
      text TEXT NOT NULL, ts INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS summaries(
      match_id TEXT NOT NULL, game INTEGER NOT NULL, innings INTEGER NOT NULL,
      data TEXT NOT NULL, PRIMARY KEY(match_id, game, innings));
    CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);
  `);

  const cache = new Map();
  const q = (sql) => cache.get(sql) ?? cache.set(sql, db.prepare(sql)).get(sql);

  /** Run fn inside a write transaction. fn must be synchronous. */
  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };

  const toBall = (row) => ({ ...JSON.parse(row.data), commentary: row.commentary ?? null });

  return {
    q, tx,
    close: () => db.close(),
    lastBall(matchId) {
      const row = q('SELECT data, commentary FROM balls WHERE match_id=? ORDER BY seq DESC LIMIT 1').get(matchId);
      return row ? toBall(row) : null;
    },
    ballsSince: (matchId, since, limit = -1) =>
      q('SELECT data, commentary FROM balls WHERE match_id=? AND seq>? ORDER BY seq LIMIT ?').all(matchId, since, limit).map(toBall),
    inningsBalls: (matchId, game, innings) =>
      q('SELECT data, commentary FROM balls WHERE match_id=? AND game=? AND innings=? ORDER BY seq').all(matchId, game, innings).map(toBall),
  };
}
