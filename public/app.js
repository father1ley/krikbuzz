const API = '/api/matches/demo';
const $ = (s) => document.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...kids.filter((k) => k != null));
  return node; // text is always set as text, never HTML
};
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(`kb:${k}`)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(`kb:${k}`, JSON.stringify(v)); } catch { /* private mode */ } },
};

let session = store.get('session');
let lastSeq = 0, nextOver = null, feedBalls = [], mine = [];

async function api(path, body) {
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { ...(body && { 'content-type': 'application/json' }), ...(session && { authorization: `Bearer ${session.token}` }) },
    body: body && JSON.stringify(body),
  }).catch(() => { throw new Error('You appear to be offline'); });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && session && !path.includes('/auth/')) setSession(null);
  if (!res.ok) throw Object.assign(new Error(data.error || 'Request failed'), { status: res.status });
  return data;
}

// ---------- scoreboard and feed ----------
const label = (b) => (b.wicket ? 'W' : b.extraType === 'wide' ? 'wd' : b.extraType === 'noball' ? 'nb' : String(b.runsBat));
const tone = (s) => (s === 'W' ? 'rW' : s === '4' ? 'r4' : s === '6' ? 'r6' : '');

function renderScore(s) {
  const person = (p, star) => p && el('span', { textContent: `${p.name}${star ? '*' : ''} ${p.runs} (${p.balls})` });
  const chase = s.result ?? (s.target ? `Target ${s.target} · need ${s.need} off ${s.ballsLeft} · RRR ${s.requiredRate ?? '–'}` : `${s.maxOvers} overs a side`);
  $('#score').replaceChildren(
    el('p', { className: 'team', textContent: `${s.battingTeam} v ${s.bowlingTeam}` }),
    el('div', { className: 'total' }, el('strong', { textContent: `${s.runs}/${s.wickets}` }), el('span', { textContent: `${s.overs} ov · RR ${s.runRate.toFixed(2)}` })),
    el('p', { className: 'meta', textContent: chase }),
    el('p', { className: 'players' }, person(s.striker, true), person(s.nonStriker),
      s.bowler && el('span', { className: 'muted', textContent: `${s.bowler.name} ${s.bowler.wickets}/${s.bowler.runs} (${s.bowler.overs})` })),
    el('div', { className: 'over', ariaLabel: `This over: ${s.thisOver.join(', ') || 'no balls yet'}`, role: 'img' },
      ...s.thisOver.map((x) => el('span', { className: `dot ${tone(x)}`, textContent: x }))),
  );
}

function feedItem(b) {
  const chip = label(b);
  const li = el('li', {},
    el('span', { className: 'at', textContent: `${b.over - 1}.${b.ball}` }),
    el('span', { className: `dot ${tone(chip)}`, textContent: chip }),
    el('p', { textContent: b.commentary || `${b.bowler} to ${b.batter}` }));
  li.dataset.seq = b.seq;
  return li;
}

function addBalls(balls) {
  for (const b of balls) {
    if (b.seq <= lastSeq) { if (b.commentary) setCommentary(b.seq, b.commentary); continue; }
    lastSeq = b.seq;
    feedBalls = [...feedBalls, b].slice(-40);
    $('#feed').prepend(feedItem(b));
    while ($('#feed').children.length > 40) $('#feed').lastChild.remove();
  }
  const latest = feedBalls.at(-1);
  $('#feed-empty').hidden = Boolean(latest);
  if (!latest) { $('#feed-empty').textContent = 'Waiting for the first ball.'; return; }
  renderScore(latest.score);
  setNextOver(latest.nextOver);
  store.set('balls', feedBalls);
}

function setCommentary(seq, text) {
  const p = $(`#feed li[data-seq="${seq}"] p`);
  if (p) p.textContent = text;
  const ball = feedBalls.find((b) => b.seq === seq);
  if (ball) ball.commentary = text;
}

// Screen readers hear the moments that matter, not all 24 balls a minute.
function announce(b) {
  const s = b.score;
  const event = b.wicket ? `Wicket, ${b.wicket.playerOut}.` : b.runsBat >= 4 ? `${b.runsBat === 6 ? 'Six' : 'Four'} by ${b.batter}.` : b.legal && b.ball === 6 ? `End of over ${b.over}.` : '';
  if (event) $('#announce').textContent = `${event} ${s.battingTeam} ${s.runs} for ${s.wickets}.`;
}

