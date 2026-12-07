pub mod camera;
pub mod geom;
pub mod input;
pub mod particles;
pub mod render;
pub mod rng;
pub mod sim;

use camera::Camera;
use glam::{Vec2, Vec3};
use input::{Gestures, Move};
use render::Renderer;
use sim::{EV_FLOATS, Sim, ev};
use wasm_bindgen::prelude::*;
use web_sys::{HtmlCanvasElement, ImageBitmap, WebGl2RenderingContext};

/// The whole game, driven from JS: pointer events in, one `frame()` per
/// animation frame, and a flat event list out for sound, haptics and UI.
#[wasm_bindgen]
pub struct Game {
    r: Renderer,
    cam: Camera,
    sim: Option<Sim>,
    touch: Gestures,
    /// Touch drags carry the piece this far (CSS px) above the fingertip,
    /// plus the piece's own reach below the grab point, so it stays visible.
    drag_offset_css: f32,
    /// Where the held pointer went down (device px), whether it has moved
    /// far enough to count as a drag, and the 0..1 ease of the lift.
    held_from: Vec2,
    held_moved: bool,
    held_lift: f32,
    dpr: f32,
    poses: Vec<f32>,
    parts: Vec<f32>,
    insets_css: (f32, f32),
    paused: bool,
    /// Background clock; stands still at a fixed phase when motion is off.
    bg_time: f32,
    bg_motion: bool,
    motes: particles::Motes,
}

/// Background phase used while motion is off: the blobs sit well spread.
const STILL_TIME: f32 = 40.0;

#[wasm_bindgen]
impl Game {
    /// `safe` asks for the plainest context (no MSAA, browser-default GPU),
    /// a diagnostic for devices whose compositor misbehaves. `quality` is
    /// 0 (weak or software GPU: no MSAA, cheap shadows), 1 or 2 (full).
    #[wasm_bindgen(constructor)]
    pub fn new(canvas: HtmlCanvasElement, safe: bool, quality: u8) -> Result<Game, JsValue> {
        let opts = js_sys::Object::new();
        for (k, v) in [
            ("antialias", JsValue::from_bool(!safe && quality > 0)),
            ("alpha", JsValue::FALSE),
            ("depth", JsValue::TRUE),
            ("premultipliedAlpha", JsValue::TRUE),
        ] {
            js_sys::Reflect::set(&opts, &JsValue::from_str(k), &v)?;
        }
        if !safe {
            js_sys::Reflect::set(&opts, &JsValue::from_str("powerPreference"), &JsValue::from_str("high-performance"))?;
        }
        let gl: WebGl2RenderingContext = canvas
            .get_context_with_context_options("webgl2", &opts)?
            .ok_or("WebGL2 is not available")?
            .dyn_into()?;
        Ok(Game {
            r: Renderer::new(gl, quality)?,
            cam: Camera::new(),
            sim: None,
            touch: Gestures::default(),
            drag_offset_css: 0.0,
            held_from: Vec2::ZERO,
            held_moved: false,
            held_lift: 0.0,
            dpr: 1.0,
            poses: Vec::new(),
            parts: Vec::new(),
            insets_css: (0.0, 0.0),
            paused: false,
            bg_time: STILL_TIME,
            bg_motion: true,
            motes: particles::Motes::new(36),
        })
    }

    /// Steps the quality level at run time (the context's MSAA stays as created).
    pub fn set_quality(&mut self, quality: u8) {
        self.r.set_quality(quality);
    }

    /// Forces the next frame to be drawn even if the scene is still (before
    /// the canvas is read back, after the tab comes back).
    pub fn redraw(&mut self) {
        self.r.invalidate();
    }

    /// Draws the scene as it stands with no confetti, motes or sheen sweep, for the
    /// share picture to read back; the next `frame` draws the full scene over it.
    pub fn render_clean(&mut self) {
        // Not a frame of the game: keep it out of `frames_drawn` (the quality ladder's input).
        let drawn = self.r.drawn;
        self.r.invalidate();
        self.r.render(&self.cam, &self.poses, &[], -10.0, self.bg_time);
        self.r.invalidate();
        self.r.drawn = drawn;
    }

