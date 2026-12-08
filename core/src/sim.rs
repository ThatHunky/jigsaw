//! Puzzle state and physics: floating loose pieces, drag with 3D tilt, snapping,
//! landing impacts, combos. Pure logic, no web APIs, so it runs under `cargo test`.

use crate::geom::{Cuts, THICKNESS, point_in_polygon};
use crate::particles::Particles;
use crate::rng::Rng;
use glam::{Quat, Vec2, Vec3};

pub const FLOAT_Z: f32 = 0.2;
pub const LIFT_Z: f32 = 0.65;
const SNAP_TOL: f32 = 0.3;
const MAGNET: f32 = 0.55;
pub const COMBO_WINDOW: f32 = 3.0;
pub const BOARD: usize = 0;

pub mod ev {
    pub const PICKUP: f32 = 1.0; // a = group size
    pub const DROP: f32 = 2.0; // a = throw speed
    pub const SNAP: f32 = 3.0; // a = combo, b = group size after, c = 1 if onto the board
    pub const IMPACT: f32 = 4.0; // a = intensity 0..1, b = pieces landing
    pub const MAGNET: f32 = 5.0;
    pub const EDGE_DONE: f32 = 6.0;
    pub const COMPLETE: f32 = 7.0; // a = seconds, b = best combo
    pub const PROGRESS: f32 = 8.0; // a = placed, b = total
}
/// type, a, b, c, world x, y, z
pub const EV_FLOATS: usize = 7;
/// Floats per piece pose: pos(3) scale, quat(4), glow gloss pad pad.
pub const POSE_FLOATS: usize = 12;

pub struct Piece {
    pub col: usize,
    pub row: usize,
    pub center: Vec2,
    pub outline: Vec<Vec2>,
    half: Vec2,
    pub group: usize,
    pub border: bool,
    pub glow: f32,
    /// 1 while loose (glossy), easing to 0 after it locks: placed pieces show
    /// the picture's true colours, without the gloss popping off.
    pub gloss: f32,
    voff: Vec3,
    vvel: Vec3,
    vtilt: Vec2,
    vtilt_v: Vec2,
    landing: u32,
}

pub struct Group {
    pub members: Vec<usize>,
    pub alive: bool,
    pub locked: bool,
    anchor: Vec2,
    pub offset: Vec2,
    vel: Vec2,
    z: f32,
    zv: f32,
    zbias: f32,
    tilt: Vec2,
    tilt_v: Vec2,
    rank: u32,
    phase: f32,
    /// Intro burst: fly from the assembled picture out to this scatter offset.
    fly_to: Option<Vec2>,
    fly_delay: f32,
}

struct Drag {
    group: usize,
    grab: Vec2,
    target: Vec2,
    vel: Vec2,
    magnet: Option<usize>,
}

struct Landing {
    batch: u32,
    emitted: bool,
    age: f32,
    size: usize,
}

pub struct Sim {
    pub cuts: Cuts,
    pub pieces: Vec<Piece>,
    pub groups: Vec<Group>,
    pub w: f32,
    pub h: f32,
    pub bmin: Vec2,
    pub bmax: Vec2,
    drag: Option<Drag>,
    pub time: f32,
    pub elapsed: f32,
    pub started: bool,
    pub complete: bool,
    pub complete_t: f32,
    pub combo: u32,
    pub best_combo: u32,
    last_snap: f32,
    pub events: Vec<f32>,
    edge_done: bool,
    border_total: usize,
    rank_counter: u32,
    batch_counter: u32,
    landings: Vec<Landing>,
    pub particles: Particles,
    pub sheen: f32,
    confetti_done: bool,
    /// Camera position: lifted pieces are matched by where they appear, not by
    /// their raw xy, so a drop lands where the player saw it.
    pub eye: Vec3,
    /// False for the menu preview: finishing it skips confetti and the lift.
    pub celebrate: bool,
    /// Pause sheet open: the timer and the combo window stand still.
    pub paused: bool,
    /// Picture hint on (easy mode): a piece locks on its own spot even on an
    /// empty stretch of board. Off, it needs a placed neighbour, or to be a
    /// corner, so sweeping a piece over the board cannot find its spot by feel.
    pub free_snap: bool,
}

fn spring(x: &mut f32, v: &mut f32, target: f32, omega: f32, zeta: f32, dt: f32) {
    let a = -omega * omega * (*x - target) - 2.0 * zeta * omega * *v;
    *v += a * dt;
    *x += *v * dt;
}

fn spring2(x: &mut Vec2, v: &mut Vec2, target: Vec2, omega: f32, zeta: f32, dt: f32) {
    spring(&mut x.x, &mut v.x, target.x, omega, zeta, dt);
    spring(&mut x.y, &mut v.y, target.y, omega, zeta, dt);
}

impl Sim {
    /// `ch` is the cell height relative to a cell width of 1.0.
    pub fn new(cols: usize, rows: usize, ch: f32, seed: u64, view_aspect: f32) -> Sim {
        let mut rng = Rng::new(seed);
        let cuts = Cuts::new(cols, rows, 1.0, ch, &mut rng);
        let mut pieces = Vec::with_capacity(cols * rows);
        let mut groups = vec![Group::new(vec![], Vec2::new(cuts.width() * 0.5, cuts.height() * 0.5), 0.0)];
        groups[BOARD].locked = true;
        for r in 0..rows {
            for c in 0..cols {
                let center = cuts.center(c, r);
                let outline: Vec<Vec2> = cuts.outline(c, r).iter().map(|p| *p - center).collect();
                let half = outline.iter().fold(Vec2::ZERO, |m, p| m.max(p.abs()));
                let i = pieces.len();
                pieces.push(Piece {
                    col: c,
                    row: r,
                    center,
                    outline,
                    half,
                    group: i + 1,
                    border: c == 0 || r == 0 || c == cols - 1 || r == rows - 1,
                    glow: 0.0,
                    gloss: 1.0,
                    voff: Vec3::ZERO,
                    vvel: Vec3::ZERO,
                    vtilt: Vec2::ZERO,
                    vtilt_v: Vec2::ZERO,
                    landing: 0,
                });
                groups.push(Group::new(vec![i], center, rng.range(0.0, 6.283)));
            }
        }
        let border_total = pieces.iter().filter(|p| p.border).count();
        let (w, h) = (cuts.width(), cuts.height());
        let mut sim = Sim {
            cuts,
            pieces,
            groups,
            w,
            h,
            bmin: Vec2::ZERO,
            bmax: Vec2::new(w, h),
            drag: None,
            time: 0.0,
            elapsed: 0.0,
            started: false,
            complete: false,
            complete_t: 0.0,
            combo: 0,
            best_combo: 0,
            last_snap: -100.0,
            events: Vec::new(),
            edge_done: false,
            border_total,
            rank_counter: 0,
            batch_counter: 0,
            landings: Vec::new(),
            particles: Particles::new(),
            sheen: -10.0,
            confetti_done: false,
            eye: Vec3::new(w * 0.5, h * 0.5, 1.0e5),
            celebrate: true,
            paused: false,
            free_snap: false,
        };
        sim.layout(view_aspect, &mut rng);
        for g in sim.groups.iter_mut().skip(1) {
            g.z = FLOAT_Z;
        }
        sim
    }

