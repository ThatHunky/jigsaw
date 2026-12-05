// The picture attached to a share: a photo of the finished 3D board on the
// table, with the time as the hero and the stats underneath.

const W = 1080;
const H = 1350;
const FELT = '#0e0c1d';
const DUSK = '#2b2650';
const CHALK = '#ece8f7';
const MIST = '#8f89b6';
const LAMP = '#ffc25e';
const DISPLAY = '"Unbounded Variable", "Unbounded", system-ui, sans-serif';
const TEXT = '"Onest Variable", "Onest", system-ui, sans-serif';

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
  await Promise.all([
    document.fonts.load(`800 120px ${DISPLAY}`),
    document.fonts.load(`600 40px ${TEXT}`),
  ]).catch(() => {});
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
  g.fillStyle = DUSK;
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
  g.font = `700 40px ${DISPLAY}`;
  g.fillStyle = MIST;
  g.fillText(card.heading, x, y);

  y += 150;
  g.font = `800 150px ${DISPLAY}`;
  extruded(g, card.time, x - 6, y, LAMP, ['#5a3a06', '#7a4a08', '#a8741f']);

  y += 74;
  g.font = `600 40px ${TEXT}`;
  g.fillStyle = CHALK;
  for (const line of wrapLines(g, card.extra ? `${card.stats} ${card.extra}` : card.stats, W - pad * 2)) {
    g.fillText(line, x, y);
    y += 52;
  }

  g.font = `500 30px ${TEXT}`;
  g.fillStyle = MIST;
  g.textAlign = 'right';
  g.fillText(card.footer, W - pad, H - 48);

  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('encode failed'))), 'image/jpeg', 0.9));
}
