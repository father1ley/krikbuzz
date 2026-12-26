import { createApp } from './app.js';

const env = process.env;
const app = await createApp({
  dbPath: env.DB_PATH || 'data/krikbuzz.db',
  ballMs: Math.min(3000, Math.max(200, Number(env.BALL_MS) || 2500)),
  overs: Math.max(1, Number(env.OVERS) || 5),
  redisUrl: env.REDIS_URL,
});
const port = await app.listen(Number(env.PORT) || 3000);
console.log(`Krikbuzz Live on http://localhost:${port} (AI: ${app.llm.name ?? 'off, using templates'})`);
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => app.close().then(() => process.exit(0)));