    /// Scatter loose pieces beside the board: below it on portrait screens,
    /// left and right of it on landscape ones. The tray is packed tight (a pitch
    /// just over the separation radius) and its band is shaped so the whole table
    /// fills the screen: the camera then sits as close as it can.
    fn layout(&mut self, view_aspect: f32, rng: &mut Rng) {
        let n = self.pieces.len();
        let (w, h) = (self.w, self.h);
        let p = 1.12 * self.cuts.ch.max(1.0);
        let gap = 0.5;
        let aspect = view_aspect.max(0.2);
        // How close the camera can get to a table of this size: bigger is better.
        let zoom = |lo: Vec2, hi: Vec2| (aspect / (hi.x - lo.x)).min(1.0 / (hi.y - lo.y));
        let mut slots = Vec::new();
        if view_aspect < 1.1 {
            // Rows below the board, at least as wide as it; wider while that lets the camera in closer.
            let min_cols = ((w + 0.6) / p).floor().max(1.0) as usize;
            let shape = |cols: usize| {
                let rows = n.div_ceil(cols);
                let x0 = (w - cols as f32 * p) * 0.5;
                let lo = Vec2::new(x0.min(-0.3) - 0.25, -gap - rows as f32 * p - 0.25);
                let hi = Vec2::new((x0 + cols as f32 * p).max(w + 0.3) + 0.25, h + 0.35);
                (rows, x0, lo, hi)
            };
            let cols = (min_cols..=n.max(min_cols)).fold(min_cols, |best, c| {
                let (_, _, lo, hi) = shape(c);
                let (_, _, blo, bhi) = shape(best);
                if zoom(lo, hi) > zoom(blo, bhi) * 1.001 { c } else { best }
            });
            let (rows, x0, lo, hi) = shape(cols);
            let px = if cols == min_cols { (w + 0.6) / cols as f32 } else { p };
            let x0 = if cols == min_cols { -0.3 } else { x0 };
            for k in 0..rows * cols {
                slots.push(Vec2::new(x0 + ((k % cols) as f32 + 0.5) * px, -gap - ((k / cols) as f32 + 0.5) * p));
            }
            self.bmin = lo;
            self.bmax = hi;
        } else {
            // Columns left and right of the board, at least as tall as it; taller while that
            // lets the camera in closer (wide screens have room above and below).
            let min_rows = ((h + 0.6) / p).floor().max(1.0) as usize;
            let shape = |rows: usize| {
                let total = n.div_ceil(rows);
                let left = total.div_ceil(2);
                let right = total - left;
                let y0 = (h - rows as f32 * p) * 0.5;
                let lo = Vec2::new(-gap - left as f32 * p - 0.25, y0.min(-0.3) - 0.25);
                let hi = Vec2::new(w + gap + right as f32 * p + 0.25, (y0 + rows as f32 * p).max(h + 0.3) + 0.25);
                (total, left, y0, lo, hi)
            };
            let rows = (min_rows..=n.max(min_rows)).fold(min_rows, |best, r| {
                let (_, _, _, lo, hi) = shape(r);
                let (_, _, _, blo, bhi) = shape(best);
                if zoom(lo, hi) > zoom(blo, bhi) * 1.001 { r } else { best }
            });
            let (total, left, y0, lo, hi) = shape(rows);
            let py = if rows == min_rows { (h + 0.6) / rows as f32 } else { p };
            let y1 = if rows == min_rows { h + 0.3 } else { y0 + rows as f32 * p };
            for k in 0..rows * total {
                let (col, row) = (k / rows, k % rows);
                let y = y1 - (row as f32 + 0.5) * py;
                let x = if col < left {
                    -gap - (col as f32 + 0.5) * p
                } else {
                    w + gap + ((col - left) as f32 + 0.5) * p
                };
                slots.push(Vec2::new(x, y));
            }
            self.bmin = lo;
            self.bmax = hi;
        }
        // A part-filled last row or column leaves its gaps at the far edge, not beside the board.
        let far = |s: &Vec2| (-s.x).max(s.x - w).max(-s.y).max(s.y - h);
        slots.sort_by(|a, b| far(a).total_cmp(&far(b)));
        slots.truncate(n);
        rng.shuffle(&mut slots);
        for i in 0..n {
            let s = slots[i] + Vec2::new(rng.range(-0.04, 0.04), rng.range(-0.04, 0.04));
            let g = self.pieces[i].group;
            self.groups[g].offset = s - self.pieces[i].center;
        }
    }

    pub fn total(&self) -> usize {
        self.pieces.len()
    }
    pub fn placed(&self) -> usize {
        self.groups[BOARD].members.len()
    }
    pub fn dragging(&self) -> bool {
        self.drag.is_some()
    }
    /// 0..1 of the combo window left, 0 when no combo is running.
    pub fn combo_meter(&self) -> f32 {
        if self.combo < 2 {
            return 0.0;
        }
        (1.0 - (self.time - self.last_snap) / COMBO_WINDOW).max(0.0)
    }

    fn emit(&mut self, t: f32, a: f32, b: f32, c: f32, p: Vec3) {
        self.events.extend_from_slice(&[t, a, b, c, p.x, p.y, p.z]);
    }

    pub fn piece_pose(&self, i: usize) -> (Vec3, Quat) {
        let p = &self.pieces[i];
        let g = &self.groups[p.group];
        let q = Quat::from_scaled_axis(Vec3::new(g.tilt.x, g.tilt.y, 0.0));
        let rel = (p.center - g.anchor).extend(0.0);
        let pivot = (g.anchor + g.offset).extend(g.z + g.zbias);
        let pos = pivot + q * rel + p.voff;
        let rot = q * Quat::from_scaled_axis(Vec3::new(p.vtilt.x, p.vtilt.y, 0.0));
        (pos, rot)
    }

    fn group_center(&self, g: usize) -> Vec3 {
        let gr = &self.groups[g];
        let n = gr.members.len().max(1) as f32;
        gr.members.iter().map(|&m| self.piece_pose(m).0).sum::<Vec3>() / n
    }

    /// Topmost loose group under a ray, and the hit point on that piece's top.
    pub fn pick(&self, ro: Vec3, rd: Vec3) -> Option<(usize, Vec2)> {
        if rd.z.abs() < 1e-6 {
            return None;
        }
        let mut best: Option<(f32, usize, Vec2)> = None;
        let mut near: Option<(f32, usize, Vec2)> = None;
        for (gi, g) in self.groups.iter().enumerate() {
            if !g.alive || g.locked {
                continue;
            }
            for &m in &g.members {
                let (pos, _) = self.piece_pose(m);
                let zt = pos.z + THICKNESS;
                let hit = ro + rd * ((zt - ro.z) / rd.z);
                let local = hit.truncate() - pos.truncate();
                let p = &self.pieces[m];
                if local.x.abs() <= p.half.x
                    && local.y.abs() <= p.half.y
                    && point_in_polygon(local, &p.outline)
                    && best.is_none_or(|b| zt > b.0)
                {
                    best = Some((zt, gi, hit.truncate()));
                }
                // Fat-finger fallback: closest centre within reach.
                let d = local.length();
                if d < 0.6 && near.is_none_or(|n| d < n.0) {
                    near = Some((d, gi, hit.truncate()));
                }
            }
        }
        best.or(near).map(|(_, g, h)| (g, h))
    }

    pub fn begin_drag(&mut self, g: usize, hit: Vec2) {
        if self.complete || g == BOARD || !self.groups[g].alive {
            return;
        }
        self.started = true;
        self.rank_counter += 1;
        let gr = &mut self.groups[g];
        gr.rank = self.rank_counter;
        gr.vel = Vec2::ZERO;
        gr.fly_to = None;
        let off = gr.offset;
        let size = gr.members.len() as f32;
        self.drag = Some(Drag { group: g, grab: hit - off, target: off, vel: Vec2::ZERO, magnet: None });
        let c = self.group_center(g);
        self.emit(ev::PICKUP, size, 0.0, 0.0, c);
    }

    /// How far (world units) the held piece reaches below the grab point:
    /// the bottom of the grabbed member, so a lift can clear the fingertip.
    pub fn drag_reach_below(&self) -> Option<f32> {
        let d = self.drag.as_ref()?;
        let m = self.groups[d.group]
            .members
            .iter()
            .map(|&m| &self.pieces[m])
            .min_by(|a, b| (a.center - d.grab).length_squared().total_cmp(&(b.center - d.grab).length_squared()))?;
        Some((d.grab.y - (m.center.y - m.half.y)).max(0.0))
    }

