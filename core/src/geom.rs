//! Piece cuts and 3D piece meshes.
//!
//! Board space: x right, y up, z out of the table. The board spans
//! [0, w] x [0, h]; image row 0 is at the top (y = h). One column is 1.0 wide.

use crate::rng::Rng;
use glam::Vec2;

pub const THICKNESS: f32 = 0.065;
pub const BEVEL: f32 = 0.028;

/// Floats per vertex: pos(3) normal(3) uv(2) piece index(1) material(1).
pub const VERT_FLOATS: usize = 10;

pub struct Cuts {
    pub cols: usize,
    pub rows: usize,
    pub cw: f32,
    pub ch: f32,
    /// Horizontal lines r = 0..=rows, one segment per column, left -> right.
    h_edges: Vec<Vec<Vec2>>,
    /// Vertical lines c = 0..=cols, one segment per row, top -> bottom.
    v_edges: Vec<Vec<Vec2>>,
}

impl Cuts {
    pub fn new(cols: usize, rows: usize, cw: f32, ch: f32, rng: &mut Rng) -> Cuts {
        let h = rows as f32 * ch;
        let mut h_edges = Vec::with_capacity((rows + 1) * cols);
        for r in 0..=rows {
            for c in 0..cols {
                let y = h - r as f32 * ch;
                let a = Vec2::new(c as f32 * cw, y);
                let b = Vec2::new((c + 1) as f32 * cw, y);
                h_edges.push(if r == 0 || r == rows { straight(a, b) } else { tab_edge(a, b, rng) });
            }
        }
        let mut v_edges = Vec::with_capacity(rows * (cols + 1));
        for r in 0..rows {
            for c in 0..=cols {
                let x = c as f32 * cw;
                let a = Vec2::new(x, h - r as f32 * ch);
                let b = Vec2::new(x, h - (r + 1) as f32 * ch);
                v_edges.push(if c == 0 || c == cols { straight(a, b) } else { tab_edge(a, b, rng) });
            }
        }
        Cuts { cols, rows, cw, ch, h_edges, v_edges }
    }

    pub fn width(&self) -> f32 {
        self.cols as f32 * self.cw
    }
    pub fn height(&self) -> f32 {
        self.rows as f32 * self.ch
    }

    /// Rest centre of a piece in board space.
    pub fn center(&self, c: usize, r: usize) -> Vec2 {
        Vec2::new((c as f32 + 0.5) * self.cw, self.height() - (r as f32 + 0.5) * self.ch)
    }

    /// Closed outline (CCW, last point not repeated) in board space.
    pub fn outline(&self, c: usize, r: usize) -> Vec<Vec2> {
        let cols = self.cols;
        let bottom = &self.h_edges[(r + 1) * cols + c];
        let right = &self.v_edges[r * (cols + 1) + c + 1];
        let top = &self.h_edges[r * cols + c];
        let left = &self.v_edges[r * (cols + 1) + c];
        let mut out = Vec::with_capacity(bottom.len() * 4);
        let push = |out: &mut Vec<Vec2>, e: &[Vec2], rev: bool| {
            let n = e.len();
            for i in 0..n - 1 {
                out.push(if rev { e[n - 1 - i] } else { e[i] });
            }
        };
        push(&mut out, bottom, false);
        push(&mut out, right, true);
        push(&mut out, top, true);
        push(&mut out, left, false);
        if signed_area(&out) < 0.0 {
            out.reverse();
        }
        out
    }
}

fn straight(a: Vec2, b: Vec2) -> Vec<Vec2> {
    // A few interior points keep the bevel shading even along long straight edges.
    (0..=4).map(|i| a.lerp(b, i as f32 / 4.0)).collect()
}

