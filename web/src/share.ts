// The picture attached to a share: a photo of the finished 3D board on the
// table, with the time as the hero and the stats underneath.

const W = 1080;
const H = 1350;
const FELT = '#0e0c1d';
const FONT = '"Roboto Flex", system-ui, sans-serif';

/** The interface's current colour roles (the scheme taken from the picture). */
function role(name: string, fallback: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(`--md-sys-color-${name}`).trim() || fallback;
}
/** `color` (#rrggbb or rgb()) scaled towards black. */
function shade(color: string, k: number): string {
  const m = color.match(/^#([0-9a-f]{6})$/i);
  const rgb = m ? [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)) : (color.match(/[\d.]+/g) ?? ['0', '0', '0']).slice(0, 3).map(Number);
  return `rgb(${rgb.map((v) => Math.round(v * k)).join(' ')})`;
}
type Stretch = 'normal' | 'semi-expanded' | 'expanded' | 'extra-expanded';
/** Wide type where canvas has fontStretch (Chrome 99+; other engines unverified); elsewhere normal width. */
function setFont(g: CanvasRenderingContext2D, font: string, stretch: Stretch = 'normal') {
  g.font = font;
  if ('fontStretch' in g) (g as CanvasRenderingContext2D & { fontStretch: string }).fontStretch = stretch;
}

export type ShareCard = {
  heading: string; // "Daily puzzle #5" or the wordmark
  time: string; // "3:12"
  stats: string; // "35 pieces. Combo ×5."
  extra?: string; // "Streak: 3 days."
  footer: string; // site address
};

/** Rounded rectangle path (ctx.roundRect is missing before Safari 16 / Firefox 112). */
function rounded(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}

function wrapLines(g: CanvasRenderingContext2D, text: string, max: number): string[] {
  const out: string[] = [];
  let line = '';
  for (const w of text.split(' ')) {
    const next = line ? `${line} ${w}` : w;
    if (g.measureText(next).width > max && line) {
      out.push(line);
      line = w;
    } else line = next;
  }
  if (line) out.push(line);
  return out;
}

/** Extruded type, like the menu wordmark: a stack of darker copies under the face. */
function extruded(g: CanvasRenderingContext2D, text: string, x: number, y: number, face: string, sides: string[]) {
  sides.forEach((c, i) => {
    g.fillStyle = c;
    g.fillText(text, x, y + (sides.length - i) * 2);
  });
  g.fillStyle = face;
  g.fillText(text, x, y);
}

export async function composeShare(board: ImageBitmap, card: ShareCard): Promise<Blob> {
  const all = `${card.heading}${card.time}${card.stats}${card.extra ?? ''}${card.footer}`;
  await Promise.all([
    document.fonts.load(`900 extra-expanded 150px ${FONT}`, all),
    document.fonts.load(`600 40px ${FONT}`, all),
  ]).catch(() => {});
  const MAT = role('surface-container-high', '#201f26');
  const ON = role('on-surface', '#e8e3f0');
  const MUTED = role('on-surface-variant', '#ada9b5');
  const HERO = role('primary', '#c7bfff');
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d')!;
  g.fillStyle = FELT;
  g.fillRect(0, 0, W, H);

  // The board photo, framed like a print on a dusk mat.
  const pad = 60;
  const boxW = W - pad * 2;
  const boxH = 780;
  const k = Math.min(boxW / board.width, boxH / board.height);
  const bw = board.width * k;
  const bh = board.height * k;
  const bx = (W - bw) / 2;
  const by = pad + (boxH - bh) / 2;
  g.fillStyle = MAT;
  rounded(g, pad - 14, pad - 14, boxW + 28, boxH + 28, 44);
  g.fill();
  g.save();
  rounded(g, pad, pad, boxW, boxH, 32);
  g.clip();
  g.fillStyle = FELT;
  g.fillRect(pad, pad, boxW, boxH);
  g.imageSmoothingQuality = 'high';
  g.drawImage(board, bx, by, bw, bh);
  g.restore();

  // Text block.
  const x = pad;
  let y = pad + boxH + 104;
  g.textBaseline = 'alphabetic';
  setFont(g, `700 40px ${FONT}`, 'semi-expanded');
  g.fillStyle = MUTED;
  g.fillText(card.heading, x, y);

  y += 150;
  setFont(g, `900 150px ${FONT}`, 'extra-expanded');
  const edge = (k: number) => shade(HERO, k / 100);
  extruded(g, card.time, x - 6, y, HERO, [edge(25), edge(40), edge(60)]);

  y += 74;
  setFont(g, `600 40px ${FONT}`);
  g.fillStyle = ON;
  for (const line of wrapLines(g, card.extra ? `${card.stats} ${card.extra}` : card.stats, W - pad * 2)) {
    g.fillText(line, x, y);
    y += 52;
  }

  setFont(g, `500 30px ${FONT}`);
  g.fillStyle = MUTED;
  g.textAlign = 'right';
  g.fillText(card.footer, W - pad, H - 48);

  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('encode failed'))), 'image/jpeg', 0.9));
}