    /// Finger ray while dragging; the piece rides on the lift plane under it.
    pub fn drag_to(&mut self, ro: Vec3, rd: Vec3) {
        if let Some(d) = &mut self.drag {
            if rd.z.abs() < 1e-6 {
                return;
            }
            let zt = LIFT_Z + THICKNESS;
            let f = ro + rd * ((zt - ro.z) / rd.z);
            d.target = f.truncate() - d.grab;
        }
    }

    pub fn end_drag(&mut self) {
        let Some(d) = self.drag.take() else { return };
        let g = d.group;
        if let Some((target, into, _)) = self.find_snap(g, SNAP_TOL) {
            self.snap(g, target, into);
            self.settle();
        } else {
            let v = d.vel.clamp_length_max(7.0);
            self.groups[g].vel = v * 0.6;
            let c = self.group_center(g);
            self.emit(ev::DROP, v.length(), 0.0, 0.0, c);
        }
    }

    /// Where group `g` appears to sit on the table: its pivot projected along
    /// the view ray down to z = 0, as a board offset.
    fn table_offset(&self, g: usize) -> Vec2 {
        let gr = &self.groups[g];
        let pivot = (gr.anchor + gr.offset).extend(gr.z + gr.zbias);
        let d = pivot - self.eye;
        if pivot.z <= 1e-4 || d.z > -1e-6 {
            return gr.offset;
        }
        (self.eye + d * (-self.eye.z / d.z)).truncate() - gr.anchor
    }

    /// Debug: (apparent offset from home, raw offset, z) of piece `i`'s group.
    pub fn debug_offsets(&self, i: usize) -> [f32; 5] {
        let g = self.pieces[i].group;
        let t = self.table_offset(g);
        let o = self.groups[g].offset;
        [t.x, t.y, o.x, o.y, self.groups[g].z]
    }

    /// Inverse of `table_offset` at the group's current height.
    fn lifted_offset(&self, g: usize, table: Vec2) -> Vec2 {
        let gr = &self.groups[g];
        let b = (gr.anchor + table).extend(0.0);
        let d = b - self.eye;
        if d.z > -1e-6 {
            return table;
        }
        let z = gr.z + gr.zbias;
        (self.eye + d * ((z - self.eye.z) / d.z)).truncate() - gr.anchor
    }

    /// A corner piece: the frame fixes its place, so it may start an empty board.
    fn has_corner(&self, g: usize) -> bool {
        let (cols, rows) = (self.cuts.cols, self.cuts.rows);
        self.groups[g].members.iter().any(|&m| {
            let p = &self.pieces[m];
            (p.col == 0 || p.col + 1 == cols) && (p.row == 0 || p.row + 1 == rows)
        })
    }

    /// Closest snap for group `g`: (target offset, group to join, distance).
    /// Only fitting neighbours attract: a placed neighbour stands for the board
    /// (the loop below finds it), so the bare "near its own spot" case is kept
    /// for corners and for the picture-hint mode.
    fn find_snap(&self, g: usize, tol: f32) -> Option<(Vec2, usize, f32)> {
        let og = self.table_offset(g);
        let mut best: Option<(Vec2, usize, f32)> = None;
        let d0 = og.length();
        if d0 < tol && (self.free_snap || self.has_corner(g)) {
            best = Some((Vec2::ZERO, BOARD, d0));
        }
        let (cols, rows) = (self.cuts.cols as i32, self.cuts.rows as i32);
        for &m in &self.groups[g].members {
            let (c, r) = (self.pieces[m].col as i32, self.pieces[m].row as i32);
            for (dc, dr) in [(1, 0), (-1, 0), (0, 1), (0, -1)] {
                let (nc, nr) = (c + dc, r + dr);
                if nc < 0 || nr < 0 || nc >= cols || nr >= rows {
                    continue;
                }
                let h = self.pieces[(nr * cols + nc) as usize].group;
                if h == g {
                    continue;
                }
                let d = (og - self.table_offset(h)).length();
                if d < tol && best.is_none_or(|b| d < b.2) {
                    best = Some((self.groups[h].offset, h, d));
                }
            }
        }
        best
    }

    /// After a lock: loose groups left resting on their own spot click in once
    /// they have a placed neighbour, instead of needing a second pick-up.
    fn settle(&mut self) {
        let held = self.drag.as_ref().map(|d| d.group);
        while !self.complete {
            let next = (1..self.groups.len()).find(|&g| {
                let gr = &self.groups[g];
                gr.alive
                    && !gr.locked
                    && gr.fly_to.is_none()
                    && held != Some(g)
                    && self.find_snap(g, MAGNET).is_some_and(|(_, into, _)| into == BOARD)
            });
            let Some(g) = next else { break };
            self.snap(g, Vec2::ZERO, BOARD);
        }
    }

    /// The pieces along the join between group `g` and group `into`: members of
    /// either that touch the other across a cut. Highlights go here only, so a
    /// big group lights up its seam instead of washing every face.
    fn seam(&self, g: usize, into: usize) -> Vec<usize> {
        let (cols, rows) = (self.cuts.cols as i32, self.cuts.rows as i32);
        let mut out = Vec::new();
        for &m in &self.groups[g].members {
            let (c, r) = (self.pieces[m].col as i32, self.pieces[m].row as i32);
            let mut touches = false;
            for (dc, dr) in [(1, 0), (-1, 0), (0, 1), (0, -1)] {
                let (nc, nr) = (c + dc, r + dr);
                if nc < 0 || nr < 0 || nc >= cols || nr >= rows {
                    continue;
                }
                let n = (nr * cols + nc) as usize;
                if self.pieces[n].group == into {
                    touches = true;
                    out.push(n);
                }
            }
            if touches {
                out.push(m);
            }
        }
        // Nothing to touch (a corner onto an empty board, or the hint mode): a
        // small group glows whole; a big one stays calm.
        if out.is_empty() && self.groups[g].members.len() <= 6 {
            out.extend_from_slice(&self.groups[g].members);
        }
        out.sort_unstable();
        out.dedup();
        out
    }

    fn snap(&mut self, g: usize, target: Vec2, into: usize) {
        let seam = self.seam(g, into);
        let members = std::mem::take(&mut self.groups[g].members);
        let before: Vec<(Vec3, Quat)> = members.iter().map(|&m| self.piece_pose(m)).collect();
        self.groups[g].alive = false;
        self.groups[g].offset = target;
        self.batch_counter += 1;
        let batch = self.batch_counter;
        for &m in &members {
            self.pieces[m].group = into;
            self.groups[into].members.push(m);
        }
        // Keep every piece exactly where it was on screen; per-piece springs then
        // slide it home and drop it, so the snap reads as a physical landing.
        let mut c = Vec3::ZERO;
        for (k, &m) in members.iter().enumerate() {
            self.pieces[m].voff = Vec3::ZERO;
            self.pieces[m].vtilt = Vec2::ZERO;
            let (after, rot_after) = self.piece_pose(m);
            c += after / members.len() as f32;
            let residual = (rot_after.inverse() * before[k].1).to_scaled_axis();
            let p = &mut self.pieces[m];
            p.voff = before[k].0 - after;
            p.vtilt = Vec2::new(residual.x, residual.y);
            p.landing = batch;
        }
        for &m in &seam {
            self.pieces[m].glow = 1.0;
        }
        self.landings.push(Landing { batch, emitted: false, age: 0.0, size: members.len() });

        self.combo = if self.time - self.last_snap < COMBO_WINDOW { self.combo + 1 } else { 1 };
        self.last_snap = self.time;
        self.best_combo = self.best_combo.max(self.combo);

        let size = self.groups[into].members.len() as f32;
        self.emit(ev::SNAP, self.combo as f32, size, if into == BOARD { 1.0 } else { 0.0 }, c);
        let warm = [1.0, 0.82, 0.45];
        self.particles.sparks(c + Vec3::Z * 0.1, 10 + 3 * self.combo.min(6) as usize, warm, 2.2);

        if into == BOARD {
            let placed = self.placed();
            let total = self.total();
            self.emit(ev::PROGRESS, placed as f32, total as f32, 0.0, c);
            if !self.edge_done {
                let border_placed =
                    self.groups[BOARD].members.iter().filter(|&&m| self.pieces[m].border).count();
                if border_placed == self.border_total {
                    self.edge_done = true;
                    self.emit(ev::EDGE_DONE, 0.0, 0.0, 0.0, c);
                }
            }
            if placed == total {
                self.complete = true;
                self.complete_t = 0.0;
                let center = Vec3::new(self.w * 0.5, self.h * 0.5, 0.0);
                self.emit(ev::COMPLETE, self.elapsed, self.best_combo as f32, 0.0, center);
            }
        }
    }