/// Classic jigsaw tab: three cubic beziers with per-edge jitter.
fn tab_edge(a: Vec2, b: Vec2, rng: &mut Rng) -> Vec<Vec2> {
    let d = b - a;
    let len = d.length();
    let n = Vec2::new(-d.y, d.x) / len;
    let flip = rng.sign();
    let t = rng.range(0.088, 0.108);
    let j = 0.035;
    let (ja, jb, jc, jd, je) =
        (rng.range(-j, j), rng.range(-j, j), rng.range(-j, j), rng.range(-j, j), rng.range(-j, j));
    let p = |x: f32, y: f32| a + d * x + n * (y * flip * len);
    let k = [
        p(0.0, 0.0),
        p(0.2, ja),
        p(0.5 + jb + jd, -t + jc),
        p(0.5 - t + jb, t + jc),
        p(0.5 - 2.0 * t + jb - jd, 3.0 * t + jc),
        p(0.5 + 2.0 * t + jb - jd, 3.0 * t + jc),
        p(0.5 + t + jb, t + jc),
        p(0.5 + jb + jd, -t + jc),
        p(0.8, je),
        p(1.0, 0.0),
    ];
    const STEPS: usize = 10;
    let mut out = vec![k[0]];
    for s in 0..3 {
        let (p0, p1, p2, p3) = (k[s * 3], k[s * 3 + 1], k[s * 3 + 2], k[s * 3 + 3]);
        for i in 1..=STEPS {
            let u = i as f32 / STEPS as f32;
            let iu = 1.0 - u;
            out.push(
                p0 * (iu * iu * iu) + p1 * (3.0 * iu * iu * u) + p2 * (3.0 * iu * u * u) + p3 * (u * u * u),
            );
        }
    }
    out
}

pub fn signed_area(p: &[Vec2]) -> f32 {
    let mut a = 0.0;
    for i in 0..p.len() {
        let (u, v) = (p[i], p[(i + 1) % p.len()]);
        a += u.x * v.y - v.x * u.y;
    }
    a * 0.5
}

