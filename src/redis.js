// Tiny Redis client (RESP2): enough for pub/sub, a leader lock and a shared rate limit.
import { connect } from 'node:net';

const encode = (args) =>
  `*${args.length}\r\n` + args.map((a) => `$${Buffer.byteLength(String(a))}\r\n${a}\r\n`).join('');

/** Parse one reply starting at `at`; returns [value, next] or null if incomplete. */
export function parseReply(buf, at = 0) {
  const eol = buf.indexOf('\r\n', at);
  if (eol < 0) return null;
  const type = String.fromCharCode(buf[at]);
  const line = buf.toString('utf8', at + 1, eol);
  let next = eol + 2;
  if (type === '+') return [line, next];
  if (type === '-') return [new Error(line), next];
  if (type === ':') return [Number(line), next];
  if (type === '$') {
    const n = Number(line);
    if (n < 0) return [null, next];
    if (buf.length < next + n + 2) return null;
    return [buf.toString('utf8', next, next + n), next + n + 2];
  }
  const items = [];
  for (let i = 0; i < Number(line); i++) {
    const item = parseReply(buf, next);
    if (!item) return null;
    items.push(item[0]);
    next = item[1];
  }
  return [items, next];
}

function connection(url, { onReply, onConnect }) {
  const { hostname, port, password, username } = new URL(url);
  let socket, buf, stopped = false, skip = 0;
  const open = () => {
    buf = Buffer.alloc(0);
    socket = connect(Number(port || 6379), hostname);
    socket.on('connect', () => {
      skip = password ? 1 : 0;
      if (password) socket.write(encode(['AUTH', ...(username ? [username] : []), decodeURIComponent(password)]));
      onConnect?.();
    });
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      let parsed, at = 0;
      while ((parsed = parseReply(buf, at))) { at = parsed[1]; if (skip) skip--; else onReply(parsed[0]); }
      buf = buf.subarray(at);
    });
    socket.on('error', (e) => console.error('redis:', e.message));
    socket.on('close', () => { onReply(null, true); if (!stopped) setTimeout(open, 500); });
  };
  open();
  return {
    send: (args) => !socket.connecting && socket.writable && (socket.write(encode(args)), true),
    close: () => { stopped = true; socket.destroy(); },
  };
}

export function createRedis(url) {
  const pending = [];
  const handlers = new Map();
  const commands = connection(url, {
    onReply: (value, closed) => {
      if (closed) return pending.splice(0).forEach((p) => p.reject(new Error('redis disconnected')));
      const p = pending.shift();
      if (!p) return;
      value instanceof Error ? p.reject(value) : p.resolve(value);
    },
  });
  const subscriber = connection(url, {
    onReply: (v) => { if (Array.isArray(v) && v[0] === 'message') handlers.get(v[1])?.(v[2]); },
    onConnect: () => { for (const channel of handlers.keys()) subscriber.send(['SUBSCRIBE', channel]); },
  });
  const command = (...args) => new Promise((resolve, reject) => {
    const entry = { resolve, reject };
    pending.push(entry);
    if (!commands.send(args)) { pending.splice(pending.indexOf(entry), 1); reject(new Error('redis unavailable')); }
  });
  return {
    command,
    subscribe(channel, handler) { handlers.set(channel, handler); subscriber.send(['SUBSCRIBE', channel]); },
    close() { commands.close(); subscriber.close(); },
  };
}