    /// Compact snapshot: [version, pieces, elapsed, best combo, group of each
    /// piece..., then per group: alive, offset x, offset y].
    pub fn save_state(&self) -> Vec<f32> {
        let n = self.pieces.len();
        let mut out = Vec::with_capacity(4 + n + 3 * self.groups.len());
        out.extend_from_slice(&[1.0, n as f32, self.elapsed, self.best_combo as f32]);
        out.extend(self.pieces.iter().map(|p| p.group as f32));
        for g in &self.groups {
            out.extend_from_slice(&[if g.alive { 1.0 } else { 0.0 }, g.offset.x, g.offset.y]);
        }
        out
    }

    /// Restores a `save_state` snapshot taken from a puzzle with the same
    /// size and seed. Returns false (and changes nothing) if it does not fit.
    pub fn restore_state(&mut self, d: &[f32]) -> bool {
        let n = self.pieces.len();
        let ng = self.groups.len();
        if d.len() != 4 + n + 3 * ng || d[0] != 1.0 || d[1] as usize != n {
            return false;
        }
        let owner: Vec<usize> = d[4..4 + n].iter().map(|&g| g as usize).collect();
        if owner.iter().any(|&g| g >= ng) {
            return false;
        }
        for (gi, g) in self.groups.iter_mut().enumerate() {
            let k = 4 + n + 3 * gi;
            g.alive = d[k] != 0.0 || gi == BOARD;
            g.offset = if gi == BOARD { Vec2::ZERO } else { Vec2::new(d[k + 1], d[k + 2]) };
            g.members.clear();
            g.vel = Vec2::ZERO;
            g.fly_to = None;
            g.z = if gi == BOARD { 0.0 } else { FLOAT_Z };
        }
        for (i, &g) in owner.iter().enumerate() {
            self.pieces[i].group = g;
            self.pieces[i].gloss = if g == BOARD { 0.0 } else { 1.0 };
            self.groups[g].alive = true;
            self.groups[g].members.push(i);
        }
        for g in self.groups.iter_mut().skip(1) {
            if g.members.is_empty() {
                g.alive = false;
            }
        }
        // The snapshot may come from the other orientation's layout: make sure
        // the framed area (camera fit, pan clamp) covers every loose piece.
        for g in self.groups.iter().skip(1).filter(|g| g.alive) {
            for &m in &g.members {
                let c = self.pieces[m].center + g.offset;
                let r = Vec2::new(self.cuts.cw, self.cuts.ch) * 0.7;
                self.bmin = self.bmin.min(c - r);
                self.bmax = self.bmax.max(c + r);
            }
        }
        self.elapsed = d[2];
        self.best_combo = d[3] as u32;
        self.started = self.elapsed > 0.0 || self.placed() > 0;
        let border_placed = self.groups[BOARD].members.iter().filter(|&&m| self.pieces[m].border).count();
        self.edge_done = border_placed == self.border_total;
        self.complete = self.placed() == n;
        true
    }

    /// Menu preview: every piece but `keep` starts placed on the board.
    pub fn preplace_all_but(&mut self, keep: usize) {
        for i in 0..self.pieces.len() {
            if i == keep {
                continue;
            }
            let g = self.pieces[i].group;
            if g == BOARD {
                continue;
            }
            self.groups[g].alive = false;
            self.groups[g].members.clear();
            self.pieces[i].group = BOARD;
            self.pieces[i].gloss = 0.0;
            self.groups[BOARD].members.push(i);
        }
    }

    /// Start with the picture assembled, then let the pieces fly out to their
    /// scatter spots in a ripple from the centre.
    pub fn burst(&mut self) {
        let c = Vec2::new(self.w * 0.5, self.h * 0.5);
        let reach = c.length().max(1.0);
        for g in self.groups.iter_mut().skip(1) {
            if !g.alive || g.locked {
                continue;
            }
            g.fly_to = Some(g.offset);
            g.fly_delay = 0.06 + 0.22 * ((g.anchor - c).length() / reach);
            g.offset = Vec2::ZERO;
            g.vel = Vec2::ZERO;
            g.z = 0.0;
            g.zv = 0.0;
        }
    }

    /// Sends one loose piece home by itself (tap-to-start, accessibility).
    pub fn solve_one(&mut self) -> bool {
        let Some(g) = (1..self.groups.len()).find(|&g| self.groups[g].alive && !self.groups[g].locked) else {
            return false;
        };
        if self.drag.as_ref().is_some_and(|d| d.group == g) {
            self.drag = None;
        }
        self.started = true;
        self.snap(g, Vec2::ZERO, BOARD);
        self.settle();
        true
    }

    /// Advances by `dt` seconds in fixed substeps of at most 1/120 s, so the
    /// stiff springs stay stable even when a slow device drops frames.
    pub fn update(&mut self, dt: f32) {
        let dt = dt.clamp(0.0, 0.05);
        let n = (dt * 120.0).ceil().max(1.0) as usize;
        for _ in 0..n {
            self.step(dt / n as f32);
        }
    }

