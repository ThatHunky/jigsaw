pub mod camera;
pub mod geom;
pub mod particles;
pub mod render;
pub mod rng;
pub mod sim;

use camera::Camera;
use glam::{Vec2, Vec3};
use render::Renderer;
use sim::{EV_FLOATS, Sim, ev};
use wasm_bindgen::prelude::*;
use web_sys::{HtmlCanvasElement, ImageBitmap, WebGl2RenderingContext};

enum Mode {
    Idle,
    Drag(i32),
    Pan(i32),
    Pinch { span: f32, mid: Vec2 },
}

/// The whole game, driven from JS: pointer events in, one `frame()` per
/// animation frame, and a flat event list out for sound, haptics and UI.
#[wasm_bindgen]
pub struct Game {
    r: Renderer,
    cam: Camera,
    sim: Option<Sim>,
    ptrs: Vec<(i32, Vec2)>,
    mode: Mode,
    dpr: f32,
    poses: Vec<f32>,
    parts: Vec<f32>,
}

#[wasm_bindgen]
impl Game {
    #[wasm_bindgen(constructor)]
    pub fn new(canvas: HtmlCanvasElement) -> Result<Game, JsValue> {
        let opts = js_sys::Object::new();
        for (k, v) in [
            ("antialias", JsValue::TRUE),
            ("alpha", JsValue::FALSE),
            ("depth", JsValue::TRUE),
            ("premultipliedAlpha", JsValue::TRUE),
            ("powerPreference", JsValue::from_str("high-performance")),
            ("desynchronized", JsValue::TRUE),
        ] {
            js_sys::Reflect::set(&opts, &JsValue::from_str(k), &v)?;
        }
        let gl: WebGl2RenderingContext = canvas
            .get_context_with_context_options("webgl2", &opts)?
            .ok_or("WebGL2 is not available")?
            .dyn_into()?;
        Ok(Game {
            r: Renderer::new(gl)?,
            cam: Camera::new(),
            sim: None,
            ptrs: Vec::new(),
            mode: Mode::Idle,
            dpr: 1.0,
            poses: Vec::new(),
            parts: Vec::new(),
        })
    }

    /// Largest texture edge this GPU accepts; JS scales images to fit.
    pub fn max_texture_size(&self) -> i32 {
        self.r.max_texture_size()
    }

    /// Cut `img` into about `pieces` pieces. Same seed, same cuts and scatter.
    pub fn load(&mut self, img: &ImageBitmap, pieces: u32, seed: u32) -> Result<(), JsValue> {
        let (iw, ih) = (img.width() as f32, img.height() as f32);
        let aspect = iw / ih;
        let cols = ((pieces as f32 * aspect).sqrt().round() as usize).max(2);
        let rows = ((pieces as f32 / cols as f32).round() as usize).max(2);
        let ch = (ih / rows as f32) / (iw / cols as f32);
        let sim = Sim::new(cols, rows, ch, seed as u64, self.cam.aspect());

        let mut verts = Vec::new();
        let mut idx = Vec::new();
        let mut ec = earcut::Earcut::new();
        let board = Vec2::new(sim.w, sim.h);
        for (i, p) in sim.pieces.iter().enumerate() {
            geom::build_piece_mesh(&p.outline, p.center, i as u32, board, &mut verts, &mut idx, &mut ec);
        }
        self.r.set_mesh(&verts, &idx, sim.total(), board, sim.bmin, sim.bmax);
        self.r.set_image(img)?;
        self.cam.fit(sim.bmin, sim.bmax);
        self.mode = Mode::Idle;
        self.ptrs.clear();
        self.sim = Some(sim);
        Ok(())
    }

