// Review channel: a dedicated Telegram bot, long polling (no webhook, no
// public route). Each submission is sent to the admin chat as a photo with
// Approve / Reject buttons; a published one gets an Unpublish button.
//
// Only callbacks and commands from TG_ADMIN_USER_IDS (default: the TG_ADMIN_CHAT_ID
// list) act. Several review chats are supported: each gets every submission,
// and a decision in one marks the copies in the others.
//
// An admin can also add pictures directly: send the bot a photo (or an image file)
// in a review chat, with an optional caption as its title. It is published at once.

import { cleanText } from './http.mjs';
import { ImageError, MIN_W, normalizeOwnerImage, reviewPreview } from './images.mjs';
import { ID_RE } from './store.mjs';

// Bot API getFile serves files up to 20 MB.
const MAX_DOWNLOAD = 20 * 1024 * 1024;

class TgError extends Error {
  constructor(method, status, body) {
    super(`telegram ${method}: ${status} ${body?.description ?? ''}`.trim());
    this.status = status;
  }
}

export function createTelegramClient({ token, apiBase }) {
  const url = (method) => `${apiBase}/bot${token}/${method}`;
  async function parse(method, res) {
    let body;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (!res.ok || !body?.ok) throw new TgError(method, res.status, body);
    return body.result;
  }
  return {
    async call(method, params = {}, signal) {
      const res = await fetch(url(method), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal,
      });
      return parse(method, res);
    },
    /** Downloads a file the bot received. Throws on failure; the URL (it holds the token) is never logged. */
    async download(fileId, maxBytes) {
      const f = await this.call('getFile', { file_id: fileId });
      if (typeof f?.file_path !== 'string') throw new TgError('getFile', 200, { description: 'no file_path' });
      if (f.file_size > maxBytes) throw new ImageError('too_large');
      const res = await fetch(`${apiBase}/file/bot${token}/${f.file_path}`, { signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new TgError('file download', res.status, null);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) throw new ImageError('too_large');
      return buf;
    },
    async sendPhoto(chatId, jpeg, caption, replyMarkup) {
      const fd = new FormData();
      fd.set('chat_id', String(chatId));
      fd.set('photo', new Blob([jpeg], { type: 'image/jpeg' }), 'submission.jpg');
      fd.set('caption', caption);
      if (replyMarkup) fd.set('reply_markup', JSON.stringify(replyMarkup));
      return parse('sendPhoto', await fetch(url('sendPhoto'), { method: 'POST', body: fd }));
    },
  };
}

const kb = (...buttons) => ({ inline_keyboard: [buttons.map(([text, data]) => ({ text, callback_data: data }))] });
const reviewKeyboard = (id) => kb(['✅ Approve', `a:${id}`], ['❌ Reject', `r:${id}`]);
const publishedKeyboard = (id) => kb(['🗑 Unpublish', `u:${id}`]);

function caption(rec, pendingCount) {
  return [
    '🧩 New jigsaw pool submission',
    `id: ${rec.id}`,
    `by: ${rec.nickname ?? '—'}`,
    `title: ${rec.title ?? '—'}`,
    `${rec.width}×${rec.height} · submitter ${rec.submitter}`,
    `pending: ${pendingCount}`,
  ].join('\n');
}