    fn step(&mut self, dt: f32) {
        self.time += dt;
        if self.paused {
            self.last_snap += dt;
        } else if self.started && !self.complete {
            self.elapsed += dt;
        }
        if self.complete && self.celebrate {
            self.complete_t += dt;
            if self.complete_t > 0.35 && !self.confetti_done {
                self.confetti_done = true;
                let c = Vec3::new(self.w * 0.5, self.h * 0.5, 0.2);
                let spread = self.w.max(self.h) * 0.35;
                self.particles.confetti(c, spread, 140);
            }
            let t = (self.complete_t - 0.6) / 1.4;
            self.sheen = if (0.0..1.2).contains(&t) { -0.3 + t * 1.6 } else { -10.0 };
        }

        // Draw order among loose groups -> tiny height bias, so overlaps never z-fight.
        let mut loose: Vec<usize> =
            (1..self.groups.len()).filter(|&g| self.groups[g].alive && !self.groups[g].locked).collect();
        loose.sort_by_key(|&g| self.groups[g].rank);
        for (k, &g) in loose.iter().enumerate() {
            self.groups[g].zbias = 0.004 * (k as f32).min(150.0);
        }

        for p in self.pieces.iter_mut() {
            p.glow *= (-dt * 5.0).exp();
            if self.groups[p.group].locked {
                p.gloss *= (-dt * 3.0).exp();
            } else {
                p.gloss = 1.0;
            }
        }

        // Dragged group: follow the finger, magnet toward a nearby fit, tilt into the motion.
        let mut drag_tilt = Vec2::ZERO;
        let dragged = self.drag.as_ref().map(|d| d.group);
        if let Some(g) = dragged {
            // A little hysteresis: once the magnet holds, it lets go a bit further
            // out than where it caught, so it does not flicker at the edge.
            let held = self.drag.as_ref().and_then(|d| d.magnet);
            let snap = self
                .find_snap(g, MAGNET * 1.3)
                .filter(|&(_, into, dist)| dist < MAGNET || held == Some(into));
            let pull_to = snap.map(|(_, into, dist)| {
                let eff = if into == BOARD { Vec2::ZERO } else { self.table_offset(into) };
                (self.lifted_offset(g, eff), into, dist)
            });
            let d = self.drag.as_mut().unwrap();
            let mut target = d.target;
            let mut magnet_now = None;
            if let Some((t, into, dist)) = pull_to {
                let pull = (1.0 - dist / MAGNET).max(0.0);
                target += (t - target) * 0.5 * pull;
                magnet_now = Some(into);
            }
            let entered = magnet_now.is_some() && d.magnet != magnet_now;
            d.magnet = magnet_now;
            let gr = &mut self.groups[g];
            let prev = gr.offset;
            gr.offset += (target - gr.offset) * (1.0 - (-dt * 38.0).exp());
            let v = if dt > 0.0 { (gr.offset - prev) / dt } else { Vec2::ZERO };
            d.vel = d.vel.lerp(v, 1.0 - (-dt * 18.0).exp());
            drag_tilt = Vec2::new(-d.vel.y, d.vel.x) * 0.055;
            drag_tilt = drag_tilt.clamp_length_max(0.5);
            if let Some(into) = magnet_now {
                for m in self.seam(g, into) {
                    self.pieces[m].glow = self.pieces[m].glow.max(0.6);
                }
            }
            if entered {
                let c = self.group_center(g);
                self.emit(ev::MAGNET, 0.0, 0.0, 0.0, c);
            }
        }

        // Group springs: float and bob when loose, lift when dragged, rest when placed.
        let time = self.time;
        let complete_t = if self.complete && self.celebrate { self.complete_t } else { -1.0 };
        // Presentation lift: high enough that the tilted board never dips into the table.
        let present_z = 0.1 + 0.12 * self.h * 0.5 + 0.035 * self.w * 0.5;
        for (gi, g) in self.groups.iter_mut().enumerate() {
            if !g.alive {
                continue;
            }
            let (z_t, tilt_t, zo, zz) = if g.locked {
                if complete_t > 0.4 {
                    let s = (complete_t - 0.4).min(1.0);
                    (present_z * s, Vec2::new(0.09 * s + 0.02 * (time * 0.8).sin() * s, 0.03 * (time * 0.6).sin() * s), 6.0, 0.6)
                } else {
                    (0.0, Vec2::ZERO, 20.0, 1.0)
                }
            } else if Some(gi) == dragged {
                (LIFT_Z, drag_tilt, 18.0, 0.6)
            } else {
                let bob = 0.025 * (time * 1.7 + g.phase).sin();
                let idle = Vec2::new(0.04 * (time * 0.9 + g.phase).sin(), 0.04 * (time * 0.75 + g.phase * 1.3).cos());
                (FLOAT_Z + bob, idle, 11.0, 0.5)
            };
            spring(&mut g.z, &mut g.zv, z_t, zo, zz, dt);
            spring2(&mut g.tilt, &mut g.tilt_v, tilt_t, 15.0, 0.28, dt);
            if !g.locked {
                // A loose group tilts around its pivot, so its far edge drops by
                // reach * sin(tilt). A big group would cut through the board and the
                // placed pieces: cap the tilt so every edge stays above the table.
                let reach = g
                    .members
                    .iter()
                    .map(|&m| {
                        let p = &self.pieces[m];
                        (p.center - g.anchor).length() + p.half.length()
                    })
                    .fold(0.0_f32, f32::max);
                if reach > 1e-3 {
                    let room = (g.z + g.zbias - 0.03).max(0.0);
                    let max_tilt = (room / reach).min(1.0).asin();
                    let t = g.tilt.length();
                    if t > max_tilt {
                        g.tilt *= max_tilt / t;
                        g.tilt_v *= 0.5;
                    }
                }
            }
            if let Some(to) = g.fly_to {
                if g.fly_delay > 0.0 {
                    g.fly_delay -= dt;
                    g.z = 0.0;
                    g.zv = 0.0;
                } else {
                    spring2(&mut g.offset, &mut g.vel, to, 7.5, 0.78, dt);
                    if (g.offset - to).length() < 0.01 && g.vel.length() < 0.05 {
                        g.fly_to = None;
                        g.vel = Vec2::ZERO;
                    }
                }
            } else if !g.locked && Some(gi) != dragged {
                g.offset += g.vel * dt;
                g.vel *= (-dt * 2.4).exp();
            }
        }

        self.separate(dt, dragged);

        // Per-piece springs: slide home, drop, bounce, wobble.
        let mut impacts: Vec<(u32, f32, Vec3)> = Vec::new();
        for i in 0..self.pieces.len() {
            let p = &mut self.pieces[i];
            if p.voff == Vec3::ZERO && p.vvel == Vec3::ZERO && p.vtilt == Vec2::ZERO && p.vtilt_v == Vec2::ZERO {
                continue;
            }
            spring(&mut p.voff.x, &mut p.vvel.x, 0.0, 24.0, 0.8, dt);
            spring(&mut p.voff.y, &mut p.vvel.y, 0.0, 24.0, 0.8, dt);
            spring(&mut p.voff.z, &mut p.vvel.z, 0.0, 30.0, 0.55, dt);
            spring2(&mut p.vtilt, &mut p.vtilt_v, Vec2::ZERO, 22.0, 0.3, dt);
            if p.landing != 0 && p.voff.z < 0.0 && p.vvel.z < 0.0 {
                let speed = -p.vvel.z;
                p.voff.z = 0.0;
                p.vvel.z = speed * 0.3;
                impacts.push((p.landing, (speed / 12.0).min(1.0), Vec3::ZERO));
                if speed < 1.5 {
                    p.landing = 0;
                }
            }
            if p.voff.length_squared() < 1e-8 && p.vvel.length_squared() < 1e-6 && p.vtilt.length_squared() < 1e-8 && p.vtilt_v.length_squared() < 1e-6 {
                p.voff = Vec3::ZERO;
                p.vvel = Vec3::ZERO;
                p.vtilt = Vec2::ZERO;
                p.vtilt_v = Vec2::ZERO;
                p.landing = 0;
            }
        }
        for (batch, intensity, _) in impacts {
            if let Some(l) = self.landings.iter_mut().find(|l| l.batch == batch && !l.emitted) {
                l.emitted = true;
                let size = l.size;
                let members: Vec<usize> =
                    self.pieces.iter().enumerate().filter(|(_, p)| p.landing == batch).map(|(i, _)| i).collect();
                let c = if members.is_empty() {
                    Vec3::new(self.w * 0.5, self.h * 0.5, 0.0)
                } else {
                    members.iter().map(|&m| self.piece_pose(m).0).sum::<Vec3>() / members.len() as f32
                };
                self.emit(ev::IMPACT, intensity, size as f32, 0.0, c);
                self.particles.dust(c.truncate().extend(0.0), 9, 0.45);
            }
        }
        for l in self.landings.iter_mut() {
            l.age += dt;
        }
        self.landings.retain(|l| l.age < 1.0);

        self.particles.update(dt);
    }

