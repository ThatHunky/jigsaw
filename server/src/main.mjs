// Entry point: HTTP submit endpoint + Telegram review bot + hourly expiry sweep.

import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.mjs';
import { createHttpServer } from './http.mjs';
import { Store } from './store.mjs';
import { startStats } from './stats.mjs';
import { startSync } from './sync.mjs';
import { createReviewBot } from './telegram.mjs';

/**
 * `extra.routes` is passed through to createHttpServer (see http.mjs).
 * `extra.stats` ({ summary() }) answers the bot's /stats command.
 */
export async function startApp(config = loadConfig(), log = console, extra = {}) {
  const store = new Store(config);
  await store.init();

  let bot = null;
  if (config.tg.token && config.tg.adminChatId) {
    bot = createReviewBot({ config, store, stats: extra.stats ?? null, log });
  } else {
    log.warn('[tg] TG_BOT_TOKEN / TG_ADMIN_CHAT_ID not set: submissions queue up with no review channel');
  }

  const server = createHttpServer({
    config,
    store,
    log,
    routes: extra.routes,
    onSubmitted: (rec) => bot?.notify(rec).catch((e) => log.error(`[tg] notify ${rec.id}: ${e.message}`)),
  });
  await new Promise((resolve) => server.listen(config.port, config.host, resolve));
  const { port } = server.address();
  log.info(`[http] listening on ${config.host}:${port}`);
  bot?.start();

  const sweep = async () => {
    try {
      const gone = await store.expirePending(config.pendingTtlDays * 24 * 3600_000);
      if (gone.length) log.info(`[sweep] expired ${gone.join(', ')}`);
      await bot?.renotifyMissing();
    } catch (e) {
      log.error(`[sweep] ${e.message}`);
    }
  };
  await sweep();
  const timer = setInterval(sweep, 3600_000).unref();

  return {
    store,
    url: `http://${config.host}:${port}`,
    async stop() {
      clearInterval(timer);
      await bot?.stop();
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const config = loadConfig();
  // Telegram login + progress sync (src/sync.mjs): /api/auth/*, /api/me, /api/logout, /api/progress.
  const sync = startSync(config);
  // Anonymous play statistics (src/stats.mjs): /api/stats/*, and /stats in the bot.
  const stats = startStats(config);
  const routes = async (req, res, path) => (await sync.handle(req, res, path)) || stats.handle(req, res, path);
  const app = await startApp(config, console, { routes, stats });
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.once(sig, async () => {
      await app.stop();
      sync.close();
      stats.close();
      process.exit(0);
    });
  }
}
