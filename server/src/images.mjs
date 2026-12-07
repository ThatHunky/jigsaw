// Image checks and renditions.
//
// The rendition sizes and encoder settings are COPIED from
// scripts/process-images.mjs (which runs on import, so it cannot be imported).
// Keep the two in step: community puzzles must look exactly like pack puzzles.

import { join } from 'node:path';
import { rm } from 'node:fs/promises';
import sharp from 'sharp';

sharp.cache(false);

// --- copied from scripts/process-images.mjs ---------------------------------
const SIZES = [
  { key: '2048', w: 2048 },
  { key: '1024', w: 1024 },
];
const THUMB_W = 320;
const AVIF = { quality: 55, effort: 4, chromaSubsampling: '4:2:0' };
const WEBP = { quality: 82, effort: 5, smartSubsample: true };
const THUMB_WEBP = { quality: 78, effort: 5 };

export const outNames = (id) => ({
  avif2048: `${id}-2048.avif`,
  webp2048: `${id}-2048.webp`,
  avif1024: `${id}-1024.avif`,
  webp1024: `${id}-1024.webp`,
  thumb: `${id}-thumb.webp`,
});

// Centre crop rectangle for 4:3.
function crop43(w, h) {
  if (w * 3 > h * 4) {
    const cw = Math.round((h * 4) / 3);
    return { left: Math.floor((w - cw) / 2), top: 0, width: cw, height: h };
  }
  const ch = Math.round((w * 3) / 4);
  return { left: 0, top: Math.floor((h - ch) / 2), width: w, height: ch };
}
// -----------------------------------------------------------------------------

export const MAX_W = 2048; // the client caps at 2048; larger inputs are downscaled
export const MIN_W = 640; // smaller photos make blurry puzzles (640 lets Telegram-compressed photos and portrait screenshots in; the owner still sees each one)
const MAX_INPUT_PIXELS = 4096 * 4096; // decompression-bomb guard
// The owner's own uploads through the bot: phone originals up to 64 MP.
const OWNER_MAX_PIXELS = 8192 * 8192;
const ASPECT_TOLERANCE = 0.03; // the client sends an exact 4:3 crop; allow rounding
const ACCEPTED_FORMATS = new Set(['jpeg', 'png', 'webp', 'heif']); // heif = AVIF/HEIC

export class ImageError extends Error {
  constructor(code, detail) {
    super(detail || code);
    this.code = code;
  }
}

const open = (buf, maxPixels) => sharp(buf, { limitInputPixels: maxPixels, failOn: 'error', pages: 1 });

/**
 * Verifies that `buf` really is a still 4:3 photo and re-encodes it.
 * The uploaded bytes are never stored: the result is a fresh WebP with no
 * EXIF/GPS/XMP/ICC metadata (sharp drops metadata unless asked to keep it).
 * @returns {Promise<{ webp: Buffer, width: number, height: number, dhash: string }>}
 */
export const normalizeUpload = (buf) => normalize(buf, { strictAspect: true, maxPixels: MAX_INPUT_PIXELS });

/**
 * The owner's upload through the bot: any aspect ratio (centre-cropped to 4:3) and
 * larger originals. Same checks and clean re-encode otherwise.
 */
export const normalizeOwnerImage = (buf) => normalize(buf, { strictAspect: false, maxPixels: OWNER_MAX_PIXELS });

async function normalize(buf, { strictAspect, maxPixels }) {
  let meta;
  try {
    meta = await sharp(buf, { limitInputPixels: maxPixels }).metadata();
  } catch {
    throw new ImageError('bad_image', 'not a decodable image');
  }
  if (!ACCEPTED_FORMATS.has(meta.format)) throw new ImageError('bad_image', `format ${meta.format} not accepted`);
  if ((meta.pages ?? 1) > 1) throw new ImageError('bad_image', 'animated or multi-page images are not accepted');

  const swap = (meta.orientation ?? 1) >= 5;
  const w = swap ? meta.height : meta.width;
  const h = swap ? meta.width : meta.height;
  if (!w || !h) throw new ImageError('bad_image', 'missing dimensions');
  if (strictAspect && Math.abs(w / h - 4 / 3) > (4 / 3) * ASPECT_TOLERANCE) throw new ImageError('wrong_aspect', `${w}x${h} is not 4:3`);
  const crop = crop43(w, h);
  if (crop.width < MIN_W) throw new ImageError('too_small', `${w}x${h} gives a ${crop.width} px wide 4:3 crop, below ${MIN_W}`);

  const outW = Math.min(crop.width, MAX_W);
  const outH = Math.round((outW * 3) / 4);
  try {
    // Full decode (failOn: 'error' rejects truncated/corrupt data), auto-orient,
    // exact 4:3, flatten any alpha, sRGB, re-encode.
    const pixels = await open(buf, maxPixels)
      .rotate()
      .extract(crop)
      .resize(outW, outH, { kernel: 'lanczos3' })
      .flatten({ background: '#ffffff' })
      .toColourspace('srgb')
      .png()
      .toBuffer();
    const webp = await sharp(pixels).webp({ quality: 92, effort: 4 }).toBuffer();
    return { webp, width: outW, height: outH, dhash: await dhash(pixels) };
  } catch (e) {
    if (e instanceof ImageError) throw e;
    throw new ImageError('bad_image', 'image failed to decode');
  }
}

/** 64-bit difference hash (hex) for spotting re-submissions of the same photo. */
export async function dhash(buf) {
  const px = await sharp(buf).greyscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer();
  let bits = 0n;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) bits = (bits << 1n) | (px[y * 9 + x] > px[y * 9 + x + 1] ? 1n : 0n);
  }
  return bits.toString(16).padStart(16, '0');
}

export function hamming(a, b) {
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let n = 0;
  while (x) {
    n += Number(x & 1n);
    x >>= 1n;
  }
  return n;
}

/** JPEG preview for the Telegram review message. */
export const reviewPreview = (webp) => sharp(webp).resize(1280).jpeg({ quality: 85 }).toBuffer();

/**
 * Writes the pack renditions for an approved image into `dir`.
 * @returns {Promise<Record<string,string>>} file names relative to `dir`
 */
export async function renderRenditions(srcWebp, dir, id) {
  const names = outNames(id);
  try {
    const base = await sharp(srcWebp).png().toBuffer();
    const { width: srcW } = await sharp(base).metadata();
    for (const { key, w } of SIZES) {
      let img = sharp(base).resize(w, (w * 3) / 4, { kernel: 'lanczos3' });
      // Light sharpening when upscaling, as in process-images.mjs.
      if (w > srcW) img = img.sharpen({ sigma: 0.6 });
      const buf = await img.toBuffer();
      await sharp(buf).avif(AVIF).toFile(join(dir, names[`avif${key}`]));
      await sharp(buf).webp(WEBP).toFile(join(dir, names[`webp${key}`]));
    }
    await sharp(base)
      .resize(THUMB_W, (THUMB_W * 3) / 4, { kernel: 'lanczos3' })
      .webp(THUMB_WEBP)
      .toFile(join(dir, names.thumb));
  } catch (e) {
    await removeRenditions(dir, id);
    throw e;
  }
  return names;
}

export async function removeRenditions(dir, id) {
  await Promise.all(Object.values(outNames(id)).map((n) => rm(join(dir, n), { force: true })));
}

export const RENDITION_SIZE = { w: SIZES[0].w, h: (SIZES[0].w * 3) / 4 };
