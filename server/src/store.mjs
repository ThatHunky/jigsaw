// Pending queue and published community pool, both plain files.
//
//   data/pending/<id>.webp   normalised upload (no metadata), never served
//   data/pending/<id>.json   { id, createdAt, nickname, title, width, height, dhash, submitter, tgMessageId? }
//   data/community/<id>-{2048,1024}.{avif,webp}, <id>-thumb.webp
//   data/community/manifest.json   served to the PWA, newest first
//
// Every mutation runs through one serial queue, and manifest.json is replaced
// atomically (write tmp + rename), so readers never see a half-written file.

import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hamming, removeRenditions, renderRenditions, RENDITION_SIZE } from './images.mjs';

export const ID_RE = /^c\d{6}-[a-z2-7]{8}$/;
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
const DUP_DISTANCE = 4; // dHash bits; near-identical re-encodes land well under this

export function newId(now = new Date()) {
  const ymd = now.toISOString().slice(2, 10).replaceAll('-', '');
  const rand = [...randomBytes(8)].map((b) => B32[b & 31]).join('');
  return `c${ymd}-${rand}`;
}

export class Store {
  constructor({ pendingDir, communityDir }) {
    this.pendingDir = pendingDir;
    this.communityDir = communityDir;
    this.manifestPath = join(communityDir, 'manifest.json');
    this.chain = Promise.resolve();
  }

  async init() {
    await mkdir(this.pendingDir, { recursive: true, mode: 0o750 });
    await mkdir(this.communityDir, { recursive: true });
    try {
      await readFile(this.manifestPath);
    } catch {
      await this.#writeManifest([]);
    }
  }

  /** Runs `fn` after every earlier mutation has finished. */
  serial(fn) {
    const p = this.chain.then(fn);
    this.chain = p.catch(() => {});
    return p;
  }

