# jigsaw-pool: community photo submissions

Players can send one of their own photos to a public pool. A photo goes live only after the site owner approves it in Telegram. This is the only server-side part of the otherwise static jigsaw PWA.

```
PWA "Submit to public pool"
   │  POST /api/submit (multipart: image, consent, nickname?, title?)
   ▼
jigsaw-api (Node 24 + sharp, 127.0.0.1:4330, behind Caddy)
   │  rate-limit → size cap → full decode → re-encode (no EXIF/GPS) → dedupe
   ▼
data/pending/<id>.webp + .json        (outside every web root)
   │  sendPhoto with [✅ Approve] [❌ Reject]
   ▼
Telegram review bot (long polling, owner only)
   ├─ Reject  → pending files deleted at once
   └─ Approve → AVIF/WebP 2048 + 1024 + 320 thumb into data/community/
                + entry prepended to data/community/manifest.json
                  (served live at /community/, no rebuild, no redeploy)
                → [🗑 Unpublish] button / `/unpublish <id>` for takedowns
```

## Decisions (made with the owner, 2026-12-05)

| Question | Choice |
|---|---|
| Approval channel | A dedicated Telegram bot with inline Approve / Reject buttons. There is no admin web page. |
| Publishing | A live `/community/` pool with its own `manifest.json`, kept separate from the build-time pack. |
| Stack | Node 24 + sharp, using the same encoder settings as `scripts/process-images.mjs`. |
| Credit | The optional nickname is published as `by`. The owner sees it before approving. |

## Layout

```
server/
  src/main.mjs        entry point: HTTP server + bot + hourly sweep (expiry, re-notify)
  src/http.mjs        POST /api/submit, GET /api/health, rate limiter, text sanitising
  src/images.mjs      validation/normalisation, renditions (constants copied from scripts/process-images.mjs)
  src/store.mjs       pending queue + published manifest (serialised, atomic manifest writes)
  src/telegram.mjs    review bot: buttons, /pending, /pool, /unpublish
  src/config.mjs      env config (see .env.example)
  src/sync.mjs        Telegram login + progress sync routes (/api/auth/*, /api/me, /api/logout, /api/progress)
  src/auth.mjs        OIDC id_token / Mini App initData / legacy widget verification, oauth.telegram.org client
  src/progress.mjs    progress validation + merge rules
  src/db.mjs          SQLite (node:sqlite): users, sessions, oauth states, progress
  test/flow.test.mjs  end-to-end test against a mock Telegram Bot API
  test/{auth,progress,sync,client-sync}.test.mjs  login hashes/tokens, merge rules, login+sync end to end, web/src/sync.ts on two devices
  deploy/jigsaw-api.service   systemd unit draft
  deploy/Caddyfile.snippet     additions to the jigsaw site block
  data/               runtime state, gitignored: pending/ (private), community/ (served)
```

**Keep in sync:** the sizes and AVIF/WebP settings in `src/images.mjs` are a copy of the ones in `scripts/process-images.mjs`. That script runs as soon as it is imported, so the server cannot import it. If you change one, change the other.

## API contract (for the `web/` owner)

### `POST /api/submit`

Same origin only. If an `Origin` header is present, it must be listed in `ALLOWED_ORIGINS`. The request is `multipart/form-data`:

| Field | Required | Rules |
|---|---|---|
| `image` | yes | A still JPEG, WebP, PNG or AVIF, **4:3** (±3%), **800–2048 px wide**. The body is at most 8 MB. Larger images are downscaled; animated images are rejected. |
| `consent` | yes | `yes` (`true`, `on` and `1` also work). |
| `nickname` | no | Up to 32 characters. Control and invisible characters are removed and whitespace is collapsed. Cyrillic and emoji are kept. |
| `title` | no | Up to 60 characters, cleaned the same way. Defaults to "Community photo". |