    /// Frames actually drawn so far; still scenes are skipped.
    pub fn frames_drawn(&self) -> u32 {
        self.r.drawn
    }

    /// Largest texture edge this GPU accepts; JS scales images to fit.
    pub fn max_texture_size(&self) -> i32 {
        self.r.max_texture_size()
    }

    /// Cut `img` into about `pieces` pieces. Same seed, same cuts and scatter.
    pub fn load(&mut self, img: &ImageBitmap, pieces: u32, seed: u32) -> Result<(), JsValue> {
        let sim = self.make_sim(img, pieces, seed);
        self.install(sim, img, false)
    }

    /// Like `load`, but the new board takes over the old board's spot on
    /// screen (menu preview -> real puzzle); the camera then glides to fit.
    pub fn load_from_preview(&mut self, img: &ImageBitmap, pieces: u32, seed: u32) -> Result<(), JsValue> {
        let sim = self.make_sim(img, pieces, seed);
        self.install(sim, img, true)
    }

    fn make_sim(&self, img: &ImageBitmap, pieces: u32, seed: u32) -> Sim {
        let (iw, ih) = (img.width() as f32, img.height() as f32);
        let aspect = iw / ih;
        let cols = ((pieces as f32 * aspect).sqrt().round() as usize).max(2);
        let rows = ((pieces as f32 / cols as f32).round() as usize).max(2);
        let ch = (ih / rows as f32) / (iw / cols as f32);
        Sim::new(cols, rows, ch, seed as u64, self.cam.aspect())
    }

    fn install(&mut self, sim: Sim, img: &ImageBitmap, keep_view: bool) -> Result<(), JsValue> {
        let mut verts = Vec::new();
        let mut idx = Vec::new();
        let mut ec = earcut::Earcut::new();
        let board = Vec2::new(sim.w, sim.h);
        for (i, p) in sim.pieces.iter().enumerate() {
            geom::build_piece_mesh(&p.outline, p.center, i as u32, board, &mut verts, &mut idx, &mut ec);
        }
        self.r.set_mesh(&verts, &idx, sim.total(), board, sim.bmin, sim.bmax);
        self.r.set_image(img)?;
        match (&self.sim, keep_view) {
            (Some(old), true) => {
                let scale = sim.w / old.w;
                self.cam.rescale_view(Vec2::new(old.w, old.h) * 0.5, board * 0.5, scale);
                self.cam.fit_animated(sim.bmin, sim.bmax);
            }
            _ => self.cam.fit(sim.bmin, sim.bmax),
        }
        self.touch.clear();
        // A new puzzle always starts running, whatever the old one was doing.
        self.paused = false;
        let mut sim = sim;
        sim.free_snap = self.r.ghost > 0.0;
        self.sim = Some(sim);
        Ok(())
    }

    /// Screen space (CSS px) covered by menus at the top and bottom.
    /// `refit`: 0 = keep the view, 1 = reframe now, 2 = glide to the new frame.
    pub fn set_insets(&mut self, top: f32, bottom: f32, refit: u8) {
        self.insets_css = (top, bottom);
        self.cam.inset_top = top * self.dpr;
        self.cam.inset_bottom = bottom * self.dpr;
        if let Some(s) = &self.sim {
            match refit {
                1 => self.cam.fit(s.bmin, s.bmax),
                2 => self.cam.fit_animated(s.bmin, s.bmax),
                _ => {}
            }
        }
    }

    /// Menu preview: all pieces but `keep` start on the board, and finishing
    /// it is quiet (no confetti), since the real puzzle follows at once.
    pub fn preplace_all_but(&mut self, keep: u32) {
        if let Some(s) = &mut self.sim {
            s.preplace_all_but(keep as usize);
            s.celebrate = false;
        }
    }

    /// Pieces start as the assembled picture and fly out to the table.
    pub fn burst(&mut self) {
        if let Some(s) = &mut self.sim {
            s.burst();
        }
    }

    /// Sends one loose piece home (tap-to-start, keyboard start).
    pub fn solve_one(&mut self) -> bool {
        self.sim.as_mut().is_some_and(|s| s.solve_one())
    }

    /// Snapshot of the current puzzle for local saves.
    pub fn save_state(&self) -> Vec<f32> {
        self.sim.as_ref().map_or(Vec::new(), |s| s.save_state())
    }

