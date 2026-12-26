// Minimal RFC 6455 server side: text out, control frames in. Clients send no data we need.
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_IN = 4096;
const MAX_BUFFERED = 4 * 1024 * 1024;

export function encodeFrame(opcode, payload) {
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x80 | opcode, n])
    : n < 65536 ? Buffer.from([0x80 | opcode, 126, n >> 8, n & 255])
    : Buffer.alloc(10);
  if (n >= 65536) { head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([head, payload]);
}

export const textFrame = (obj) => encodeFrame(1, Buffer.from(JSON.stringify(obj)));

class Connection extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.alive = true;
    this.closed = false;
    let buf = Buffer.alloc(0);
    socket.setNoDelay(true);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2 && !this.closed) {
        const opcode = buf[0] & 0x0f;
        const masked = buf[1] & 0x80;
        let len = buf[1] & 0x7f, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) return this.destroy();
        if (!masked || len > MAX_IN) return this.destroy();
        if (buf.length < off + 4 + len) return;
        const mask = buf.subarray(off, off + 4);
        const payload = Buffer.from(buf.subarray(off + 4, off + 4 + len));
        for (let i = 0; i < len; i++) payload[i] ^= mask[i % 4];
        buf = buf.subarray(off + 4 + len);
        if (opcode === 8) { this.raw(encodeFrame(8, payload.subarray(0, 2))); socket.end(); this.closeOnce(); }
        else if (opcode === 9) this.raw(encodeFrame(10, payload));
        else if (opcode === 10) this.alive = true;
      }
    });
    socket.on('close', () => this.closeOnce());
    socket.on('error', () => this.destroy());
    socket.on('end', () => this.destroy());
  }

  /** Write a pre-encoded frame. A consumer that falls too far behind is dropped; it resumes with ?since. */
  raw(frame) {
    if (this.closed || this.socket.destroyed) return false;
    if (this.socket.writableLength > MAX_BUFFERED) { this.destroy(); return false; }
    return this.socket.write(frame);
  }

  ping() {
    if (!this.alive) return this.destroy();
    this.alive = false;
    this.raw(encodeFrame(9, Buffer.alloc(0)));
  }

  destroy() { this.socket.destroy(); this.closeOnce(); }
  closeOnce() { if (!this.closed) { this.closed = true; this.emit('close'); } }
}

export function acceptWebSocket(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (req.headers.upgrade?.toLowerCase() !== 'websocket' || !key || req.headers['sec-websocket-version'] !== '13') {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return null;
  }
  const accept = createHash('sha1').update(key + GUID).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  return new Connection(socket);
}