**What the client must do:**
- Upload only after an explicit **"Submit to public pool"** action on one of the player's own photos. Nothing is uploaded automatically.
- Send the already-cropped 4:3 image, re-encoded through a canvas: `canvas.toBlob(cb, 'image/jpeg', 0.9)` or `'image/webp'`. A canvas drops the EXIF and GPS data. The server strips metadata again anyway.
- Cap the long side at 2048 px.
- Show a consent checkbox that is **unchecked by default**, worded:

  > I took this photo or own the rights to it, it shows no identifiable people without their consent, and I grant the site a licence to use it.

- Render `nickname` and `title` as **text, never HTML**.

**Responses** (JSON, `Cache-Control: no-store`):

| Status | Body | Meaning / what to show |
|---|---|---|
| 202 | `{"status":"pending","id":"c261205-ab2cdefg"}` | Received; it shows up once approved. Keep `id` locally if you want to say "your photo is live" later (check whether it is in the community manifest). |
| 400 | `{"error":"consent_required"}` / `bad_form` / `missing_image` | Client bug or the box was unchecked. |
| 403 | `{"error":"bad_origin"}` | Wrong origin. |
| 409 | `{"error":"duplicate"}` | The same picture is already pending or published. |
| 413 | `{"error":"too_large"}` | The body is over 8 MB. |
| 415 | `{"error":"expected_multipart"}` | Not multipart. |
| 422 | `{"error":"bad_image" \| "wrong_aspect" \| "too_small"}` | The file failed validation. |
| 429 | `{"error":"rate_limited"}` + `Retry-After` (s) | Too many submissions. Defaults: 5 per IP per hour, 15 per IP per day, 60 in total per hour. |
| 503 | `{"error":"queue_full" \| "busy"}` + `Retry-After` | The review queue is full (200 pending) or the server is busy. Try later. |

Example:

```ts
const fd = new FormData();
fd.set('image', blob, 'photo.jpg');   // 4:3, ≤2048 px, from canvas.toBlob
fd.set('consent', 'yes');
if (nickname) fd.set('nickname', nickname);
if (title) fd.set('title', title);
const res = await fetch('/api/submit', { method: 'POST', body: fd });
const body = await res.json();        // { status, id } or { error }
```

### `GET /community/manifest.json`

This is an array, **newest first**, and entries have the same shape as `assets/packs/manifest.json`. **File paths are relative to `/community/`**, not to the packs root:

```json
[{
  "id": "c261205-32mxxi5s",
  "style": "community",
  "title": "Київ навесні",
  "by": "Оля 🌻",
  "added": "2026-12-05T17:32:26.596Z",
  "w": 2048, "h": 1536,
  "files": {
    "avif2048": "c261205-32mxxi5s-2048.avif", "webp2048": "c261205-32mxxi5s-2048.webp",
    "avif1024": "c261205-32mxxi5s-1024.avif", "webp1024": "c261205-32mxxi5s-1024.webp",
    "thumb": "c261205-32mxxi5s-thumb.webp"
  },
  "dhash": "aa95124a6a216b6b"
}]
```

The fields `by` (string or `null`) and `added` are new compared with the pack manifest. `dhash` is internal; ignore it.

**Service worker and caching:**
- Fetch `/community/manifest.json` **network-first**, with the cached copy as the offline fallback. Caddy serves it as `no-cache`.
- Images may be cached (Caddy sends `max-age=3600`).
- **When an id drops out of the manifest, delete its cached images.** That is how a takedown reaches installed clients.
- **Never precache** `/api/*` or `/community/*`, and do not let the SPA navigation fallback answer them.
- The site CSP already allows all of this, because `connect-src` and `img-src` are `'self'`.

### `GET /api/health`

Returns `{"ok":true}`.

## Review in Telegram

Each submission arrives in the admin chat as a photo. Its caption shows the id, nickname, title, size, an anonymous submitter tag and the pending count, with **✅ Approve** and **❌ Reject** buttons under it:
- **Approve** encodes the renditions (a few seconds), adds the photo to the manifest and swaps the buttons for **🗑 Unpublish**. A double tap is harmless.
- **Reject** deletes the files immediately.

