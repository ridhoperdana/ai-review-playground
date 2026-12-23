import { fileURLToPath } from 'node:url';
import { createClaude } from './lib/claude.js';
import { createApp } from './lib/app.js';
import { createGitHub } from './lib/github.js';
import { openStore } from './lib/store.js';

const port = Number(process.env.PORT ?? 4777);
const dbPath = process.env.DB_PATH ?? fileURLToPath(new URL('./data/reviews.db', import.meta.url));

const claude = createClaude();
const app = createApp({
  store: openStore(dbPath),
  github: createGitHub({ baseUrl: process.env.GITHUB_API_URL }),
  claude,
  rulesPath: fileURLToPath(new URL('./rules.md', import.meta.url)),
});

// Don't leave Claude running, and using tokens, after the server is gone.
process.on('exit', () => claude.stopAll());
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit());

app.on('error', (err) => {
  console.error(err.code === 'EADDRINUSE' ? `Port ${port} is in use. Try: PORT=4800 npm start` : err);
  process.exit(1);
});
app.listen(port, '127.0.0.1', () => console.log(`AI review playground: http://localhost:${port}`));