    /// Restores a snapshot onto a freshly loaded puzzle of the same size/seed.
    pub fn restore_state(&mut self, data: &[f32]) -> bool {
        self.sim.as_mut().is_some_and(|s| s.restore_state(data))
    }

    pub fn started(&self) -> bool {
        self.sim.as_ref().is_some_and(|s| s.started)
    }

    /// Only an orientation flip reframes the camera; small changes (mobile URL
    /// bar, resolution steps) keep the player's zoom and pan.
    pub fn resize(&mut self, css_w: f32, css_h: f32, dpr: f32) {
        let was_portrait = self.cam.aspect() < 1.0;
        self.dpr = dpr;
        // Sizing the canvas clears it, even to the same size.
        self.r.invalidate();
        self.cam.resize(css_w * dpr, css_h * dpr);
        self.cam.inset_top = self.insets_css.0 * dpr;
        self.cam.inset_bottom = self.insets_css.1 * dpr;
        if let Some(s) = &self.sim {
            if was_portrait != (self.cam.aspect() < 1.0) {
                self.cam.fit(s.bmin, s.bmax);
            } else {
                self.cam.update(0.0);
            }
        }
    }

    pub fn refit(&mut self) {
        if let Some(s) = &self.sim {
            self.cam.fit(s.bmin, s.bmax);
        }
    }

    /// Picture hint strength (0 = off). With the hint on, a piece also locks on
    /// its own spot with no placed neighbour: the picture already shows where.
    pub fn set_ghost(&mut self, v: f32) {
        self.r.ghost = v.clamp(0.0, 1.0);
        if let Some(s) = &mut self.sim {
            s.free_snap = self.r.ghost > 0.0;
        }
    }

    /// Pause sheet: the timer and combo stop and the table ignores touches;
    /// the scene keeps drawing. A piece held at that moment is let go.
    pub fn set_paused(&mut self, paused: bool) {
        self.paused = paused;
        if paused {
            if self.touch.holding() {
                if let Some(sim) = &mut self.sim {
                    sim.eye = self.cam.eye;
                    sim.end_drag();
                }
            }
            self.touch.clear();
        }
        if let Some(s) = &mut self.sim {
            s.paused = paused;
        }
    }

    /// Table colours for the page theme: false = dark felt (default), true = light.
    /// Pieces keep the picture's own colours either way.
    pub fn set_theme(&mut self, light: bool) {
        self.r.theme = if light { 1.0 } else { 0.0 };
    }

    /// 0 = still background (fixed glow, no dust), 1 = animated.
    pub fn set_background(&mut self, mode: u8) {
        self.bg_motion = mode != 0;
        if !self.bg_motion {
            self.bg_time = STILL_TIME;
        }
    }

    /// Touch: how far (CSS px) a dragged piece rides above the fingertip;
    /// 0 for mouse and pen, where nothing hides the piece.
    pub fn set_drag_offset(&mut self, finger_css_px: f32) {
        self.drag_offset_css = finger_css_px.max(0.0);
    }

    pub fn pointer_down(&mut self, id: i32, x: f32, y: f32) {
        if self.paused {
            return;
        }
        let p = Vec2::new(x, y) * self.dpr;
        if !self.touch.down(id, p) {
            return;
        }
        let Some(sim) = &mut self.sim else { return };
        let (ro, rd) = self.cam.ray(p.x, p.y);
        if let Some((g, hit)) = sim.pick(ro, rd) {
            sim.begin_drag(g, hit);
            if sim.dragging() {
                self.touch.hold(id);
                self.held_from = p;
                self.held_moved = false;
                self.held_lift = 0.0;
            }
        }
    }

    pub fn pointer_move(&mut self, id: i32, x: f32, y: f32) {
        let p = Vec2::new(x, y) * self.dpr;
        match self.touch.moved(id, p) {
            Move::None => return,
            Move::Drag(_) => {
                self.held_moved |= (p - self.held_from).length() > 6.0 * self.dpr;
            }
            Move::Pan { from, to } => self.pan_screen(from, to),
            Move::Pinch { zoom, from, to } => {
                self.cam.zoom_by(zoom);
                self.cam.update(0.0);
                self.pan_screen(from, to);
            }
        }
        self.follow_held();
    }