function showSummary(s) {
  $('#summary').replaceChildren(el('article', { className: 'summary' },
    el('h2', { textContent: `Innings ${s.innings} summary · ${s.team}` }), el('p', { textContent: s.text }),
    el('ul', {}, ...s.highlights.map((h) => el('li', { textContent: h })))));
}

// ---------- live connection ----------
let socket, retry = 0;
const status = (text, bad) => { $('#conn').textContent = text; $('#conn').classList.toggle('bad', Boolean(bad)); };

function connect() {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  socket = new WebSocket(`${scheme}://${location.host}/ws?matchId=demo&since=${lastSeq}`);
  socket.onopen = () => {
    retry = 0;
    status('● Live');
    // Commentary that landed while we were away is picked up here.
    api(`${API}/balls?since=${Math.max(0, lastSeq - 12)}`).then((r) => r.balls.forEach((b) => b.commentary && setCommentary(b.seq, b.commentary))).catch(() => {});
    refreshSocial();
  };
  socket.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.type === 'ball' && m.seq > lastSeq) { addBalls([m]); announce(m); if (m.legal && m.ball === 6 && !$('#p-card').hidden) loadCard(); }
    else if (m.type === 'commentary') setCommentary(m.forSeq, m.text);
    else if (m.type === 'chat') addChat(m);
    else if (m.type === 'leaderboard') { renderBoard(m.leaderboard); loadMine(); }
    else if (m.type === 'summary') showSummary(m);
  };
  socket.onclose = () => {
    status('Reconnecting…', true);
    // Back off with jitter so a server restart does not bring everyone back at once.
    setTimeout(connect, Math.min(10000, 500 * 2 ** retry++) * (0.5 + Math.random()));
  };
}

async function start() {
  try {
    const { match } = await api(API);
    const { balls } = await api(`${API}/balls?since=${Math.max(0, match.seq - 40)}`);
    renderScore(match.score);
    setNextOver(match.nextOver);
    addBalls(balls);
    connect();
    loadCard();
    api(`${API}/summaries`).then((r) => r.summaries[0] && showSummary(r.summaries[0])).catch(() => {});
  } catch (err) {
    const cached = store.get('balls');
    if (cached?.length) { addBalls(cached); loadCard(); status('Offline · saved score', true); }
    else {
      $('#score').replaceChildren(el('p', { textContent: `Could not load the match. ${err.message}.` }), el('button', { textContent: 'Try again', onclick: () => location.reload() }));
      $('#feed-empty').textContent = 'Nothing to show yet.';
      status('Offline', true);
    }
    addEventListener('online', () => location.reload(), { once: true });
  }
}

// ---------- scorecard (works offline) ----------
function table(head, rows) {
  return el('table', {}, el('thead', {}, el('tr', {}, ...head.map((h) => el('th', { textContent: h })))),
    el('tbody', {}, ...rows.map((r) => el('tr', {}, ...r.map((c) => el('td', { textContent: c }))))));
}

async function loadCard() {
  let card = store.get('card'), saved = true;
  try { card = await api(`${API}/scorecard`); card.at = Date.now(); store.set('card', card); saved = false; } catch { /* use the saved copy */ }
  if (!card) return $('#card').replaceChildren(el('p', { className: 'empty', textContent: 'No scorecard saved yet.' }));
  $('#card').replaceChildren(
    el('p', { className: 'muted', textContent: `${saved ? 'Saved copy' : 'As of'} ${new Date(card.at).toLocaleTimeString()}. Updates after each over.` }),
    ...card.innings.flatMap((i) => [
      el('h2', { textContent: `${i.team} ${i.runs}/${i.wickets} (${i.overs} ov)` }),
      table(['Batter', 'R', 'B', '4s', '6s'], i.batting.map((b) => [`${b.name} · ${b.out ?? 'not out'}`, b.runs, b.balls, b.fours, b.sixes])),
      el('p', { className: 'muted', textContent: `Extras ${i.extras}` }),
      table(['Bowler', 'O', 'R', 'W'], i.bowling.map((b) => [b.name, b.overs, b.runs, b.wickets])),
    ]));
}

// ---------- predictions ----------
const sameOver = (a, b) => a && b && a.game === b.game && a.innings === b.innings && a.over === b.over;