/** `stats` (optional): { summary(): string } from stats.mjs, for the /stats command. */
export function createReviewBot({ config, store, stats = null, log = console }) {
  const tg = createTelegramClient(config.tg);
  const admins = new Set(config.tg.adminUserIds.map(String));
  // One or more review chats (comma-separated TG_ADMIN_CHAT_ID); each gets every submission.
  const chatIds = String(config.tg.adminChatId).split(',').map((s) => s.trim()).filter(Boolean);
  let offset = 0;
  let stopped = false;
  const abort = new AbortController();

  async function notify(rec) {
    const pending = await store.countPending();
    const jpeg = await reviewPreview(await store.readPendingImage(rec.id));
    const sent = [];
    let lastError;
    for (const chat of chatIds) {
      try {
        const msg = await tg.sendPhoto(chat, jpeg, caption(rec, pending), reviewKeyboard(rec.id));
        sent.push({ chat: String(chat), msg: msg.message_id });
      } catch (e) {
        lastError = e;
        log.error(`[tg] notify ${rec.id} -> ${chat}: ${e.message}`);
      }
    }
    if (!sent.length) throw lastError ?? new Error('no review chats configured');
    await store.setPendingField(rec.id, { tgMessages: sent });
  }

  /** Sends any pending submission that never reached Telegram (e.g. after a restart or an outage). */
  async function renotifyMissing({ all = false } = {}) {
    for (const rec of await store.listPending()) {
      if (rec.tgMessages?.length && !all) continue;
      try {
        await notify(rec);
      } catch (e) {
        log.error(`[tg] notify ${rec.id} failed: ${e.message}`);
        return;
      }
    }
  }

  const send = (chat, text) => tg.call('sendMessage', { chat_id: chat, text });

  /**
   * Marks the review message(s) for one submission as done: the message the
   * button was pressed on plus the copies in the other admins' chats.
   */
  async function finish(pressed, others, suffix, replyMarkup) {
    if (!pressed) return;
    const base = (pressed.caption ?? '').split('\n—\n')[0];
    const targets = new Map([[`${pressed.chat.id}:${pressed.message_id}`, [pressed.chat.id, pressed.message_id]]]);
    for (const { chat, msg } of others ?? []) targets.set(`${chat}:${msg}`, [chat, msg]);
    for (const [chat, msg] of targets.values()) {
      try {
        await tg.call('editMessageCaption', {
          chat_id: chat,
          message_id: msg,
          caption: `${base}\n—\n${suffix}`,
          reply_markup: replyMarkup ?? { inline_keyboard: [] },
        });
      } catch (e) {
        log.warn(`[tg] edit caption ${chat}/${msg} failed: ${e.message}`);
      }
    }
  }

  async function onCallback(cq) {
    if (!admins.has(String(cq.from?.id))) {
      await tg.call('answerCallbackQuery', { callback_query_id: cq.id, text: 'Not allowed.' });
      return;
    }
    const m = /^([aru]):(.+)$/.exec(cq.data ?? '');
    if (!m || !ID_RE.test(m[2])) {
      await tg.call('answerCallbackQuery', { callback_query_id: cq.id, text: 'Unknown action.' });
      return;
    }
    const [, action, id] = m;
    const who = cq.from.first_name || cq.from.username || cq.from.id;
    // Answer first: encoding the AVIF renditions takes a few seconds.
    await tg.call('answerCallbackQuery', { callback_query_id: cq.id, text: 'Working…' }).catch(() => {});
    const copies = (await store.getPending(id))?.tgMessages;
    if (action === 'a') {
      const r = await store.approve(id);
      if (r.status === 'published') await finish(cq.message, copies, `✅ Approved by ${who} · live at /community/`, publishedKeyboard(id));
      else if (r.status === 'already_published') await finish(cq.message, null, '✅ Already published', publishedKeyboard(id));
      else await finish(cq.message, null, '⚠️ No longer pending (rejected or expired)');
      log.info(`[tg] approve ${id} by ${cq.from.id}: ${r.status}`);
    } else if (action === 'r') {
      const r = await store.reject(id);
      await finish(cq.message, copies, r.status === 'rejected' ? `❌ Rejected by ${who} · file deleted` : '⚠️ No longer pending');
      log.info(`[tg] reject ${id} by ${cq.from.id}: ${r.status}`);
    } else {
      const r = await store.unpublish(id);
      await finish(cq.message, null, r.status === 'removed' ? `🗑 Unpublished by ${who} · files deleted` : '⚠️ Not in the pool');
      log.info(`[tg] unpublish ${id} by ${cq.from.id}: ${r.status}`);
    }
  }

  const UPLOAD_ERRORS = {
    too_small: `Too small: the 4:3 crop must be at least ${MIN_W} px wide.`,
    too_large: 'Too large: Telegram lets bots download files up to 20 MB.',
    bad_image: 'Could not read that image. Send it as a photo, or as a JPEG/PNG/WebP file.',
  };

  /** A photo (largest size) or an image sent as a file, or null. */
  function uploadIn(msg) {
    if (Array.isArray(msg.photo) && msg.photo.length) {
      const best = msg.photo.reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a));
      return best.file_id;
    }
    if (msg.document && /^image\//.test(msg.document.mime_type ?? '')) return msg.document.file_id;
    return null;
  }

  async function addOwnPicture(msg, fileId) {
    const chat = msg.chat.id;
    await tg.call('sendChatAction', { chat_id: chat, action: 'upload_photo' }).catch(() => {});
    let img;
    try {
      img = await normalizeOwnerImage(await tg.download(fileId, MAX_DOWNLOAD));
    } catch (e) {
      if (!(e instanceof ImageError) && !(e instanceof TgError)) throw e;
      log.warn(`[tg] own picture from ${msg.from.id}: ${e.message}`);
      return void (await send(chat, `⚠️ Not added. ${UPLOAD_ERRORS[e.code] ?? 'Telegram did not hand over the file; try again.'}`));
    }
    const title = cleanText(msg.caption, 60);
    const r = await store.publishOwn(img, { title });
    if (r.status === 'duplicate') return void (await send(chat, `Already in the pool (or waiting for review) as ${r.duplicateOf}.`));
    const { entry } = r;
    log.info(`[tg] own picture ${entry.id} added by ${msg.from.id}`);
    await tg.sendPhoto(
      chat,
      await reviewPreview(img.webp),
      [`✅ Added to the pool`, `id: ${entry.id}`, `title: ${entry.title}`, 'Players get it with their next pictures.'].join('\n'),
      publishedKeyboard(entry.id),
    );
  }

  async function onMessage(msg) {
    if (!admins.has(String(msg.from?.id)) || !chatIds.includes(String(msg.chat?.id))) return;
    const reply = (text) => send(msg.chat.id, text);
    const fileId = uploadIn(msg);
    if (fileId) return void (await addOwnPicture(msg, fileId));
    const [cmd, arg] = (msg.text ?? '').trim().split(/\s+/);
    switch (cmd?.replace(/@.*$/, '')) {
      case '/pending': {
        const n = await store.countPending();
        await reply(n ? `${n} pending; re-sending them now.` : 'Nothing pending.');
        if (n) await renotifyMissing({ all: true });
        break;
      }
      case '/pool': {
        const m = await store.readManifest();
        await reply(m.length ? `${m.length} published:\n${m.slice(0, 50).map((e) => `${e.id} · ${e.title}${e.by ? ` · ${e.by}` : ''}`).join('\n')}` : 'The pool is empty.');
        break;
      }
      case '/unpublish': {
        if (!arg || !ID_RE.test(arg)) return void (await reply('Usage: /unpublish <id>'));
        const r = await store.unpublish(arg);
        await reply(r.status === 'removed' ? `🗑 ${arg} unpublished.` : `${arg} is not in the pool.`);
        break;
      }
      case '/stats':
        await reply(stats ? stats.summary() : 'Stats are not enabled on this server.');
        break;
      case '/start':
      case '/help':
        await reply(
          'Jigsaw pool bot.\n' +
            'Send a photo (or an image file) to add it to the pool right away; the caption becomes its title. Any shape works: it is centre-cropped to 4:3.\n' +
            '/pending — re-send pending submissions\n/pool — list published\n/unpublish <id> — take one down\n' +
            '/stats — anonymous usage, performance and error summary',
        );
        break;
    }
  }

  async function handle(update) {
    if (update.callback_query) await onCallback(update.callback_query);
    else if (update.message) await onMessage(update.message);
  }

  async function pollLoop() {
    while (!stopped) {
      try {
        const updates = await tg.call(
          'getUpdates',
          { offset, timeout: config.tg.pollTimeout, allowed_updates: ['callback_query', 'message'] },
          abort.signal,
        );
        for (const u of updates) {
          offset = u.update_id + 1;
          await handle(u).catch((e) => log.error(`[tg] update ${u.update_id}: ${e.message}`));
        }
      } catch (e) {
        if (stopped) break;
        log.error(`[tg] getUpdates: ${e.message}${e.status === 409 ? ' (another process polls this bot token, or it has a webhook)' : ''}`);
        await new Promise((r) => setTimeout(r, config.tg.retryDelayMs));
      }
    }
  }

  let loop;
  return {
    notify,
    renotifyMissing,
    start() {
      loop = pollLoop();
    },
    async stop() {
      stopped = true;
      abort.abort();
      await loop;
    },
  };
}
