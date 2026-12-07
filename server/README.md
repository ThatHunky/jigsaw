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
  src/stats.mjs       anonymous stats routes (/api/stats/*), validation, public aggregates
  src/stats-db.mjs    stats SQLite (data/stats.db): solves, events, the day's salt
  src/stats-report.mjs  the bot's /stats summary
  src/geo.mjs         IP -> country/region/city from the DB-IP City Lite MMDB
  src/ua-regions.mjs  the 27 units of Ukraine: ISO codes, names, geo-DB name variants
  scripts/update-geoip.mjs  download/refresh the geo DB (monthly)
  test/stats.test.mjs stats validation, limits, privacy, aggregates, geo mapping, /stats
  test/flow.test.mjs  end-to-end test against a mock Telegram Bot API
  test/{auth,progress,sync,client-sync}.test.mjs  login hashes/tokens, merge rules, login+sync end to end, web/src/sync.ts on two devices
  deploy/jigsaw-api.service   systemd unit draft
  deploy/Caddyfile.snippet     additions to the jigsaw site block
  deploy/jigsaw-geoip.{service,timer}  monthly geo DB refresh (drafts, not installed)
  data/               runtime state, gitignored: pending/ (private), community/ (served)
```

**Keep in sync:** the sizes and AVIF/WebP settings in `src/images.mjs` are a copy of the ones in `scripts/process-images.mjs`. That script runs as soon as it is imported, so the server cannot import it. If you change one, change the other.

## API contract (for the `web/` owner)

### `POST /api/submit`

Same origin only. If an `Origin` header is present, it must be listed in `ALLOWED_ORIGINS`. The request is `multipart/form-data`:

| Field | Required | Rules |
|---|---|---|
| `image` | yes | A still JPEG, WebP, PNG or AVIF, **4:3** (±3%), **640–2048 px wide**. The body is at most 8 MB. Larger images are downscaled; animated images are rejected. |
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

## Stats

Anonymous statistics: how fast puzzles are solved and roughly where (oblast and city of Ukraine, from the IP, server side), shown on a public page with a map of Ukraine; plus usage, performance and error counts for the owner (bot command `/stats`, never public). Code: `src/stats.mjs` (routes, validation, public aggregates), `src/stats-db.mjs` (SQLite), `src/stats-report.mjs` (`/stats` text), `src/geo.mjs` + `src/ua-regions.mjs` (IP → place). Data goes to `data/stats.db`, a separate SQLite file from `sync.db`.

### Privacy design

**Stored**, per finished puzzle: UTC date and hour it arrived, kind (daily/free), the daily's date, pieces, seconds, best combo, picture key (a public pack/community picture id, or the literal `photo` / `scene`), hint on/off, country / Ukrainian region / city, platform and browser family, in-Telegram, installed, 2-letter language, and a **day-salted device hash**. Events store the same coarse facts plus their few typed fields (below), without the city.

**Never stored or logged:** the IP address (it is used in memory for the rate limiter and the geo lookup, then dropped), the User-Agent (reduced to families like `android`/`chrome`), the raw device id, any name or Telegram id, timestamps finer than the hour, URLs, stack traces, the full WebGL renderer string (reduced to a family like `adreno-6xx`). There is no login link: stats work without login and the session cookie is not read.

**Device hash:** the client sends a random id it made up once. The server stores only `HMAC-SHA256(salt, id)` (16 hex chars). The salt is 32 random bytes, kept in a one-row table and **replaced at every UTC midnight**: the old row is deleted with `secure_delete` on and the WAL is truncated, so it does not linger on disk. Counts of unique devices **per day** work (also across a restart that day); linking a device across days does not, for us either. A 7-day figure is therefore "device-days" (the sum of daily uniques), not unique devices. The same hash also drops a second solve of the same daily from the same device within one UTC day. That is best-effort only (the hash changes at 00:00 UTC, 02:00 in Kyiv): the client not sending replays is the real guard.

**Public figures** are aggregates only. Any time figure (median, best, pace) for a bucket with **fewer than 3 solves is `null`**; the count is still shown. Cities with fewer than 3 solves are not listed.

**Retention:** raw events older than `STATS_EVENT_RETENTION_DAYS` (180) are deleted by an hourly job; solves are kept (set `STATS_SOLVE_RETENTION_DAYS` > 0 to prune them too).

**Caddy** has no `log` directive for this site, so no access log records IPs. Keep it that way, or the "IP never logged" promise only holds for this service.

The `web/` privacy text should say, roughly: "We count finished puzzles and app usage anonymously: time, size, approximate region/city worked out from your IP address (the address itself is not kept), device type. No account or name is attached. Location data: IP Geolocation by DB-IP."

### IP → place (geo database)

[DB-IP "IP to City Lite"](https://db-ip.com/db/download/ip-to-city-lite), MMDB format, **CC BY 4.0**, monthly, no account or key. **Attribution is required** on pages that show results: a link `<a href="https://db-ip.com">IP Geolocation by DB-IP</a>`. The public endpoint returns it in `attribution`.

- `scripts/update-geoip.mjs` downloads `dbip-city-lite-YYYY-MM.mmdb.gz` (current month, else last month), checks it opens and answers a lookup, and renames it into place atomically at `GEOIP_DB` (default `data/geoip/dbip-city-lite.mmdb`, ~125 MB, gitignored). It exits early if this month's file is installed; `--force` re-downloads.
- The service re-reads the file within an hour of it changing: **no restart after a refresh**. It costs about 125 MB of RAM (read into memory; measured RSS ~220 MB for the whole service in a test run, under the unit's `MemoryMax=600M`).
- **Missing file:** the service starts and works; every place is `null` (counted as "unknown").
- Read with [`mmdb-lib`](https://github.com/runk/mmdb-lib) (MIT, no dependencies, the reader inside the `maxmind` package).
- Mapping: DB-IP gives English subdivision names, not codes, in many spellings ("Kyiv City", "Kharkivs’ka Oblast’", "Odessa", "Transcarpathia"…). `src/ua-regions.mjs` maps every name in the 2026-12 file to ISO 3166-2 (tested). Bare "Kyiv" is the **oblast** (UA-32); "Kyiv City" is UA-30. DB-IP files Crimea and Sevastopol under RU; they are recorded as `UA` / `UA-43` / `UA-40`. Cities lose district suffixes ("Kyiv (Pechers'kyi district)" → "Kyiv"). Private, loopback and malformed IPs give nulls. IPv4 and IPv6.

Monthly refresh: `deploy/jigsaw-geoip.service` + `deploy/jigsaw-geoip.timer` (drafts, not installed) run the script on the 2nd, 9th, 16th and 23rd; only the first run of a month downloads.

### API contract (for the `web/` owner)

All three routes are same-origin. Clients should ignore every response of the two POSTs, never retry them, and never show their errors.

#### Sending

```ts
function stat(path: '/api/stats/solve' | '/api/stats/event', body: object) {
  const s = JSON.stringify(body);
  try {
    if (navigator.sendBeacon?.(path, s)) return;  // a string goes as text/plain;charset=UTF-8
  } catch {}
  fetch(path, { method: 'POST', body: s, keepalive: true, headers: { 'content-type': 'text/plain' } }).catch(() => {});
}
```

**Request rules (both POSTs):**
- Body: one JSON object, at most **2048 bytes**.
- `Content-Type`: `text/plain` (any charset), `application/json`, or none. Anything else is 415.
- If an `Origin` header is present, it must be in `ALLOWED_ORIGINS`.
- Unknown fields are dropped anywhere. Wrong types or out-of-range values make the whole body invalid; nothing is coerced.

**Responses (both POSTs):**

| Status | Body | When |
|---|---|---|
| 204 | none; header `X-Stats: stored` | Recorded. |
| 204 | none; `X-Stats: invalid` | Failed validation, or not JSON. Dropped quietly. |
| 204 | none; `X-Stats: duplicate` | A second solve of the same daily from the same device within the same UTC day. Dropped. |
| 204 | none; `X-Stats: limited` | Rate limited. Dropped. |
| 403 | `{"error":"bad_origin"}` | Wrong `Origin`. |
| 405 | `{"error":"method_not_allowed"}` | Not POST. |
| 413 | `{"error":"too_large"}` | Body over 2048 bytes. |
| 415 | `{"error":"expected_json"}` | Another content type (e.g. form-encoded). |

Rate limits (in memory; the per-IP ones count every attempt, valid or not, and an IPv6 client counts per /64): solves 60 per IP per hour and 400 per day, 30 per device per hour; events 600 per IP per hour and 200 per device per hour; 20 000 accepted posts per hour in total. All configurable (`.env.example`).

**`client` object** (optional, on both POSTs; send it every time):

| Field | Type | Rule |
|---|---|---|
| `device` | string | 16–64 chars of `[A-Za-z0-9_-]`. A random id generated once and kept in `localStorage` (e.g. 16 random bytes, base64url). Never derive it from anything about the device or account. Other values are ignored (the body is still accepted). |
| `lang` | string | The UI language. Only the first two letters, lower-cased, are kept (`uk`, `en`). |
| `tg` | boolean | Running inside Telegram (Mini App / Telegram's in-app browser). |
| `pwa` | boolean | Installed: `matchMedia('(display-mode: standalone)').matches` or `navigator.standalone`. |

Non-boolean `tg`/`pwa` and bad `lang` are stored as unknown; they do not invalidate the body. Platform and browser families are worked out on the server from the `User-Agent`; do not send them.

#### `POST /api/stats/solve`

Send once when a puzzle is finished: free play every time, the daily only the first time it is solved that day (not replays of an already-solved daily).

| Field | Type | Required | Rule |
|---|---|---|---|
| `kind` | `"daily"` \| `"free"` | yes | |
| `pieces` | integer | yes | One of 24, 35, 48, 70, 100, 150, 216, 300, 400, 500. |
| `secs` | number | yes | Play time in seconds, ≥ `ceil(pieces × 0.5)` (24 → 12, 216 → 108, 500 → 250) and ≤ 172 800 (48 h). Rounded to whole seconds. |
| `combo` | integer | no (0) | Best combo, 0 … `pieces`. |
| `picture` | string | no | The picture key: `pack:<id>` or `<id>` for pack and community pictures (`lofi-canal-dusk`, `c261205-ab2cdefg`), `photo` for the player's own photo, `scene` / `scene:<n>` for a generated scene. Anything else is stored as unknown (not an error). Never send a file name or title. |
| `day` | string | for `daily` | The daily's date, `YYYY-MM-DD`, as the game computes it (`dateKey()`, the player's local date). Must be within one day of the server's UTC date, and `pieces` must equal that date's daily size (the `WEEK` table in `web/src/daily.ts`, copied in `src/stats.mjs`). Ignored for `free`. |
| `hint` | boolean | no (false) | The picture hint (ghost) was on. |
| `client` | object | no | See above. |

```json
{ "kind": "daily", "pieces": 70, "secs": 412.6, "combo": 5, "picture": "daily:2026-12-06", "day": "2026-12-06", "hint": false,
  "client": { "device": "q3Jx0k6bS8m2vY1tZp4wLA", "lang": "uk", "tg": false, "pwa": true } }
```
(`daily:…` as `picture` is fine; it is stored as unknown, the `day` already says which picture it was.)

#### `POST /api/stats/event`

`type` picks the shape. Only the fields listed for that type are kept.

| `type` | When | Fields |
|---|---|---|
| `open` | Once per app load. | `vw`, `vh` (numbers, CSS px of the viewport; stored only as a bucket `xs`/`s`/`m`/`l`/`xl` by the short side + `port`/`land`; both needed, else stored as unknown). |
| `start` | A new puzzle begins (not when a saved one is restored). | `kind` (`daily`\|`free`), `pieces` (one of the sizes). Both required. |
| `abandon` | The player leaves an unfinished puzzle for another one or the menu. | `kind`, `pieces` (required), `secs` (optional, 0–172 800). |
| `perf` | Once per puzzle, at the solve or after about 20 s of play. | `pieces` (required), `ftAvg` (required, mean frame time ms, 0.1–1000), `ftP95` (required, 95th percentile ms, 0.1–2000), `dpr` (optional, 0.25–8, kept to 0.25), `loadMs` (optional, ms from navigation start to the first rendered frame, i.e. wasm + first frame, 0–120 000), `renderer` (optional string: `UNMASKED_RENDERER_WEBGL` if available, else `RENDERER`; stored only as a family such as `adreno-6xx`, `mali-g7x`, `apple`, `intel`, `nvidia`, `amd`, `powervr`, `swiftshader`, `software`, `masked`, `other`), `safe` (boolean, `?gl=safe` in use). |
| `error` | Once per error class per page load. | `code` (required): lower-case words joined by `-`, at most 6 words and 40 chars. Use a fixed list, e.g. `webgl-unsupported`, `webgl-context-lost`, `wasm-init-failed`, `wasm-panic`, `image-load-failed`, `photo-decode-failed`, `pool-too-small`, `pool-failed`, `storage-failed`, `sync-failed`, `sw-failed`, `unhandled-error`. Messages, stacks and URLs are rejected. |

Every event may carry `client`. Completion rate in `/stats` is solves ÷ `start` events, so send `start` for every puzzle you later report as a solve.

#### `GET /api/stats/public[?day=YYYY-MM-DD]`

Aggregates for the public page. `200`, JSON, `Cache-Control: public, max-age=<s>`; computed at most once per 60 s (`STATS_PUBLIC_CACHE_S`) per `day`. `day` picks the daily shown in `daily`: pass the game's local `dateKey()`. It must be within one day of today's date in Kyiv (Europe/Kyiv); otherwise, or without it, Kyiv's date is used. Fetch it network-first; do not precache it in the service worker.

```jsonc
{
  "v": 1,
  "generated": "2026-12-06T10:00:00.000Z",
  "today": "2026-12-06",            // UTC date used for totals.today
  "minSolves": 3,                   // time figures need at least this many solves
  "attribution": [
    { "text": "IP Geolocation by DB-IP", "url": "https://db-ip.com", "licence": "CC BY 4.0" },     // REQUIRED on the page, as a link
    { "text": "Made with Natural Earth", "url": "https://www.naturalearthdata.com", "licence": "Public domain" }
  ],
  "totals": { "solves": 1520, "today": 48, "daily": 610 },   // all-time, today (UTC), all-time daily solves
  "sizes": {                        // always all 7 sizes, keys are strings
    "24":  { "solves": 400, "median": 95, "best": 31 },     // seconds
    "216": { "solves": 2,   "median": null, "best": null }  // < 3 solves: count only
  },
  "regions": {                      // ISO 3166-2 code -> data; only units with ≥ 1 solve
    "UA-46": {
      "solves": 210,
      "pace": 0.94,                 // see below; null if < 3 solves count towards it
      "sizes": { "24": { "solves": 80, "median": 90 }, "150": { "solves": 1, "median": null } },  // only sizes with ≥ 1 solve
      "cities": [ { "name": "Lviv", "solves": 150 }, { "name": "Drohobych", "solves": 7 } ]       // top 5, each ≥ 3 solves
    }
  },
  "outside": { "solves": 120, "pace": 1.05 },   // located outside Ukraine
  "unknown": { "solves": 30,  "pace": 1.1 },    // no location: private IP, no geo DB, or in Ukraine but region not mapped
  "daily": {
    "day": "2026-12-06", "pieces": 70,
    "solves": 48, "median": 640, "best": 301,
    "regions": { "UA-30": { "solves": 12, "median": 600, "best": 301 }, "UA-61": { "solves": 1, "median": null, "best": null } },
    "outside": { "solves": 3, "median": 700, "best": 520 },
    "unknown": { "solves": 0, "median": null, "best": null }
  }
}
```

- **Every time figure is `null` when its bucket has fewer than 3 solves.** Render the count only.
- Medians of an even count are the mean of the middle two, rounded to whole seconds. `best` is the fastest time.
- **`pace`** compares regions fairly when players pick different sizes. Each solve gets `secs ÷ (median time of all players at that size)`; a region's pace is the median of those ratios, to 2 decimals. 1.0 is typical; 0.9 means about 10% faster than typical. Only sizes whose overall median is public (≥ 3 solves) count. Seconds per piece was rejected because time per piece grows with size, so it would rank regions by which sizes they play.
- Region codes are the 27 keys of `web/public/ua-regions.json`. Kyiv city (`UA-30`) and Kyiv oblast (`UA-32`) are separate; Crimea is `UA-43`, Sevastopol `UA-40`.
- `cities` names are English as the geo DB gives them, with spellings of the big cities folded (Odesa, Zaporizhzhia, Mykolaiv, Kyiv…).

### Map of Ukraine: `web/public/ua-regions.json`

Built by `scripts/build-ua-map.mjs` (run from the repo root: `node scripts/build-ua-map.mjs [--src file] [--png preview.png]`; it downloads the source when `--src` is not given). ~16 KB, ~6.5 KB gzipped.

```jsonc
{
  "viewBox": "0 0 1000 677",
  "fillRule": "evenodd",            // use fill-rule="evenodd" (Kyiv oblast has a hole for Kyiv city)
  "projection": "Lambert conformal conic, …",
  "source": "Natural Earth 1:10m Admin 1 – States, Provinces v5.1.2 …", "licence": "Public domain", "attribution": "Made with Natural Earth",
  "regions": {
    "UA-05": { "name_en": "Vinnytsia Oblast", "name_uk": "Вінницька область", "d": "M…l…z", "c": [369, 300] },
    …                                // 24 oblasts, then UA-43 Crimea; UA-30 Kyiv and UA-40 Sevastopol come last so they draw on top
  }
}
```

`d` is SVG path data in viewBox units; `c` is a label/marker point well inside the shape. Kyiv city and Sevastopol are about 10 px across at 350 px wide: give them a marker at `c` or a minimum tap target.

- **Source:** [Natural Earth](https://www.naturalearthdata.com/) 1:10m admin-1 v5.1.2, **public domain** (credit "Made with Natural Earth" is a courtesy). The 27 units are taken by ISO 3166-2 code. Natural Earth's attribute table files Crimea and Sevastopol under Russia (`adm0_a3 = RUS`); the script ignores that attribute, and the geometry is complete, so the map shows Ukraine's **internationally recognised borders** with Crimea, Sevastopol, Donetsk and Luhansk oblasts as part of Ukraine. The download is pinned by SHA-256.
- geoBoundaries UKR ADM1 (OpenStreetMap, ODbL) was tried first. Its boundaries run out to the 12-mile sea limit, which made Crimea and the Black Sea coast look swollen, so it was dropped.
- **Processing:** shared borders are detected from identical vertices and simplified once (Douglas-Peucker, ends pinned), so neighbours never get gaps or slivers. Projection: Lambert conformal conic (parallels 46°N and 51°N, origin 48.5°N 31.5°E). Integer coordinates in a 1000-wide viewBox, relative path commands. Two islets under ~40 units² are dropped.

### Owner view: `/stats` in the bot

Admin chat only (same check as the other commands). A plain-text summary, about 25 lines:

```
📊 Jigsaw stats · 2026-12-06 (UTC)
Today: 120 opens · 85 devices · 40 starts · 31 solves · 6 abandons
7 days: 900 opens · 610 device-days · 300 starts · 250 solves · 40 abandons
Completion (7d): 83% solved · 13% abandoned (of starts)

By size (7d): starts → solves · median
  24: 80 → 75 (94%) · 1:52
 …
Opens (7d): Telegram 40% · browser 60% · installed 12%
Platforms: android 55% · ios 30% · windows 10% · …
Top regions (7d solves): Kyiv 80 · Lviv 30 · abroad 12 · unknown 5 · …
Frame ms by GPU (7d): median avg / p95 (n)
 adreno-6xx: 14.2 / 25.1 (40)
 …
Load to first frame: median 1.2 s · p95 3.4 s
gl=safe: 3 of 90 perf reports
Errors (7d): webgl-context-lost 5 · wasm-init-failed 1
Geo DB: DBIP-City-Lite 2026-12-01
```

Days are UTC. "devices" counts today's unique device hashes; "device-days" is the 7-day sum of daily uniques (see "Device hash").

### Deploy (owner)

```bash
cd /home/thathunky/sites/jigsaw/server
pnpm install --ignore-workspace --frozen-lockfile   # adds mmdb-lib
node --env-file=.env scripts/update-geoip.mjs       # ~60 MB download into data/geoip/ (honours DATA_DIR/GEOIP_DB)
sudo systemctl restart jigsaw-api                   # loads the new code (creates data/stats.db)
curl -s https://jigsaw.dobrovolskyi.com.ua/api/stats/public | head -c 300
# optional, monthly refresh:
sudo cp deploy/jigsaw-geoip.service deploy/jigsaw-geoip.timer /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now jigsaw-geoip.timer
```

The Caddy `handle /api/*` block already proxies these routes; nothing to change there. Then send `/stats` to the bot.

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
- stats: body validation, rate limits, no IP/User-Agent/raw device id on disk, the daily salt, the < 3 threshold, aggregates, geo name mapping (every DB-IP spelling), a missing geo DB, `/stats` (`GEOIP_TEST_DB=<file>` adds a check against the real DB-IP file)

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