    /// Loose pieces push each other apart so the scatter stays readable, and
    /// soft walls keep them inside the play area.
    fn separate(&mut self, dt: f32, dragged: Option<usize>) {
        let r = 1.02 * self.cuts.ch.max(1.0);
        let pos: Vec<(usize, Vec2)> = self
            .pieces
            .iter()
            .filter(|p| !self.groups[p.group].locked)
            .map(|p| (p.group, p.center + self.groups[p.group].offset))
            .collect();
        let mut acc = vec![Vec2::ZERO; self.groups.len()];
        for i in 0..pos.len() {
            for j in (i + 1)..pos.len() {
                let (gi, pi) = pos[i];
                let (gj, pj) = pos[j];
                if gi == gj {
                    continue;
                }
                let d = pi - pj;
                let l2 = d.length_squared();
                if l2 >= r * r {
                    continue;
                }
                let l = l2.sqrt();
                let dir = if l > 1e-4 { d / l } else { Vec2::new(((i * 7 + j) % 3) as f32 - 1.0, 1.0).normalize() };
                let f = dir * (r - l) * 16.0;
                acc[gi] += f;
                acc[gj] -= f;
            }
        }
        let (bmin, bmax) = (self.bmin + Vec2::splat(0.45), self.bmax - Vec2::splat(0.45));
        for (gi, g) in self.groups.iter_mut().enumerate() {
            if !g.alive || g.locked || Some(gi) == dragged || g.fly_to.is_some() {
                continue;
            }
            let mass = (g.members.len() as f32).sqrt();
            let mut a = acc[gi] / mass;
            for &m in &g.members {
                let p = self.pieces[m].center + g.offset;
                a += (bmin - p).max(Vec2::ZERO) * 30.0 - (p - bmax).max(Vec2::ZERO) * 30.0;
            }
            g.vel += a * dt;
        }
    }

    pub fn write_poses(&self, out: &mut Vec<f32>) {
        out.clear();
        for i in 0..self.pieces.len() {
            let (pos, q) = self.piece_pose(i);
            let p = &self.pieces[i];
            out.extend_from_slice(&[pos.x, pos.y, pos.z, 1.0, q.x, q.y, q.z, q.w, p.glow, p.gloss, 0.0, 0.0]);
        }
    }

    /// Moves a group to an exact offset (tests and debugging).
    pub fn place_group(&mut self, g: usize, offset: Vec2) {
        self.groups[g].offset = offset;
    }
}