    pub fn pointer_up(&mut self, id: i32) {
        if self.touch.up(id) {
            if let Some(sim) = &mut self.sim {
                sim.eye = self.cam.eye;
                sim.end_drag();
            }
        }
    }

    /// Pans so the ground under screen point `from` moves to `to`.
    fn pan_screen(&mut self, from: Vec2, to: Vec2) {
        if let (Some(a), Some(b)) = (self.cam.plane_point(from.x, from.y, 0.0), self.cam.plane_point(to.x, to.y, 0.0)) {
            self.cam.pan_by(b - a);
            self.cam.update(0.0);
        }
    }

    /// Re-aims the held piece at its pointer (after the finger, the camera or
    /// the lift changed).
    fn follow_held(&mut self) {
        let Some(p) = self.touch.held_at() else { return };
        let p = self.drag_point(p);
        let (ro, rd) = self.cam.ray(p.x, p.y);
        if let Some(sim) = &mut self.sim {
            sim.drag_to(ro, rd);
        }
    }

    /// Screen point (device px) the held piece is aimed at: on touch, raised
    /// by the finger size plus the piece's reach below the grab point (capped
    /// for big groups), eased in once the finger moves, lowered again near
    /// the bottom edge so the piece can still get there, and kept on screen
    /// at the top.
    fn drag_point(&self, p: Vec2) -> Vec2 {
        let base = self.drag_offset_css * self.dpr;
        let Some(sim) = &self.sim else { return p };
        let Some(below) = sim.drag_reach_below() else { return p };
        if base <= 0.0 || self.held_lift <= 0.0 {
            return p;
        }
        let z = sim::LIFT_Z + geom::THICKNESS;
        let Some(w) = self.cam.plane_point(p.x, p.y, z) else { return p };
        let px = |d: f32| self.cam.project((w - Vec2::Y * d).extend(z)).y - self.cam.project(w.extend(z)).y;
        let cell = sim.cuts.ch;
        let full = base + px(below.min(1.5 * cell)).max(0.0);
        let room = smoothstep(0.0, full, self.cam.vh - p.y);
        let t = self.held_lift;
        let off = full * t * t * (3.0 - 2.0 * t) * room;
        // Never above the screen's top edge, even if that means sitting
        // a little lower than the finger.
        let top = px(0.75 * cell).max(0.0);
        Vec2::new(p.x, (p.y - off).max(top))
    }

    /// Mouse wheel / trackpad zoom toward the cursor (CSS pixels).
    pub fn wheel(&mut self, x: f32, y: f32, dy: f32) {
        if self.paused {
            return;
        }
        let p = Vec2::new(x, y) * self.dpr;
        let before = self.cam.plane_point(p.x, p.y, 0.0);
        self.cam.zoom_by((dy * 0.0015).exp());
        self.cam.update(0.0);
        if let (Some(a), Some(b)) = (before, self.cam.plane_point(p.x, p.y, 0.0)) {
            self.cam.pan_by(b - a);
            self.cam.update(0.0);
        }
        self.follow_held();
    }

    pub fn frame(&mut self, dt_ms: f32) {
        let dt = dt_ms / 1000.0;
        if self.bg_motion {
            self.bg_time += dt.min(0.1);
        }
        let mut sheen = -10.0;
        // Touch lift eases in over ~150 ms; the piece is re-aimed every frame
        // meanwhile (mouse drags skip this and behave as before).
        if self.touch.holding() && self.held_moved && self.drag_offset_css > 0.0 {
            self.held_lift = (self.held_lift + dt / 0.15).min(1.0);
            self.follow_held();
        }
        if let Some(sim) = &mut self.sim {
            sim.eye = self.cam.eye;
            sim.update(dt);
            // Big landings shake the camera a touch.
            for e in sim.events.chunks(EV_FLOATS) {
                if e[0] == ev::IMPACT && e[2] >= 3.0 {
                    self.cam.kick(e[1] * (e[2] / 6.0).min(1.0));
                }
            }
            sim.write_poses(&mut self.poses);
            sim.particles.write_instances(&mut self.parts);
            sheen = sim.sheen;
        }
        self.cam.update(dt);
        if let (true, Some(sim)) = (self.bg_motion, &self.sim) {
            if let Some((lo, hi)) = self.view_rect() {
                self.motes.update(dt.min(0.1), lo, hi);
                self.motes.write_instances(&mut self.parts, lo, hi, Vec2::new(sim.w, sim.h));
            }
        }
        self.r.render(&self.cam, &self.poses, &self.parts, sheen, self.bg_time);
    }