**Commands (admin chat only):**
- `/pending`: re-sends every pending submission.
- `/pool`: lists published photos.
- `/unpublish <id>`: takes a photo down.
- `/help`

**Security:**
- Only callbacks from `TG_ADMIN_USER_IDS` act; this defaults to `TG_ADMIN_CHAT_ID`.
- Ids are checked against `^c\d{6}-[a-z2-7]{8}$` before any path is built.

**Use a new bot from @BotFather for this.** This service long-polls `getUpdates`. If you reuse a token that another service on this machine polls, or that has a webhook set (gryag, matsuri-tgbot, makitra, wrnrs…), both sides fail with `409 Conflict`.

## Privacy and safety

- **Pending photos are sent to Telegram for review.** Telegram's servers receive a 1280 px JPEG preview with the nickname and title. The `web/` privacy text should mention this.
- **Uploaded bytes are never written to disk.** The service fully decodes each upload, which rejects truncated or corrupt files, polyglots and decompression bombs over 16 MP. It then rotates it upright, crops it to 4:3, flattens any alpha channel, converts it to sRGB and re-encodes it with no EXIF, GPS, XMP or ICC data. Tests check this with an EXIF-tagged input.
- **The raw client IP is never stored.** Rate limiting runs in memory. The submitter tag shown in Telegram is an HMAC of the IP under a key that changes on every restart.
- **Rejected files are deleted at once.** Pending items older than `PENDING_TTL_DAYS` (30) are deleted by the hourly sweep.
- **Takedown:** **🗑 Unpublish** or `/unpublish <id>` removes the photo from the manifest, then deletes its files. Clients drop it on their next manifest fetch.
- **Duplicates:** a 64-bit dHash rejects re-submissions of the same picture, even when it has been re-encoded.

### Client IP and Cloudflare

Caddy passes `X-Real-IP` set to the TCP peer, and the service reads `IP_HEADER` (default `x-real-ip`).
- **Cloudflare DNS-only (grey cloud):** this is the real client IP and works as-is. As of 2026-12-05, `jigsaw.dobrovolskyi.com.ua` resolves straight to the server (152.53.101.121), so this case applies.
- **Cloudflare proxied (orange cloud):** this is how the sibling sites are set up (188.114.96/97.x). The peer is a Cloudflare edge, so per-IP limits become per-edge limits. To fix it, set `IP_HEADER=cf-connecting-ip`, but **only** if the origin accepts connections from Cloudflare alone. Otherwise anyone can forge that header.

The global per-hour limit and the pending-queue cap apply either way.

## Telegram login and progress sync

This is optional. Without a login, the game keeps progress in `localStorage` only, as it always has. With "Log in with Telegram", one progress document per Telegram user is stored here and merged across devices. The code is in `src/sync.mjs`, `src/auth.mjs`, `src/progress.mjs` and `src/db.mjs`. Data goes to SQLite (`node:sqlite`, built into Node 24) at `data/sync.db`, never under `data/community/`.

### Login method

Telegram's current **"Log in with Telegram" is OpenID Connect**: Authorization Code + PKCE at `oauth.telegram.org`, with an RS256 id_token checked against its JWKS ([docs](https://core.telegram.org/widgets/login)). The old iframe widget is now on an [archived page](https://core.telegram.org/widgets/login-legacy).

