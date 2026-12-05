// A procedural lo-fi dusk scene used until the curated image pack lands.
// Busy everywhere on purpose: jigsaws need detail across the whole frame.

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

export function placeholderScene(seed = 7, w = 1600, h = 1200): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d')!;
  const r = rng(seed);

  // Sky
  const sky = g.createLinearGradient(0, 0, 0, h * 0.62);
  sky.addColorStop(0, '#1b1446');
  sky.addColorStop(0.45, '#6b2f78');
  sky.addColorStop(0.75, '#e0627a');
  sky.addColorStop(1, '#ffb36b');
  g.fillStyle = sky;
  g.fillRect(0, 0, w, h);

  // Stars
  for (let i = 0; i < 260; i++) {
    const y = Math.pow(r(), 1.8) * h * 0.4;
    g.fillStyle = `rgba(255,240,220,${0.25 + r() * 0.7})`;
    const s = r() < 0.92 ? 1.6 : 3;
    g.fillRect(r() * w, y, s, s);
  }

  // Sun with rings
  const sx = w * 0.64, sy = h * 0.47;
  for (let i = 6; i >= 0; i--) {
    g.fillStyle = `rgba(255,${200 - i * 12},${120 - i * 10},${0.08 + (6 - i) * 0.02})`;
    g.beginPath();
    g.arc(sx, sy, 90 + i * 34, 0, Math.PI * 2);
    g.fill();
  }
  const sun = g.createLinearGradient(0, sy - 110, 0, sy + 110);
  sun.addColorStop(0, '#fff3b0');
  sun.addColorStop(1, '#ff7a59');
  g.fillStyle = sun;
  g.beginPath();
  g.arc(sx, sy, 110, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = '#e0627a';
  for (let i = 0; i < 6; i++) g.fillRect(sx - 120, sy + 20 + i * 16, 240, 4 + i * 1.2);

  // Clouds
  for (let i = 0; i < 14; i++) {
    const cx = r() * w, cy = h * (0.12 + r() * 0.3), cw = 120 + r() * 220;
    g.fillStyle = `rgba(${255},${170 + r() * 50},${190 + r() * 40},${0.18 + r() * 0.2})`;
    for (let k = 0; k < 5; k++) {
      g.beginPath();
      g.ellipse(cx + (k - 2) * cw * 0.22, cy + Math.sin(k) * 8, cw * 0.28, 16 + r() * 14, 0, 0, Math.PI * 2);
      g.fill();
    }
  }

  // Mountain layers
  const layers = ['#a3407a', '#7c2d6e', '#57225f', '#3a1a4f', '#26143c'];
  layers.forEach((col, li) => {
    const base = h * (0.5 + li * 0.07);
    const amp = 110 - li * 12;
    const f1 = 0.002 + r() * 0.003, f2 = 0.007 + r() * 0.006, p1 = r() * 10, p2 = r() * 10;
    g.fillStyle = col;
    g.beginPath();
    g.moveTo(0, h);
    for (let x = 0; x <= w; x += 8) {
      const y = base - amp * (0.6 * Math.sin(x * f1 + p1) + 0.4 * Math.sin(x * f2 + p2)) - amp * 0.3;
      g.lineTo(x, y);
    }
    g.lineTo(w, h);
    g.fill();
    // Trees on the nearer layers
    if (li >= 2) {
      for (let t = 0; t < 40 + li * 20; t++) {
        const x = r() * w;
        const y = base - amp * (0.6 * Math.sin(x * f1 + p1) + 0.4 * Math.sin(x * f2 + p2)) - amp * 0.3 + 6;
        const th = 26 + r() * 40 + li * 6;
        g.fillStyle = li === 4 ? '#1a0e2c' : '#2c1846';
        g.beginPath();
        g.moveTo(x, y - th);
        g.lineTo(x - th * 0.32, y + 4);
        g.lineTo(x + th * 0.32, y + 4);
        g.fill();
      }
    }
  });

  // Village with lit windows
  for (let i = 0; i < 18; i++) {
    const x = 60 + r() * (w - 160), y = h * 0.79 + r() * 50;
    const bw = 50 + r() * 50, bh = 40 + r() * 50;
    g.fillStyle = ['#3d2a5c', '#4a2f63', '#2e2350'][i % 3];
    g.fillRect(x, y - bh, bw, bh);
    g.fillStyle = '#5c2c55';
    g.beginPath();
    g.moveTo(x - 6, y - bh);
    g.lineTo(x + bw / 2, y - bh - 26 - r() * 16);
    g.lineTo(x + bw + 6, y - bh);
    g.fill();
    for (let k = 0; k < 4; k++) {
      if (r() < 0.6) {
        g.fillStyle = r() < 0.5 ? '#ffd27a' : '#ffb35c';
        g.fillRect(x + 8 + (k % 2) * (bw / 2 - 4), y - bh + 10 + Math.floor(k / 2) * 18, 10, 10);
      }
    }
  }

  // Lake with reflections
  const lakeY = h * 0.86;
  const lake = g.createLinearGradient(0, lakeY, 0, h);
  lake.addColorStop(0, '#2b2258');
  lake.addColorStop(1, '#120c2a');
  g.fillStyle = lake;
  g.fillRect(0, lakeY, w, h - lakeY);
  for (let i = 0; i < 70; i++) {
    const y = lakeY + 8 + r() * (h - lakeY - 10);
    const len = 30 + r() * 140;
    const near = Math.abs(r() * w - sx) < 260;
    g.fillStyle = near ? `rgba(255,190,120,${0.3 + r() * 0.4})` : `rgba(230,120,160,${0.1 + r() * 0.25})`;
    g.fillRect((near ? sx - 150 + r() * 300 : r() * w) - len / 2, y, len, 3);
  }

  // Lanterns + birds
  for (let i = 0; i < 9; i++) {
    const x = 100 + i * (w - 200) / 8, y = h * 0.73 + Math.sin(i) * 20;
    g.fillStyle = 'rgba(255,200,120,0.35)';
    g.beginPath();
    g.arc(x, y, 16, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = '#ffd38a';
    g.beginPath();
    g.arc(x, y, 6, 0, Math.PI * 2);
    g.fill();
  }
  g.strokeStyle = '#2a1640';
  g.lineWidth = 3;
  for (let i = 0; i < 12; i++) {
    const x = r() * w, y = h * (0.1 + r() * 0.25), s = 8 + r() * 10;
    g.beginPath();
    g.moveTo(x - s, y);
    g.quadraticCurveTo(x - s / 2, y - s / 2, x, y);
    g.quadraticCurveTo(x + s / 2, y - s / 2, x + s, y);
    g.stroke();
  }
  return c;
}