impl Group {
    fn new(members: Vec<usize>, anchor: Vec2, phase: f32) -> Group {
        Group {
            members,
            alive: true,
            locked: false,
            anchor,
            offset: Vec2::ZERO,
            vel: Vec2::ZERO,
            z: 0.0,
            zv: 0.0,
            zbias: 0.0,
            tilt: Vec2::ZERO,
            tilt_v: Vec2::ZERO,
            rank: 0,
            phase,
            fly_to: None,
            fly_delay: 0.0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn drop_at(sim: &mut Sim, g: usize, offset: Vec2) {
        sim.begin_drag(g, sim.groups[g].offset);
        sim.place_group(g, offset);
        sim.end_drag();
    }

    #[test]
    fn piece_near_home_locks_to_board() {
        let mut sim = Sim::new(3, 2, 1.0, 1, 0.5);
        let g = sim.pieces[0].group;
        drop_at(&mut sim, g, Vec2::new(0.1, -0.12));
        assert_eq!(sim.pieces[0].group, BOARD);
        assert_eq!(sim.placed(), 1);
        assert!(sim.events.chunks(EV_FLOATS).any(|e| e[0] == ev::SNAP));
    }

    /// Piece index at (col, row).
    fn at(sim: &Sim, col: usize, row: usize) -> usize {
        sim.pieces.iter().position(|p| p.col == col && p.row == row).unwrap()
    }

    fn hover_events(sim: &mut Sim, g: usize, offset: Vec2) -> Vec<f32> {
        sim.begin_drag(g, sim.groups[g].offset);
        sim.events.clear();
        for _ in 0..30 {
            sim.place_group(g, offset);
            if let Some(d) = &mut sim.drag {
                d.target = offset;
            }
            sim.update(1.0 / 60.0);
        }
        let kinds = sim.events.chunks(EV_FLOATS).map(|e| e[0]).collect();
        sim.end_drag();
        kinds
    }

    #[test]
    fn lone_piece_gets_no_pull_and_no_lock_on_an_empty_board() {
        let mut sim = Sim::new(4, 3, 1.0, 1, 0.5);
        let i = at(&sim, 1, 1);
        let g = sim.pieces[i].group;
        let kinds = hover_events(&mut sim, g, Vec2::new(0.05, 0.02));
        assert!(!kinds.contains(&ev::MAGNET), "no buzz over an empty spot");
        assert_ne!(sim.pieces[i].group, BOARD, "no lock without a fitting neighbour");
        assert_eq!(sim.placed(), 0);
    }

    #[test]
    fn piece_locks_next_to_a_placed_neighbour() {
        let mut sim = Sim::new(4, 3, 1.0, 1, 0.5);
        let (corner, edge) = (at(&sim, 0, 0), at(&sim, 1, 0));
        let g = sim.pieces[corner].group;
        drop_at(&mut sim, g, Vec2::new(0.05, 0.0));
        assert_eq!(sim.pieces[corner].group, BOARD, "a corner starts the board");
        let g = sim.pieces[edge].group;
        let kinds = hover_events(&mut sim, g, Vec2::new(0.1, -0.05));
        assert!(kinds.contains(&ev::MAGNET), "a fitting neighbour pulls");
        assert_eq!(sim.pieces[edge].group, BOARD);
    }

    #[test]
    fn edge_piece_alone_does_not_lock() {
        let mut sim = Sim::new(4, 3, 1.0, 1, 0.5);
        let i = at(&sim, 2, 0);
        let g = sim.pieces[i].group;
        drop_at(&mut sim, g, Vec2::new(0.05, 0.0));
        assert_ne!(sim.pieces[i].group, BOARD);
    }

    #[test]
    fn picture_hint_mode_locks_anywhere() {
        let mut sim = Sim::new(4, 3, 1.0, 1, 0.5);
        sim.free_snap = true;
        let i = at(&sim, 1, 1);
        let g = sim.pieces[i].group;
        drop_at(&mut sim, g, Vec2::new(0.05, 0.02));
        assert_eq!(sim.pieces[i].group, BOARD);
    }

    #[test]
    fn piece_left_on_its_spot_clicks_in_when_a_neighbour_arrives() {
        let mut sim = Sim::new(3, 1, 1.0, 1, 0.5);
        let (a, b, c) = (at(&sim, 0, 0), at(&sim, 1, 0), at(&sim, 2, 0));
        // The middle piece rests on its spot, loose: nothing next to it yet.
        let g = sim.pieces[b].group;
        drop_at(&mut sim, g, Vec2::new(0.04, 0.03));
        assert_ne!(sim.pieces[b].group, BOARD);
        // A corner lands beside it: both lock, and the combo counts both.
        let g = sim.pieces[a].group;
        drop_at(&mut sim, g, Vec2::new(0.02, 0.0));
        assert_eq!(sim.pieces[a].group, BOARD);
        assert_eq!(sim.pieces[b].group, BOARD);
        assert_eq!(sim.combo, 2);
        assert!(!sim.complete);
        let g = sim.pieces[c].group;
        drop_at(&mut sim, g, Vec2::new(0.02, 0.0));
        assert!(sim.complete);
        let completes = sim.events.chunks(EV_FLOATS).filter(|e| e[0] == ev::COMPLETE).count();
        assert_eq!(completes, 1);
    }

    #[test]
    fn chain_lock_that_finishes_the_puzzle_completes_once() {
        let mut strip = Sim::new(3, 1, 1.0, 4, 0.5);
        let (a, b, c) = (at(&strip, 0, 0), at(&strip, 1, 0), at(&strip, 2, 0));
        let g = strip.pieces[b].group;
        drop_at(&mut strip, g, Vec2::new(0.03, 0.0));
        let g = strip.pieces[c].group;
        drop_at(&mut strip, g, Vec2::new(0.0, 0.02));
        // c is a corner and b sat beside it: both are in. The last piece ends it.
        assert_eq!(strip.placed(), 2);
        let g = strip.pieces[a].group;
        drop_at(&mut strip, g, Vec2::new(0.0, 0.0));
        assert!(strip.complete);
        assert_eq!(strip.events.chunks(EV_FLOATS).filter(|e| e[0] == ev::COMPLETE).count(), 1);
        // And every piece of a 2x2 is a corner, so it still solves in any order.
        let mut sim = Sim::new(2, 2, 1.0, 9, 0.5);
        for i in [3, 1, 2, 0] {
            let g = sim.pieces[i].group;
            drop_at(&mut sim, g, Vec2::new(0.05, 0.05));
        }
        assert!(sim.complete);
    }

    #[test]
    fn big_group_glows_only_along_its_seam() {
        let mut sim = Sim::new(6, 6, 1.0, 2, 0.5);
        sim.free_snap = true;
        // Left column on the board, the other 30 pieces merged into one group.
        for r in 0..6 {
            let i = at(&sim, 0, r);
            let g = sim.pieces[i].group;
            drop_at(&mut sim, g, Vec2::ZERO);
        }
        let big = sim.pieces[at(&sim, 1, 0)].group;
        for c in 1..6 {
            for r in 0..6 {
                let i = at(&sim, c, r);
                let g = sim.pieces[i].group;
                if g == big {
                    continue;
                }
                let members = std::mem::take(&mut sim.groups[g].members);
                sim.groups[g].alive = false;
                for &m in &members {
                    sim.pieces[m].group = big;
                }
                sim.groups[big].members.extend(members);
            }
        }
        for p in sim.pieces.iter_mut() {
            p.glow = 0.0;
        }
        drop_at(&mut sim, big, Vec2::new(0.05, 0.0));
        assert_eq!(sim.placed(), 36);
        let lit: Vec<(usize, usize)> = sim.pieces.iter().filter(|p| p.glow > 0.5).map(|p| (p.col, p.row)).collect();
        assert!(!lit.is_empty());
        assert!(lit.iter().all(|&(c, _)| c <= 1), "only the seam columns light up: {lit:?}");
    }

    #[test]
    fn big_dragged_group_never_dips_below_the_table() {
        let mut sim = Sim::new(12, 9, 1.0, 3, 0.5);
        // Merge everything but the first column into one loose group.
        let big = sim.pieces[at(&sim, 1, 0)].group;
        for c in 1..12 {
            for r in 0..9 {
                let g = sim.pieces[at(&sim, c, r)].group;
                if g == big {
                    continue;
                }
                let members = std::mem::take(&mut sim.groups[g].members);
                sim.groups[g].alive = false;
                for &m in &members {
                    sim.pieces[m].group = big;
                }
                sim.groups[big].members.extend(members);
            }
        }
        sim.begin_drag(big, sim.groups[big].offset);
        let mut lowest = f32::MAX;
        for k in 0..240 {
            // Fast zig-zag drags: the most tilt the finger can ask for.
            let x = if (k / 10) % 2 == 0 { 6.0 } else { -6.0 };
            if let Some(d) = &mut sim.drag {
                d.target = Vec2::new(x, (k as f32 * 0.37).sin() * 4.0);
            }
            sim.update(1.0 / 60.0);
            for &m in &sim.groups[big].members {
                lowest = lowest.min(sim.piece_pose(m).0.z);
            }
        }
        assert!(lowest > 0.0, "a dragged piece went below the table: z = {lowest}");
        // Loose and resting, it stays above the table too.
        sim.end_drag();
        for _ in 0..240 {
            sim.update(1.0 / 60.0);
            for &m in &sim.groups[big].members {
                lowest = lowest.min(sim.piece_pose(m).0.z);
            }
        }
        assert!(lowest > -0.01, "a loose piece went below the table: z = {lowest}");
    }

    #[test]
    fn magnet_does_not_flicker_at_the_edge() {
        let mut sim = Sim::new(4, 3, 1.0, 1, 0.5);
        sim.free_snap = true;
        let i = at(&sim, 1, 1);
        let g = sim.pieces[i].group;
        // Start at the edge of the catch, away from the tray (its neighbours may sit close enough to pull).
        sim.groups[g].offset = Vec2::new(MAGNET * 1.05, 0.0);
        sim.begin_drag(g, sim.groups[g].offset);
        let mut entered = 0;
        for k in 0..120 {
            // Wobble the finger back and forth across the catch radius.
            let r = MAGNET * if k % 2 == 0 { 0.97 } else { 1.05 };
            if let Some(d) = &mut sim.drag {
                d.target = Vec2::new(r, 0.0);
            }
            sim.events.clear();
            sim.update(1.0 / 60.0);
            entered += sim.events.chunks(EV_FLOATS).filter(|e| e[0] == ev::MAGNET).count();
        }
        assert!(entered <= 1, "magnet re-entered {entered} times");
    }

    #[test]
    fn far_piece_does_not_snap() {
        let mut sim = Sim::new(3, 2, 1.0, 1, 0.5);
        let g = sim.pieces[0].group;
        drop_at(&mut sim, g, Vec2::new(2.0, -3.0));
        assert_ne!(sim.pieces[0].group, BOARD);
    }

    #[test]
    fn neighbours_merge_off_board() {
        let mut sim = Sim::new(3, 2, 1.0, 1, 0.5);
        let (ga, gb) = (sim.pieces[0].group, sim.pieces[1].group);
        sim.place_group(ga, Vec2::new(5.0, 5.0));
        drop_at(&mut sim, gb, Vec2::new(5.1, 4.9));
        assert_eq!(sim.pieces[0].group, sim.pieces[1].group);
        assert_eq!(sim.groups[ga].members.len(), 2);
        assert_eq!(sim.groups[ga].offset, Vec2::new(5.0, 5.0));
    }

    #[test]
    fn completing_emits_complete_and_combo() {
        let mut sim = Sim::new(2, 2, 1.0, 9, 0.5);
        for i in 0..4 {
            let g = sim.pieces[i].group;
            drop_at(&mut sim, g, Vec2::new(0.05, 0.05));
            sim.update(0.1);
        }
        assert!(sim.complete);
        assert_eq!(sim.best_combo, 4);
        let kinds: Vec<f32> = sim.events.chunks(EV_FLOATS).map(|e| e[0]).collect();
        assert!(kinds.contains(&ev::EDGE_DONE));
        assert!(kinds.contains(&ev::COMPLETE));
    }

    #[test]
    fn snapped_piece_lands_with_one_impact() {
        let mut sim = Sim::new(3, 2, 1.0, 1, 0.5);
        let g = sim.pieces[2].group;
        sim.begin_drag(g, Vec2::ZERO);
        for _ in 0..30 {
            sim.update(1.0 / 60.0); // let it lift
        }
        sim.place_group(g, Vec2::new(0.05, 0.0));
        sim.end_drag();
        sim.events.clear();
        for _ in 0..60 {
            sim.update(1.0 / 60.0);
        }
        let impacts = sim.events.chunks(EV_FLOATS).filter(|e| e[0] == ev::IMPACT).count();
        assert_eq!(impacts, 1);
        let (pos, _) = sim.piece_pose(2);
        assert!(pos.z.abs() < 0.01, "piece should rest on the board, z = {}", pos.z);
    }

    #[test]
    fn lifted_piece_snaps_where_it_appears() {
        let mut sim = Sim::new(3, 2, 1.0, 1, 0.5);
        sim.eye = Vec3::new(1.5, -7.0, 8.0);
        let g = sim.pieces[0].group;
        let at = sim.pieces[0].center + sim.groups[g].offset;
        sim.begin_drag(g, at);
        for _ in 0..60 {
            sim.update(1.0 / 60.0);
        }
        assert!(sim.groups[g].z > LIFT_Z * 0.9);
        let looks_home = sim.lifted_offset(g, Vec2::ZERO);
        assert!(looks_home.length() > SNAP_TOL, "parallax should matter at this angle");
        sim.place_group(g, looks_home);
        sim.end_drag();
        assert_eq!(sim.pieces[0].group, BOARD);
    }

    #[test]
    fn springs_stay_finite_at_low_frame_rates() {
        let mut sim = Sim::new(3, 3, 1.0, 5, 0.5);
        for i in 0..9 {
            let g = sim.pieces[i].group;
            drop_at(&mut sim, g, Vec2::new(0.02, -0.03));
            for _ in 0..5 {
                sim.update(0.05); // 20 fps with clamped frames
            }
        }
        assert!(sim.complete);
        for _ in 0..200 {
            sim.update(0.05);
        }
        for i in 0..9 {
            let (p, q) = sim.piece_pose(i);
            assert!(p.is_finite() && q.is_finite(), "piece {i} went non-finite: {p:?}");
            assert!(p.z.abs() < 1.0, "piece {i} flew off: {p:?}");
        }
    }

    #[test]
    fn menu_preview_completes_with_one_piece() {
        let mut sim = Sim::new(2, 2, 1.0, 3, 0.5);
        sim.preplace_all_but(2);
        assert_eq!(sim.placed(), 3);
        assert!(sim.solve_one());
        assert!(sim.complete);
    }

    #[test]
    fn burst_flies_pieces_out_to_their_spots() {
        let mut sim = Sim::new(4, 3, 1.0, 8, 0.5);
        let spots: Vec<Vec2> = (0..12).map(|i| sim.groups[sim.pieces[i].group].offset).collect();
        sim.burst();
        assert!(sim.groups[sim.pieces[5].group].offset.length() < 1e-6);
        for _ in 0..240 {
            sim.update(1.0 / 60.0);
        }
        for i in 0..12 {
            let o = sim.groups[sim.pieces[i].group].offset;
            assert!((o - spots[i]).length() < 0.35, "piece {i} at {o:?}, spot {:?}", spots[i]);
        }
    }

    #[test]
    fn tray_starts_settled() {
        // Every loose piece starts inside the soft walls and clear of the push-apart radius,
        // so nothing drifts once play begins.
        for &(cols, rows) in &[(6, 4), (12, 8), (5, 5), (8, 12), (26, 19)] {
            for &aspect in &[0.46, 0.75, 1.0, 1.33, 1.6, 2.2] {
                let sim = Sim::new(cols, rows, 1.0, 5, aspect);
                let (lo, hi) = (sim.bmin + Vec2::splat(0.45), sim.bmax - Vec2::splat(0.45));
                let pos: Vec<Vec2> = (0..sim.total()).map(|i| sim.piece_pose(i).0.truncate()).collect();
                for (i, c) in pos.iter().enumerate() {
                    assert!(c.cmpge(lo).all() && c.cmple(hi).all(), "{cols}x{rows} @{aspect}: piece {i} at {c:?} outside {lo:?}..{hi:?}");
                    for d in &pos[i + 1..] {
                        assert!((*c - *d).length() >= 1.02, "{cols}x{rows} @{aspect}: pieces {:.3} apart", (*c - *d).length());
                    }
                }
            }
        }
    }

    #[test]
    fn restore_in_other_orientation_frames_every_piece() {
        // Saved in landscape (pieces at the sides), resumed in portrait (layout below).
        let a = Sim::new(6, 4, 1.0, 9, 1.8);
        let snap = a.save_state();
        let mut b = Sim::new(6, 4, 1.0, 9, 0.5);
        assert!(b.restore_state(&snap));
        for i in 0..b.total() {
            let c = b.piece_pose(i).0.truncate();
            assert!(c.cmpge(b.bmin).all() && c.cmple(b.bmax).all(), "piece {i} at {c:?} outside {:?}..{:?}", b.bmin, b.bmax);
        }
    }

    #[test]
    fn save_and_restore_round_trip() {
        let mut a = Sim::new(4, 3, 1.0, 21, 0.5);
        let (g0, g1) = (a.pieces[0].group, a.pieces[1].group);
        drop_at(&mut a, g0, Vec2::new(0.05, 0.0)); // onto the board
        a.place_group(g1, Vec2::new(4.0, -2.0));
        let g5 = a.pieces[5].group;
        let g6 = a.pieces[6].group;
        a.place_group(g5, Vec2::new(-3.0, -3.0));
        drop_at(&mut a, g6, Vec2::new(-3.0, -3.02)); // merges with piece 5 off-board
        a.elapsed = 42.5;
        let snap = a.save_state();

        let mut b = Sim::new(4, 3, 1.0, 21, 1.6); // different screen shape, same puzzle
        assert!(b.restore_state(&snap));
        assert_eq!(b.placed(), 1);
        assert_eq!(b.pieces[5].group, b.pieces[6].group);
        assert_eq!(b.groups[b.pieces[1].group].offset, Vec2::new(4.0, -2.0));
        assert_eq!(b.elapsed, 42.5);
        assert!(!Sim::new(3, 3, 1.0, 21, 0.5).restore_state(&snap), "size mismatch must be rejected");
    }

    #[test]
    fn pause_freezes_the_timer_and_combo() {
        let mut sim = Sim::new(3, 2, 1.0, 1, 0.5);
        for i in 0..2 {
            let g = sim.pieces[i].group;
            drop_at(&mut sim, g, Vec2::new(0.02, 0.0));
        }
        sim.update(0.5);
        let (t, meter) = (sim.elapsed, sim.combo_meter());
        assert!(meter > 0.0);
        sim.paused = true;
        for _ in 0..200 {
            sim.update(0.05); // 10 s behind the pause sheet
        }
        assert_eq!(sim.elapsed, t);
        assert!((sim.combo_meter() - meter).abs() < 1e-4);
        sim.paused = false;
        sim.update(0.05);
        assert!((sim.elapsed - t - 0.05).abs() < 1e-4, "no jump on resume");
    }

    #[test]
    fn gloss_eases_off_after_landing() {
        let mut sim = Sim::new(3, 2, 1.0, 1, 0.5);
        let g = sim.pieces[0].group;
        drop_at(&mut sim, g, Vec2::new(0.02, 0.0));
        sim.update(0.1);
        let early = sim.pieces[0].gloss;
        assert!(early > 0.5 && early < 1.0, "fades, does not pop: {early}");
        for _ in 0..40 {
            sim.update(0.05);
        }
        assert!(sim.pieces[0].gloss < 0.01);
        assert_eq!(sim.pieces[1].gloss, 1.0, "loose pieces stay glossy");
        let mut preview = Sim::new(2, 2, 1.0, 3, 0.5);
        preview.preplace_all_but(2);
        assert_eq!(preview.pieces[0].gloss, 0.0, "pre-placed pieces start matte");
    }

    #[test]
    fn drag_reach_below_measures_from_the_grab_point() {
        let mut sim = Sim::new(3, 2, 1.0, 1, 0.5);
        let g = sim.pieces[0].group;
        let c = sim.pieces[0].center;
        let half = sim.pieces[0].half.y;
        sim.begin_drag(g, c + sim.groups[g].offset);
        let r = sim.drag_reach_below().unwrap();
        assert!((r - half).abs() < 1e-4, "{r} vs {half}");
        sim.end_drag();
        assert!(sim.drag_reach_below().is_none());
    }

    #[test]
    fn same_seed_same_layout() {
        let a = Sim::new(4, 3, 0.9, 77, 0.5);
        let b = Sim::new(4, 3, 0.9, 77, 0.5);
        for i in 0..12 {
            assert_eq!(a.groups[a.pieces[i].group].offset, b.groups[b.pieces[i].group].offset);
        }
    }
}