The game uses OIDC as a **server-side redirect**:
- The browser goes to `/api/auth/telegram/start`, then to Telegram, then back to `/api/auth/telegram/callback`.
- The server exchanges the code with the client secret, verifies the id_token (alg pinned to the key's `kid`, plus `iss`, `aud` = bot id and `exp`), sets the session cookie, and redirects to the page the player left, with `#tg-login=ok|cancelled|failed|expired` appended.
- No Telegram script runs on our pages, so **the CSP is unchanged**. There is also no popup, so `Cross-Origin-Opener-Policy` does not matter.
- Accounts are keyed on the numeric Telegram user id (the `id` claim, from scope `profile`), not the opaque `sub`. That way the same person gets the same document from OIDC and from a Mini App.

`POST /api/auth/telegram` also accepts:
- **Mini App** `{ "initData": "<Telegram.WebApp.initData>" }`, checked with HMAC-SHA256 where the secret is HMAC_SHA256(key "WebAppData", bot token).
- **Legacy widget** fields `{ id, first_name, …, auth_date, hash }`, checked with HMAC-SHA256 where the secret is SHA256(bot token).

Both require `auth_date` to be no older than `AUTH_MAX_AGE_S` (1 day). The web client (`web/src/sync.ts`) reads Mini App launch data from the `#tgWebAppData=` fragment, so this also needs no Telegram script.

**Mini App status:** the backend is ready, and it shares accounts with web login. It is not switched on:
- It needs a BotFather `/newapp` or menu button pointing at the site.
- Telegram's **web** clients (web.telegram.org) show Mini Apps in an iframe. The site sends `X-Frame-Options: DENY` and `frame-ancestors 'none'`, so it works in the phone and desktop apps but not there. Allowing it would need `frame-ancestors https://web.telegram.org` and dropping `X-Frame-Options`, in both `deploy/Caddyfile.jigsaw` and `web/vite.config.ts`.

### Endpoints

All responses are JSON with `Cache-Control: no-store`. Writes must be `application/json` and come from `ALLOWED_ORIGINS`.

| Route | Result |
|---|---|
| `GET /api/auth/telegram/start?return=/path` | 302 to Telegram. `return` must be a same-site path; anything else becomes `/`. Returns 503 `login_not_configured` without a client secret. |
| `GET /api/auth/telegram/callback` | 302 to `<return>#tg-login=<result>`, with the session cookie set on `ok`. `state` must match the `__Host-jg_oauth` cookie and is single use. |
| `POST /api/auth/telegram` | `{ user }` and a session cookie on success. 401 `bad_auth` or `stale_auth`. 429 when rate limited (30 per IP per hour). |
| `GET /api/me` | `{ user: {id, name, username?, photo?} \| null, login: { web, miniApp } }` |
| `POST /api/logout` | `{ ok: true }`. Clears the cookie and deletes the session. |
| `GET /api/progress` | `{ progress: Progress \| null }`, or 401 `not_logged_in`. |
| `PUT /api/progress` | body: Progress. Returns `{ progress: merged }`. 400 `bad_progress` (field name in `X-Bad-Field`), 401, 413 over 1 MB. |

The session cookie is `__Host-jg_sid`: HttpOnly, Secure, SameSite=Lax, Path=/, 180 days. Only its SHA-256 is stored.

### Merge rules (`PUT /api/progress`)

| Field | Rule |
|---|---|
| `unlocked`, `solved`, `tutorial` | max |
| `bests` | per piece count, the lower time; sizes are unioned |
| `daily` | union of dates (`YYYY-MM-DD` → seconds), the lower time on a clash; the newest 400 dates are kept |
| `settings`, `current`, `size`, `dailyRun` | from the copy with the newer `updatedAt`; a tie goes to the incoming copy |
| `updatedAt` | max. The incoming value is first clamped to the server clock, so a device with a fast clock cannot win forever. |
| `current.image === "photo"` | never stored, and it does not erase the stored puzzle: `current` stays what the server had. `sync.ts` sends only a marker without `state`, and `push()` always keeps the local photo puzzle on its result. |
| `v` | must be `1`. Unknown fields are dropped. |

### For the `web/` owner

- Use `web/src/sync.ts`: `initSync()`, `login()`, `logout()`, `pull()` and `push()`. None of them throw.
- `login()` navigates away from the game, so save local progress first.
- At startup, call `initSync()`, then `push(loadProgress())`, and apply and save the result. After local saves, push again (debounced) and apply the result. Apply `push()`'s result as is. It already stops a fresh or stale device from overwriting the account, using the `jigsaw.sync.v1` localStorage mark.
- **The service worker must not answer `/api/*`.** Leave it out of precache and add it to the navigation-fallback denylist. If you skip this, the login redirect back to `/api/auth/telegram/callback` would be served `index.html` and login would silently fail.
- Avatars (`user.photo`, a `t.me` URL) are blocked by `img-src 'self'`. Show a name or initials, or add the exact avatar host to the CSP in both `deploy/Caddyfile.jigsaw` and `web/vite.config.ts`.

### Setup (BotFather)

1. Pick the bot that players will see on the Telegram confirmation screen. Give it a name and avatar that match the game. The review bot works, or you can use a separate bot.
2. In @BotFather, open the bot and choose **Login Widget**. Add these **Allowed URLs**:
   - `https://jigsaw.dobrovolskyi.com.ua`
   - `https://jigsaw.dobrovolskyi.com.ua/api/auth/telegram/callback`
3. Put the **Client Secret** in `.env` as `TG_LOGIN_CLIENT_SECRET`. If the Client ID is not the bot's numeric id, also set `TG_LOGIN_CLIENT_ID`. If the login bot is not the review bot, set `TG_LOGIN_BOT_TOKEN` (used for Mini App and widget hashes).
4. Restart the service. `GET /api/me` should then show `"login":{"web":true,…}`.

## Configuration

See `.env.example`. The main settings are `TG_BOT_TOKEN`, `TG_ADMIN_CHAT_ID`, `PORT` (default 4330), `DATA_DIR` (default `server/data`), `ALLOWED_ORIGINS`, `IP_HEADER`, the rate limits, `MAX_PENDING` and `PENDING_TTL_DAYS`. Without a token, submissions still queue up and are sent to Telegram once the bot is configured: the hourly sweep and each start re-send anything that never reached Telegram.

## Develop and test

```bash
cd server
pnpm install --ignore-workspace
pnpm test          # pool flow + login/sync tests, mock Telegram + mock oauth.telegram.org, ~8 s
```

The tests cover:
- the submit → pending → approve/reject → manifest → unpublish flow
- EXIF stripping
- rejection of non-images, truncated, wrong-aspect, too-small, oversize, wrong-origin and unconsented uploads
- duplicates
- the per-IP 429
- non-admin and path-traversal callbacks
- double approve
- re-notifying after a restart

`deploy/Caddyfile.snippet` was also checked with `caddy validate` merged into `../deploy/Caddyfile.jigsaw`, and run locally in front of the service (API proxy, `/community/` headers, pending dir not reachable).

## Deploy (touches the live server; each step needs the owner's go-ahead)

1. Create the bot with @BotFather, then send it `/start` from your account.
2. Find your user id, for example via @userinfobot.
3. Create the data directory. `ReadWritePaths` must exist before the unit starts, and the service cannot create it under `ProtectHome=read-only`:

   ```bash
   mkdir -p data
   ```
4. Create the env file:

   ```bash
   cp .env.example .env
   chmod 600 .env
   ```

   Then fill in `TG_BOT_TOKEN` and `TG_ADMIN_CHAT_ID`. Smoke-test the real bot in the foreground first (`node --env-file=.env src/main.mjs`, then submit with `curl`, Approve, Unpublish) before enabling the unit.
5. Install the systemd unit:

   ```bash
   sudo cp deploy/jigsaw-api.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now jigsaw-api
   ```
6. Merge `deploy/Caddyfile.snippet` into the jigsaw site block when that block goes into `/etc/caddy/Caddyfile`. Back the file up first as `Caddyfile.bak.pre-jigsaw-pool-<timestamp>`.
7. Validate and reload Caddy:

   ```bash
   sudo caddy validate --config /etc/caddy/Caddyfile
   sudo systemctl reload caddy
   ```
8. Check that `curl https://jigsaw.dobrovolskyi.com.ua/api/health` returns `{"ok":true}`, and that `/pending` in the bot answers.