function setNextOver(n) {
  if (!n) return;
  const changed = !sameOver(n, nextOver);
  nextOver = n;
  $('#pred-title').textContent = `Innings ${n.innings}, over ${n.over}`;
  if (changed) { $('#pred-msg').textContent = ''; paintChoice(); }
}

function paintChoice() {
  const chosen = mine.find((p) => sameOver(p, nextOver));
  for (const b of document.querySelectorAll('[data-bucket]')) {
    b.setAttribute('aria-pressed', String(chosen?.bucket === b.dataset.bucket));
    b.disabled = Boolean(chosen);
  }
}

async function loadMine() {
  mine = session ? await api(`${API}/predictions/me`).then((r) => r.predictions).catch(() => mine) : [];
  paintChoice();
  $('#mine').replaceChildren(...mine.slice(0, 5).map((p) => el('li', {
    textContent: `Innings ${p.innings}, over ${p.over}: ${p.bucket} — ${p.status === 'open' ? 'waiting' : p.status === 'void' ? 'over not bowled' : `${p.points} points`}`,
  })));
}

function renderBoard(rows) {
  $('#lb-empty').hidden = rows.length > 0;
  $('#lb').hidden = !rows.length;
  $('#lb tbody').replaceChildren(...rows.map((r) => el('tr', { className: r.userId === session?.user.id ? 'me' : '' },
    ...[r.rank, r.name, r.exact, r.points].map((c) => el('td', { textContent: c })))));
}

document.querySelector('.buckets').addEventListener('click', async (e) => {
  const bucket = e.target.closest('[data-bucket]')?.dataset.bucket;
  if (!bucket || !nextOver) return;
  if (!session) return openAuth();
  try {
    await api(`${API}/predictions`, { innings: nextOver.innings, over: nextOver.over, bucket });
    $('#pred-msg').textContent = `Locked in: ${bucket} runs.`;
  } catch (err) { $('#pred-msg').textContent = err.message; }
  await loadMine();
  api(`${API}/leaderboard`).then((r) => renderBoard(r.leaderboard)).catch(() => {});
});

// ---------- chat ----------
const seenChat = new Set();
function addChat(m) {
  if (seenChat.has(m.id)) return;
  seenChat.add(m.id);
  const list = $('#chat');
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  list.append(el('li', {}, el('b', { textContent: m.name }), el('span', { textContent: m.text })));
  while (list.children.length > 100) list.firstChild.remove();
  if (atBottom) list.scrollTop = list.scrollHeight;
  $('#chat-empty').hidden = true;
}

function refreshSocial() {
  api(`${API}/chat`).then((r) => r.messages.forEach(addChat)).catch(() => { $('#chat-empty').textContent = 'Chat could not load.'; });
  api(`${API}/leaderboard`).then((r) => renderBoard(r.leaderboard)).catch(() => { $('#lb-empty').textContent = 'Leaderboard could not load.'; });
  loadMine();
}

$('#chat-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!session) return openAuth();
  const input = $('#chat-input'), button = e.submitter;
  $('#chat-msg').textContent = '';
  button.disabled = true;
  const text = input.value;
  try {
    addChat((await api(`${API}/chat`, { text })).message);
    if (input.value === text) input.value = ''; // keep anything typed while sending
  }
  catch (err) { $('#chat-msg').textContent = err.message; }
  button.disabled = false;
});

// ---------- ask (text and voice) ----------
async function askQuestion(question, spoken) {
  if (!session) return openAuth();
  const answer = el('span', { textContent: 'Checking the scorebook…' });
  const item = el('li', {}, el('small', { textContent: question }), answer);
  $('#answers').prepend(item);
  try {
    const r = await api(`${API}/ask`, { question });
    answer.textContent = r.answer;
    if (spoken && window.speechSynthesis) speechSynthesis.speak(new SpeechSynthesisUtterance(r.answer));
  } catch (err) { answer.textContent = err.message; }
}
$('#ask-form').addEventListener('submit', (e) => { e.preventDefault(); askQuestion($('#ask-input').value); $('#ask-input').value = ''; });
$('#examples').addEventListener('click', (e) => e.target.matches('button') && askQuestion(e.target.textContent));

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
if (Recognition) {
  const mic = $('#mic');
  mic.hidden = false;
  mic.onclick = () => {
    const rec = new Recognition();
    rec.lang = 'en-IN';
    rec.onresult = (e) => askQuestion(e.results[0][0].transcript, true);
    rec.onerror = () => $('#answers').prepend(el('li', { textContent: 'Could not hear that. Check microphone access or type instead.' }));
    rec.onend = () => { mic.disabled = false; };
    mic.disabled = true;
    rec.start();
  };
}