  #pendingPaths(id) {
    if (!ID_RE.test(id)) throw new Error(`invalid id ${JSON.stringify(id)}`);
    return { img: join(this.pendingDir, `${id}.webp`), meta: join(this.pendingDir, `${id}.json`) };
  }

  async readManifest() {
    return JSON.parse(await readFile(this.manifestPath, 'utf8'));
  }

  async #writeManifest(entries) {
    const tmp = `${this.manifestPath}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(entries, null, 2) + '\n');
    await rename(tmp, this.manifestPath);
  }

  async listPending() {
    const out = [];
    for (const f of await readdir(this.pendingDir)) {
      if (!f.endsWith('.json')) continue;
      try {
        out.push(JSON.parse(await readFile(join(this.pendingDir, f), 'utf8')));
      } catch {
        /* half-written or foreign file: ignore */
      }
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async countPending() {
    return (await readdir(this.pendingDir)).filter((f) => f.endsWith('.json')).length;
  }

  async getPending(id) {
    if (!ID_RE.test(id)) return null;
    try {
      return JSON.parse(await readFile(this.#pendingPaths(id).meta, 'utf8'));
    } catch {
      return null;
    }
  }

  readPendingImage(id) {
    return readFile(this.#pendingPaths(id).img);
  }

  /** Id of a pending or published image that looks the same, or null. */
  async findDuplicate(dhash) {
    const all = [...(await this.listPending()), ...(await this.readManifest())];
    const hit = all.find((e) => e.dhash && hamming(e.dhash, dhash) <= DUP_DISTANCE);
    return hit ? hit.id : null;
  }

  /** Adds a normalised upload to the queue. Returns the new pending record. */
  addPending({ webp, width, height, dhash }, { nickname, title, submitter }, maxPending) {
    return this.serial(async () => {
      if ((await this.countPending()) >= maxPending) return { error: 'queue_full' };
      const dup = await this.findDuplicate(dhash);
      if (dup) return { error: 'duplicate' };
      const id = newId();
      const p = this.#pendingPaths(id);
      const record = { id, createdAt: new Date().toISOString(), nickname, title, width, height, dhash, submitter };
      await writeFile(p.img, webp, { mode: 0o640 });
      await writeFile(p.meta, JSON.stringify(record, null, 2), { mode: 0o640 });
      return { record };
    });
  }

  setPendingField(id, fields) {
    return this.serial(async () => {
      const rec = await this.getPending(id);
      if (!rec) return null;
      Object.assign(rec, fields);
      await writeFile(this.#pendingPaths(id).meta, JSON.stringify(rec, null, 2), { mode: 0o640 });
      return rec;
    });
  }

  /**
   * Publishes a pending image. Idempotent: a second approve of the same id
   * reports 'already_published'.
   * @returns {Promise<{ entry?: object, status: 'published'|'already_published'|'missing' }>}
   */
  approve(id) {
    return this.serial(async () => {
      if (!ID_RE.test(id)) return { status: 'missing' };
      const manifest = await this.readManifest();
      const existing = manifest.find((e) => e.id === id);
      if (existing) return { status: 'already_published', entry: existing };
      const rec = await this.getPending(id);
      if (!rec) return { status: 'missing' };

      const entry = await this.#publish(manifest, id, await this.readPendingImage(id), {
        style: 'community',
        title: rec.title || 'Community photo',
        by: rec.nickname || null,
        dhash: rec.dhash,
      });
      await this.#deletePending(id);
      return { status: 'published', entry };
    });
  }

  /**
   * The owner's own picture (sent to the bot): published at once, no review step.
   * @returns {Promise<{ entry?: object, status: 'published'|'duplicate', duplicateOf?: string }>}
   */
  publishOwn({ webp, dhash }, { title }) {
    return this.serial(async () => {
      const dup = await this.findDuplicate(dhash);
      if (dup) return { status: 'duplicate', duplicateOf: dup };
      const entry = await this.#publish(await this.readManifest(), newId(), webp, {
        style: 'curated',
        title: title || 'Photo',
        by: null,
        dhash,
      });
      return { status: 'published', entry };
    });
  }

  /** Renders the renditions, then puts the entry at the top of the manifest. */
  async #publish(manifest, id, srcWebp, { style, title, by, dhash }) {
    const files = await renderRenditions(srcWebp, this.communityDir, id);
    const entry = {
      id,
      style,
      title,
      by,
      added: new Date().toISOString(),
      w: RENDITION_SIZE.w,
      h: RENDITION_SIZE.h,
      files,
      dhash,
    };
    try {
      await this.#writeManifest([entry, ...manifest]);
    } catch (e) {
      await removeRenditions(this.communityDir, id);
      throw e;
    }
    return entry;
  }

  /** Deletes a pending submission and its image. */
  reject(id) {
    return this.serial(async () => {
      if (!(await this.getPending(id))) return { status: 'missing' };
      await this.#deletePending(id);
      return { status: 'rejected' };
    });
  }

  /** Takes a published image down: manifest first, then its files. */
  unpublish(id) {
    return this.serial(async () => {
      if (!ID_RE.test(id)) return { status: 'missing' };
      const manifest = await this.readManifest();
      if (!manifest.some((e) => e.id === id)) return { status: 'missing' };
      await this.#writeManifest(manifest.filter((e) => e.id !== id));
      await removeRenditions(this.communityDir, id);
      return { status: 'removed' };
    });
  }

  /** Deletes pending submissions older than `ttlMs`. Returns their ids. */
  expirePending(ttlMs, now = Date.now()) {
    return this.serial(async () => {
      const gone = [];
      for (const rec of await this.listPending()) {
        if (now - Date.parse(rec.createdAt) > ttlMs) {
          await this.#deletePending(rec.id);
          gone.push(rec.id);
        }
      }
      return gone;
    });
  }

  async #deletePending(id) {
    const p = this.#pendingPaths(id);
    await rm(p.img, { force: true });
    await rm(p.meta, { force: true });
  }
}
