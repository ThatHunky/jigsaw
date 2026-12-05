import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Reads the service configuration from environment variables (see .env.example). */
export function loadConfig(env = process.env) {
  const num = (key, dflt) => {
    const v = env[key];
    if (v === undefined || v === '') return dflt;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(`${key} must be a number, got ${JSON.stringify(v)}`);
    return n;
  };
  const list = (v) => (v || '').split(',').map((s) => s.trim()).filter(Boolean);

  const dataDir = resolve(env.DATA_DIR || join(SERVER_ROOT, 'data'));
  const adminChatId = (env.TG_ADMIN_CHAT_ID || '').trim();

  return {
    host: env.HOST || '127.0.0.1',
    port: num('PORT', 4330),
    // Never served: uploads waiting for review.
    pendingDir: join(dataDir, 'pending'),
    // Served by Caddy at /community/: approved renditions + manifest.json.
    communityDir: join(dataDir, 'community'),
    maxBodyBytes: num('MAX_BODY_BYTES', 8 * 1024 * 1024),
    // Header carrying the real client IP ('' = use the TCP peer address).
    ipHeader: (env.IP_HEADER ?? 'x-real-ip').trim().toLowerCase(),
    allowedOrigins: list(env.ALLOWED_ORIGINS ?? 'https://jigsaw.dobrovolskyi.com.ua'),
    perIpPerHour: num('PER_IP_PER_HOUR', 5),
    perIpPerDay: num('PER_IP_PER_DAY', 15),
    globalPerHour: num('GLOBAL_PER_HOUR', 60),
    maxPending: num('MAX_PENDING', 200),
    maxConcurrentDecodes: num('MAX_CONCURRENT_DECODES', 3),
    pendingTtlDays: num('PENDING_TTL_DAYS', 30),
    tg: {
      token: (env.TG_BOT_TOKEN || '').trim(),
      apiBase: (env.TG_API_BASE || 'https://api.telegram.org').replace(/\/+$/, ''),
      adminChatId,
      adminUserIds: list(env.TG_ADMIN_USER_IDS || adminChatId),
      pollTimeout: num('TG_POLL_TIMEOUT', 25),
      retryDelayMs: num('TG_RETRY_DELAY_MS', 5000),
    },
  };
}