// ---------- tabs ----------
const tabs = [...document.querySelectorAll('[role=tab]')];
function select(tab) {
  for (const t of tabs) {
    const on = t === tab;
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
    document.getElementById(t.getAttribute('aria-controls')).hidden = !on;
  }
  if (tab.id === 't-card') loadCard();
  if (tab.id === 't-chat') $('#chat').scrollTop = $('#chat').scrollHeight;
}
tabs.forEach((t, i) => {
  t.onclick = () => select(t);
  t.onkeydown = (e) => {
    const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    const next = tabs[(to + tabs.length) % tabs.length];
    select(next);
    next.focus();
  };
});

// ---------- account ----------
let signingUp = false;
const openAuth = () => { $('#auth-msg').textContent = ''; $('#auth').showModal(); };

function setSession(s) {
  session = s;
  store.set('session', s);
  $('#account').textContent = s ? `Sign out ${s.user.name.split(' ')[0]}` : 'Sign in';
  loadMine();
}

$('#account').onclick = () => (session ? setSession(null) : openAuth());
$('#auth-close').onclick = () => $('#auth').close();
$('#auth-switch').onclick = () => {
  signingUp = !signingUp;
  $('#name-row').hidden = !signingUp;
  $('#auth-title').textContent = $('#auth-go').textContent = signingUp ? 'Create account' : 'Sign in';
  $('#auth-switch').textContent = signingUp ? 'Have an account? Sign in' : 'New here? Create an account';
};
$('#auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#auth-msg').textContent = '';
  try {
    setSession(await api(`/api/auth/${signingUp ? 'signup' : 'login'}`, Object.fromEntries(new FormData(e.target))));
    $('#auth').close();
    e.target.reset();
  } catch (err) { $('#auth-msg').textContent = err.message; }
});

addEventListener('offline', () => status('Offline', true));
setSession(session);
start();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

// ---------- light / dark mode ----------
const dark = matchMedia('(prefers-color-scheme: dark)');
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const isDark = theme === 'dark';
  $('#theme').textContent = isDark ? '☀️' : '🌙';
  $('#theme').setAttribute('aria-label', `Switch to ${isDark ? 'light' : 'dark'} mode`);
  document.querySelector('meta[name=theme-color]').content = isDark ? '#101213' : '#e9eef0';
}
applyTheme(store.get('theme') ?? (dark.matches ? 'dark' : 'light'));
$('#theme').onclick = () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  store.set('theme', next);
  applyTheme(next);
};
dark.addEventListener('change', (e) => store.get('theme') ?? applyTheme(e.matches ? 'dark' : 'light'));

// ---------- chat and AI bubbles (one open at a time) ----------
const popups = {
  chat: { panel: $('#chat-panel'), bubble: $('#chat-bubble'), input: $('#chat-input'), name: 'fan chat' },
  ask: { panel: $('#ask-panel'), bubble: $('#ask-bubble'), input: $('#ask-input'), name: 'Ask the match' },
};
function setPopup(key, open) {
  const p = popups[key];
  p.panel.hidden = !open;
  p.bubble.setAttribute('aria-expanded', String(open));
  p.bubble.setAttribute('aria-label', `${open ? 'Close' : 'Open'} ${p.name}`);
}
function togglePopup(key, open) {
  if (open) Object.keys(popups).forEach((other) => other !== key && setPopup(other, false));
  setPopup(key, open);
  const p = popups[key];
  if (!open) return p.bubble.focus();
  if (key === 'chat') {
    $('#chat-badge').hidden = true;
    $('#chat').scrollTop = $('#chat').scrollHeight;
  }
  p.input.focus();
}
for (const [key, p] of Object.entries(popups)) {
  p.bubble.onclick = () => togglePopup(key, p.panel.hidden);
  $(`#${key}-close`).onclick = () => togglePopup(key, false);
  p.panel.addEventListener('keydown', (e) => e.key === 'Escape' && togglePopup(key, false));
}
// Red dot for messages that arrive while the chat is closed (not for the history loaded at start).
const opened = Date.now();
new MutationObserver(() => {
  if (popups.chat.panel.hidden && Date.now() - opened > 3000) $('#chat-badge').hidden = false;
}).observe($('#chat'), { childList: true });