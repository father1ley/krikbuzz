// Fan-out hub. Invariant: each client receives ball seqs contiguously and in order.
// Anything missing (reconnect, lost pub/sub message) is filled from the database.
import { textFrame } from './ws.js';

const PAGE = 200;

export function createHub(db) {
  const rooms = new Map(); // matchId -> Set<client>
  const room = (id) => rooms.get(id) ?? rooms.set(id, new Set()).get(id);

  const drained = (conn) => new Promise((resolve) => {
    const done = () => { conn.socket.off('drain', done); conn.off('close', done); resolve(); };
    conn.socket.on('drain', done);
    conn.on('close', done);
  });

  /** since === null means "live only": no replay. */
  async function join(conn, matchId, since) {
    const client = { conn, lastSeq: since ?? db.lastBall(matchId)?.seq ?? 0, live: false };
    conn.on('close', () => room(matchId).delete(client));
    while (!conn.closed) {
      const balls = db.ballsSince(matchId, client.lastSeq, PAGE);
      if (!balls.length) break;
      let flushed = true;
      for (const b of balls) { flushed = conn.raw(textFrame(b)); client.lastSeq = b.seq; }
      if (!flushed && !conn.closed) await drained(conn);
    }
    // No await between the last empty query and this line, so no ball can slip through.
    if (!conn.closed) { client.live = true; room(matchId).add(client); }
  }

  function publishBall(ball) {
    const clients = room(ball.matchId);
    const frame = textFrame(ball); // encoded once for everyone
    for (const c of clients) {
      if (ball.seq <= c.lastSeq) continue;
      if (ball.seq > c.lastSeq + 1) {
        for (const missed of db.ballsSince(ball.matchId, c.lastSeq)) { c.conn.raw(textFrame(missed)); c.lastSeq = missed.seq; }
      } else {
        c.conn.raw(frame);
        c.lastSeq = ball.seq;
      }
    }
  }

  function publish(matchId, message) {
    if (message.type === 'ball') return publishBall(message);
    const frame = textFrame(message);
    for (const c of room(matchId)) c.conn.raw(frame);
  }

  return { join, publish, size: (id) => room(id).size };
}