pub fn point_in_polygon(p: Vec2, poly: &[Vec2]) -> bool {
    let mut inside = false;
    let n = poly.len();
    let mut j = n - 1;
    for i in 0..n {
        let (a, b) = (poly[i], poly[j]);
        if (a.y > p.y) != (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x {
            inside = !inside;
        }
        j = i;
    }
    inside
}

/// Appends one solid piece (bevelled top, cardboard wall) to `verts`/`idx`.
/// `outline` is CCW in piece-local space (centred on the piece's rest centre).
pub fn build_piece_mesh(
    outline: &[Vec2],
    center: Vec2,
    piece: u32,
    board: Vec2,
    verts: &mut Vec<f32>,
    idx: &mut Vec<u32>,
    earcut: &mut earcut::Earcut<f32>,
) {
    // Per-vertex outward normals; split vertices at sharp corners so they stay crisp.
    let n = outline.len();
    let edge_n = |i: usize| {
        let e = outline[(i + 1) % n] - outline[i];
        Vec2::new(e.y, -e.x).normalize_or_zero()
    };
    // (position, shading normal, miter offset direction)
    let mut ring: Vec<(Vec2, Vec2, Vec2)> = Vec::with_capacity(n + 8);
    for i in 0..n {
        let prev = edge_n((i + n - 1) % n);
        let next = edge_n(i);
        let avg = (prev + next).normalize_or_zero();
        let miter = avg / avg.dot(next).max(0.45);
        if prev.dot(next) < 0.6 {
            ring.push((outline[i], prev, miter));
            ring.push((outline[i], next, miter));
        } else {
            ring.push((outline[i], avg, miter));
        }
    }
    let m = ring.len() as u32;

    let base = (verts.len() / VERT_FLOATS) as u32;
    let mut push = |pos: Vec2, z: f32, nrm: [f32; 3], mat: f32| {
        let b = pos + center;
        verts.extend_from_slice(&[
            pos.x, pos.y, z, nrm[0], nrm[1], nrm[2],
            b.x / board.x, (board.y - b.y) / board.y,
            piece as f32, mat,
        ]);
    };

    // Bevel rings, outermost first: quarter-round from the wall top to the flat top.
    const RINGS: [f32; 4] = [0.0, 0.5235988, 1.0471976, 1.5707964];
    for &th in RINGS.iter() {
        let (s, c) = th.sin_cos();
        let inset = BEVEL * (1.0 - c);
        let z = THICKNESS - BEVEL + BEVEL * s;
        for &(p, nr, miter) in ring.iter() {
            let nn = glam::Vec3::new(nr.x * c, nr.y * c, s).normalize();
            push(p - miter * inset, z, nn.to_array(), 0.0);
        }
    }
    // Cardboard side wall.
    for &z in [THICKNESS - BEVEL, 0.0].iter() {
        for &(p, nr, _) in ring.iter() {
            push(p, z, [nr.x, nr.y, 0.0], 1.0);
        }
    }

    let quad_strip = |idx: &mut Vec<u32>, a0: u32, b0: u32| {
        for i in 0..m {
            let j = (i + 1) % m;
            idx.extend_from_slice(&[a0 + i, a0 + j, b0 + j, a0 + i, b0 + j, b0 + i]);
        }
    };
    for k in 0..3 {
        quad_strip(idx, base + k * m, base + (k + 1) * m);
    }
    quad_strip(idx, base + 4 * m, base + 5 * m);

    // Flat top: triangulate the innermost ring.
    let top0 = base + 3 * m;
    let th = RINGS[3];
    let inset = BEVEL * (1.0 - th.cos());
    let pts: Vec<[f32; 2]> = ring.iter().map(|&(p, _, mi)| (p - mi * inset).to_array()).collect();
    let mut tris: Vec<u32> = Vec::new();
    earcut.earcut(pts.iter().copied(), &[] as &[u32], &mut tris);
    idx.extend(tris.iter().map(|t| top0 + t));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn neighbouring_edges_are_exact_complements() {
        let mut rng = Rng::new(7);
        let cuts = Cuts::new(5, 4, 1.0, 0.9, &mut rng);
        // Piece (1,1)'s right edge must be piece (2,1)'s left edge, reversed.
        let a = cuts.outline(1, 1);
        let b = cuts.outline(2, 1);
        let shared: Vec<_> = a.iter().filter(|p| b.iter().any(|q| (**p - *q).length() < 1e-6)).collect();
        assert!(shared.len() >= 30, "only {} shared points", shared.len());
    }

    #[test]
    fn outlines_are_ccw_and_contain_their_centre() {
        let mut rng = Rng::new(42);
        let cuts = Cuts::new(6, 4, 1.0, 1.1, &mut rng);
        for r in 0..4 {
            for c in 0..6 {
                let o = cuts.outline(c, r);
                assert!(signed_area(&o) > 0.0);
                assert!(point_in_polygon(cuts.center(c, r), &o));
            }
        }
    }

    #[test]
    fn same_seed_same_cuts() {
        let a = Cuts::new(4, 3, 1.0, 1.0, &mut Rng::new(99)).outline(1, 1);
        let b = Cuts::new(4, 3, 1.0, 1.0, &mut Rng::new(99)).outline(1, 1);
        assert_eq!(a, b);
    }

    #[test]
    fn mesh_has_triangulated_top() {
        let mut rng = Rng::new(3);
        let cuts = Cuts::new(3, 3, 1.0, 1.0, &mut rng);
        let c = cuts.center(1, 1);
        let o: Vec<Vec2> = cuts.outline(1, 1).iter().map(|p| *p - c).collect();
        let (mut v, mut i) = (Vec::new(), Vec::new());
        build_piece_mesh(&o, c, 4, Vec2::new(3.0, 3.0), &mut v, &mut i, &mut earcut::Earcut::new());
        assert_eq!(v.len() % VERT_FLOATS, 0);
        assert_eq!(i.len() % 3, 0);
        let nv = (v.len() / VERT_FLOATS) as u32;
        assert!(i.iter().all(|&k| k < nv));
        // ring quads + a top face with roughly (ring - 2) triangles
        assert!(i.len() / 3 > 4 * 2 * o.len() + o.len() - 4);
    }
}