    /// Canvas size in CSS pixels plus the device pixel ratio in use.
    /// Only an orientation flip reframes the camera; small changes (mobile URL
    /// bar, resolution steps) keep the player's zoom and pan.
    pub fn resize(&mut self, css_w: f32, css_h: f32, dpr: f32) {
        let was_portrait = self.cam.aspect() < 1.0;
        self.dpr = dpr;
        self.cam.resize(css_w * dpr, css_h * dpr);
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

    pub fn set_ghost(&mut self, v: f32) {
        self.r.ghost = v.clamp(0.0, 1.0);
    }

    pub fn pointer_down(&mut self, id: i32, x: f32, y: f32) {
        let p = Vec2::new(x, y) * self.dpr;
        self.ptrs.retain(|q| q.0 != id);
        self.ptrs.push((id, p));
        let Some(sim) = &mut self.sim else { return };
        match self.mode {
            Mode::Drag(_) => {}
            _ if self.ptrs.len() >= 2 => {
                let (a, b) = (self.ptrs[0].1, self.ptrs[1].1);
                self.mode = Mode::Pinch { span: (a - b).length().max(1.0), mid: (a + b) * 0.5 };
            }
            _ => {
                let (ro, rd) = self.cam.ray(p.x, p.y);
                if let Some((g, hit)) = sim.pick(ro, rd) {
                    sim.begin_drag(g, hit);
                    if sim.dragging() {
                        self.mode = Mode::Drag(id);
                        return;
                    }
                }
                self.mode = Mode::Pan(id);
            }
        }
    }

    pub fn pointer_move(&mut self, id: i32, x: f32, y: f32) {
        let p = Vec2::new(x, y) * self.dpr;
        let Some(slot) = self.ptrs.iter_mut().find(|q| q.0 == id) else { return };
        let prev = slot.1;
        slot.1 = p;
        match self.mode {
            Mode::Drag(d) if d == id => {
                let (ro, rd) = self.cam.ray(p.x, p.y);
                if let Some(sim) = &mut self.sim {
                    sim.drag_to(ro, rd);
                }
            }
            Mode::Pan(d) if d == id => {
                if let (Some(a), Some(b)) = (self.cam.plane_point(prev.x, prev.y, 0.0), self.cam.plane_point(p.x, p.y, 0.0)) {
                    self.cam.pan_by(b - a);
                    self.cam.update(0.0);
                }
            }
            Mode::Pinch { span, mid } if self.ptrs.len() >= 2 => {
                let (a, b) = (self.ptrs[0].1, self.ptrs[1].1);
                let nspan = (a - b).length().max(1.0);
                let nmid = (a + b) * 0.5;
                self.cam.zoom_by(span / nspan);
                self.cam.update(0.0);
                if let (Some(p0), Some(p1)) = (self.cam.plane_point(mid.x, mid.y, 0.0), self.cam.plane_point(nmid.x, nmid.y, 0.0)) {
                    self.cam.pan_by(p1 - p0);
                    self.cam.update(0.0);
                }
                self.mode = Mode::Pinch { span: nspan, mid: nmid };
            }
            _ => {}
        }
    }

    pub fn pointer_up(&mut self, id: i32) {
        self.ptrs.retain(|q| q.0 != id);
        match self.mode {
            Mode::Drag(d) if d == id => {
                if let Some(sim) = &mut self.sim {
                    sim.eye = self.cam.eye;
                    sim.end_drag();
                }
                self.mode = Mode::Idle;
            }
            Mode::Pinch { .. } => {
                self.mode = match self.ptrs.first() {
                    Some(&(rest, _)) => Mode::Pan(rest),
                    None => Mode::Idle,
                };
            }
            Mode::Pan(d) if d == id => self.mode = Mode::Idle,
            _ => {}
        }
    }

    /// Mouse wheel / trackpad zoom toward the cursor (CSS pixels).
    pub fn wheel(&mut self, x: f32, y: f32, dy: f32) {
        let p = Vec2::new(x, y) * self.dpr;
        let before = self.cam.plane_point(p.x, p.y, 0.0);
        self.cam.zoom_by((dy * 0.0015).exp());
        self.cam.update(0.0);
        if let (Some(a), Some(b)) = (before, self.cam.plane_point(p.x, p.y, 0.0)) {
            self.cam.pan_by(b - a);
        }
    }

    pub fn frame(&mut self, dt_ms: f32) {
        let dt = dt_ms / 1000.0;
        let mut sheen = -10.0;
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
        self.r.render(&self.cam, &self.poses, &self.parts, sheen);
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