    /// Table area (z = 0) seen by the camera, as a bounding box.
    fn view_rect(&self) -> Option<(Vec2, Vec2)> {
        let (w, h) = (self.cam.vw, self.cam.vh);
        let mut lo = Vec2::splat(f32::MAX);
        let mut hi = Vec2::splat(f32::MIN);
        for (x, y) in [(0.0, 0.0), (w, 0.0), (0.0, h), (w, h)] {
            let p = self.cam.plane_point(x, y, 0.0)?;
            lo = lo.min(p);
            hi = hi.max(p);
        }
        Some((lo, hi))
    }

    /// Drains events as [type, a, b, c, x, y] in CSS pixels.
    pub fn take_events(&mut self) -> Vec<f32> {
        let Some(sim) = &mut self.sim else { return Vec::new() };
        let mut out = Vec::with_capacity(sim.events.len());
        for e in sim.events.chunks(EV_FLOATS) {
            let s = self.cam.project(Vec3::new(e[4], e[5], e[6])) / self.dpr;
            out.extend_from_slice(&[e[0], e[1], e[2], e[3], s.x, s.y]);
        }
        sim.events.clear();
        out
    }

    /// Screen box [x0, y0, x1, y1] in CSS px around every piece as posed now
    /// (the share picture crops the canvas to it).
    pub fn pieces_rect(&self) -> Vec<f32> {
        let Some(s) = &self.sim else { return Vec::new() };
        let (hx, hy) = (s.cuts.cw * 0.5, s.cuts.ch * 0.5);
        let mut lo = Vec2::splat(f32::MAX);
        let mut hi = Vec2::splat(f32::MIN);
        for i in 0..s.total() {
            let (pos, q) = s.piece_pose(i);
            for (x, y) in [(-hx, -hy), (hx, -hy), (-hx, hy), (hx, hy)] {
                for z in [0.0, geom::THICKNESS] {
                    let p = self.cam.project(pos + q * Vec3::new(x, y, z)) / self.dpr;
                    lo = lo.min(p);
                    hi = hi.max(p);
                }
            }
        }
        vec![lo.x, lo.y, hi.x, hi.y]
    }

    /// Debug/test hook: [current x, y, home x, y] of piece `i` in CSS pixels.
    pub fn debug_piece(&self, i: usize) -> Vec<f32> {
        let Some(s) = &self.sim else { return Vec::new() };
        if i >= s.total() {
            return Vec::new();
        }
        let (pos, _) = s.piece_pose(i);
        let now = self.cam.project(pos + Vec3::Z * geom::THICKNESS) / self.dpr;
        let home = self.cam.project(s.pieces[i].center.extend(geom::THICKNESS)) / self.dpr;
        vec![now.x, now.y, home.x, home.y]
    }

    pub fn debug_offsets(&self, i: usize) -> Vec<f32> {
        self.sim.as_ref().map_or(Vec::new(), |s| s.debug_offsets(i).to_vec())
    }

    pub fn placed(&self) -> u32 {
        self.sim.as_ref().map_or(0, |s| s.placed() as u32)
    }
    pub fn total(&self) -> u32 {
        self.sim.as_ref().map_or(0, |s| s.total() as u32)
    }
    pub fn elapsed(&self) -> f32 {
        self.sim.as_ref().map_or(0.0, |s| s.elapsed)
    }
    pub fn combo(&self) -> u32 {
        self.sim.as_ref().map_or(0, |s| s.combo)
    }
    pub fn combo_meter(&self) -> f32 {
        self.sim.as_ref().map_or(0.0, |s| s.combo_meter())
    }
    pub fn complete(&self) -> bool {
        self.sim.as_ref().is_some_and(|s| s.complete)
    }
}

fn smoothstep(e0: f32, e1: f32, x: f32) -> f32 {
    let t = ((x - e0) / (e1 - e0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}
