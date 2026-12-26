# Krikbuzz Live

Real-time cricket match centre. Node 22.13+, **no npm dependencies**, SQLite for storage, Redis only if you run more than one instance.

## Run

```sh
ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='a-long-password' npm start   # http://localhost:3000
npm test                                   # unit and contract tests
npm run load -- http://localhost:3000      # 50 clients, ordering, latency, resume
docker compose up --build                  # two instances + Redis on ports 3001 and 3002
```

Settings are listed in `.env.example`. With no LLM key the app still runs: commentary, moderation and Q&A use the built-in rules.

## Deploy

Deploy the `Dockerfile` to any host that supports WebSockets and long-running processes (Railway, Render, Fly.io, a VM). Set `ADMIN_EMAIL`, `ADMIN_PASSWORD`, one LLM key, and mount a persistent volume at `/app/data`. Without the volume, users and history are lost on every redeploy. Do not use a host that sleeps when idle: the match must keep running.

## Architecture

```
browser ── HTTP ──▶ API (app.js) ──▶ SQLite  (users, balls, predictions, chat, summaries)
   ▲                  │  ▲
   └──── /ws ◀── hub.js  └── match.js: simulator, over lock, scoring
                  ▲ Redis pub/sub between instances; one leader bowls
ball ─▶ stored ─▶ broadcast ─▶ then, separately: commentary, leaderboard, summary
```

| File | Job |
|---|---|
| `src/scoring.js` | pure cricket rules |
| `src/match.js` | one transaction per delivery; predictions and leaderboard |
| `src/hub.js`, `src/ws.js` | fan-out and replay; WebSocket protocol |
| `src/ask.js`, `commentary.js`, `moderation.js`, `summary.js`, `llm.js` | AI features and guardrails |
| `src/redis.js` | pub/sub, leader lock, shared rate limit |

## API notes

- Overs are numbered from 1. `nextOver` (on the match and on each ball) is the only over open for predictions.
- `bucket` is the string `"0-5"`, `"6-10"` or `"11+"`. A wide or no-ball as first delivery starts, and locks, the over.
- If an innings ends part-way through an over, that over is scored on the runs made. Overs never bowled are void.
- Demo format is 5 overs a side (`OVERS`), looping. `seq` never resets.
- WebSocket message types: `ball`, `commentary` (`forSeq`), `chat`, `leaderboard`, `summary`. Without `since` you get live balls only.
- `POST .../simulate` (admin) takes `{ "count": 1..36 }`.
- Balls older than the last 200 games are deleted.

## Walkthrough

### How does a reconnecting fan get missed balls?

The client reconnects with `?since=<last seq>`. The hub pages through stored balls after that number, and only when a query returns nothing does it add the client to the live set, with no `await` in between, so no ball can slip past. Each client also has a `lastSeq`: a repeat is skipped, and a jump (a lost Redis message) is filled from the database. Slow consumers are disconnected and resume the same way. Commentary arrives after its ball, so the client also re-reads the last few balls on reconnect.

### How do you stop the AI inventing stats?

- **Ask:** the model never writes the answer. Code computes every number from stored balls and writes the sentence. A question with any word or condition the parser does not handle is refused, so a qualifier is never silently dropped. With an LLM key, an unrecognised question may be *rephrased* into a supported one; the rephrasing is re-parsed and shown as `interpretedAs`. Residual risk: the model could rephrase into the wrong question. It still cannot produce a number.
- **Commentary and summaries:** the model sees only that ball's (or innings') data. Output with an unsupported number, another player's name or a false wicket is replaced by a template. This is a filter, not a proof: an unsupported adjective or claim without numbers can pass.

### What breaks first at 100,000 fans?

1. **WebSocket fan-out.** One Node process sends each frame in a loop. In a local test 2,000 clients on one instance all received every ball, with a worst case just under 1 s (load generator on the same machine). So do not assume more than about 2,000 per instance without measuring: 100k needs roughly 50 or more instances behind a load balancer.
2. **SQLite.** It is one file on one machine. Multiple hosts need Postgres; this code does not include that adapter.
3. **Request spikes.** At the end of each over, signed-in fans refetch their predictions, and predictions and chat all write to one database. Push results over the socket, queue writes, and cache the leaderboard.
4. **Reconnect storms.** A deploy drops everyone at once. Clients back off with jitter; replay should also be served from an in-memory ring buffer.
5. **Chat fan-out** grows with fans × messages. Shard into rooms and batch.

## Known limits

- Moderation without an LLM key is a word list and misses anything subtle. With a key, a model timeout lets a message through if the list did.
- `GET /balls?since=0` returns all retained history. Paginate for production.
- Login throttling is per instance and uses the socket address, which is the proxy's address on most hosts.
- Voice input needs a browser with speech recognition. No web push.
