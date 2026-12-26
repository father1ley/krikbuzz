// Usage: node scripts/load.js [url...]  (several URLs spread clients over instances)
// Env: CLIENTS=50 DURATION=30. Checks every client gets every ball once, in order, and how late.
const urls = process.argv.slice(2).length ? process.argv.slice(2) : ['http://localhost:3000'];
const CLIENTS = Number(process.env.CLIENTS ?? 50);
const SECONDS = Number(process.env.DURATION ?? 30);

const head = (await (await fetch(`${urls[0]}/api/matches`)).json()).matches[0].seq;
const clients = Array.from({ length: CLIENTS }, (_, i) => {
  const c = { seqs: [], late: [], arrived: new Map() };
  const base = urls[i % urls.length].replace(/^http/, 'ws');
  const open = (since) => {
    const ws = new WebSocket(`${base}/ws?matchId=demo&since=${since}`);
    ws.onmessage = ({ data }) => {
      const m = JSON.parse(data);
      if (m.type !== 'ball') return;
      c.seqs.push(m.seq);
      c.arrived.set(m.seq, Date.now());
      if (!c.replaying || Date.now() - c.back > 1000) c.late.push(Date.now() - m.ts);
    };
    c.ws = ws;
  };
  open(head);
  // Every 5th client drops for 6 s and resumes from its last seq.
  if (i % 5 === 0) {
    setTimeout(() => {
      c.ws.close();
      setTimeout(() => { c.replaying = true; c.back = Date.now(); open(c.seqs.at(-1) ?? head); }, 6000);
    }, SECONDS * 300);
  }
  return c;
});

await new Promise((r) => setTimeout(r, SECONDS * 1000));
let gaps = 0;
for (const c of clients) { c.ws.close(); c.seqs.forEach((s, i) => { if (s !== head + i + 1) gaps++; }); }
const late = clients.flatMap((c) => c.late).sort((a, b) => a - b);
// The ball timestamp comes from the server clock, so also report skew-free spread between clients.
const spread = Math.max(...[...clients[1].arrived.keys()].map((seq) => {
  const t = clients.filter((c, i) => i % 5 && c.arrived.has(seq)).map((c) => c.arrived.get(seq));
  return Math.max(...t) - Math.min(...t);
}));
const counts = clients.map((c) => c.seqs.length);
const result = { clients: CLIENTS, ballsMin: Math.min(...counts), ballsMax: Math.max(...counts), orderErrors: gaps,
  latencyMsP50: late[late.length >> 1], latencyMsMax: late.at(-1), spreadBetweenClientsMsMax: spread };
console.log(result);
process.exit(gaps || result.latencyMsMax > 1000 || !result.ballsMin ? 1 : 0);
