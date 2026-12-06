use glam::{Mat4, Vec2, Vec3, Vec4};

/// Share of the piece area's width and height that panning must keep in view,
/// so even pushed into a corner about a third of the area stays on screen.
const KEEP: f32 = 0.58;

pub struct Camera {
    pub target: Vec3,
    pub dist: f32,
    pub fit_dist: f32,
    pub pitch: f32,
    pub fovy: f32,
    pub vw: f32,
    pub vh: f32,
    pub view: Mat4,
    pub vp: Mat4,
    inv_vp: Mat4,
    pub eye: Vec3,
    pub bmin: Vec2,
    pub bmax: Vec2,
    shake: f32,
    shake_t: f32,
    /// Screen space (device px) covered by HTML at the top and bottom; the
    /// play area is framed into the band between them.
    pub inset_top: f32,
    pub inset_bottom: f32,
    goal: Option<(Vec3, f32)>,
}

impl Camera {
    pub fn new() -> Camera {
        Camera {
            target: Vec3::ZERO,
            dist: 10.0,
            fit_dist: 10.0,
            pitch: 0.30,
            fovy: 0.56,
            vw: 1.0,
            vh: 1.0,
            view: Mat4::IDENTITY,
            vp: Mat4::IDENTITY,
            inv_vp: Mat4::IDENTITY,
            eye: Vec3::Z,
            bmin: Vec2::ZERO,
            bmax: Vec2::ONE,
            shake: 0.0,
            shake_t: 0.0,
            inset_top: 0.0,
            inset_bottom: 0.0,
            goal: None,
        }
    }

    pub fn resize(&mut self, w: f32, h: f32) {
        self.vw = w.max(1.0);
        self.vh = h.max(1.0);
    }

    pub fn aspect(&self) -> f32 {
        self.vw / self.vh
    }

    /// Target and distance that frame [bmin, bmax] inside the inset band.
    /// Solved on the real projection: under perspective the near edge looks
    /// bigger than the far one, so a symmetric estimate clips the near side.
    fn fit_params(&self, bmin: Vec2, bmax: Vec2) -> (Vec3, f32) {
        let c = (bmin + bmax) * 0.5;
        let half = (bmax - bmin) * 0.5;
        let t = (self.fovy * 0.5).tan();
        let pad_y = self.vh * 0.015;
        let pad_x = self.vw * 0.03;
        let top = self.inset_top + pad_y;
        let bot = (self.vh - self.inset_bottom - pad_y).max(top + self.vh * 0.3);
        let (left, right) = (pad_x, self.vw - pad_x);
        // Floating pieces sit above the table, so frame a slab, not a sheet.
        let zs = [0.0, 0.3];
        let mut target = c.extend(0.0);
        let mut dist = (half.y.max(half.x / self.aspect()) / t).max(0.5) * 1.2;
        for _ in 0..12 {
            let vp = self.vp_for(target, dist);
            let mut lo = Vec2::splat(f32::MAX);
            let mut hi = Vec2::splat(f32::MIN);
            for &z in &zs {
                for p in [bmin, bmax, Vec2::new(bmin.x, bmax.y), Vec2::new(bmax.x, bmin.y)] {
                    let s = self.to_screen(vp, p.extend(z));
                    lo = lo.min(s);
                    hi = hi.max(s);
                }
            }
            let scale = ((hi.x - lo.x) / (right - left)).max((hi.y - lo.y) / (bot - top));
            let px_world = 2.0 * dist * t / self.vh;
            let dx = (lo.x + hi.x - left - right) * 0.5;
            let dy = (lo.y + hi.y - top - bot) * 0.5;
            target.x += dx * px_world;
            target.y -= dy * px_world / self.pitch.cos();
            dist *= scale.clamp(0.5, 2.0);
        }
        (target, dist)
    }

    fn vp_for(&self, target: Vec3, dist: f32) -> Mat4 {
        let eye = target + Vec3::new(0.0, -self.pitch.sin(), self.pitch.cos()) * dist;
        perspective(self.fovy, self.aspect(), dist * 0.05, dist * 4.0) * look_at(eye, target, Vec3::Y)
    }

    fn to_screen(&self, vp: Mat4, p: Vec3) -> Vec2 {
        let c = vp * p.extend(1.0);
        let n = c.truncate() / c.w;
        Vec2::new((n.x * 0.5 + 0.5) * self.vw, (0.5 - n.y * 0.5) * self.vh)
    }

    /// Frame the whole play area at once.
    pub fn fit(&mut self, bmin: Vec2, bmax: Vec2) {
        self.bmin = bmin;
        self.bmax = bmax;
        let (t, d) = self.fit_params(bmin, bmax);
        self.target = t;
        self.dist = d;
        self.fit_dist = d;
        self.goal = None;
        self.update(0.0);
    }

    /// Glide to frame the play area.
    pub fn fit_animated(&mut self, bmin: Vec2, bmax: Vec2) {
        self.bmin = bmin;
        self.bmax = bmax;
        let (t, d) = self.fit_params(bmin, bmax);
        self.fit_dist = d;
        self.goal = Some((t, d));
    }

    /// Keep the board exactly where it was on screen while its world size
    /// changes by `scale` around a new centre (menu preview -> real puzzle).
    pub fn rescale_view(&mut self, old_center: Vec2, new_center: Vec2, scale: f32) {
        let rel = self.target.truncate() - old_center;
        self.target = (new_center + rel * scale).extend(0.0);
        self.dist *= scale;
        self.update(0.0);
    }

    pub fn kick(&mut self, amount: f32) {
        self.shake = self.shake.max(amount);
    }

    pub fn update(&mut self, dt: f32) {
        if let Some((gt, gd)) = self.goal {
            let k = 1.0 - (-dt * 4.5).exp();
            self.target += (gt - self.target) * k;
            self.dist += (gd - self.dist) * k;
            if (gt - self.target).length() < 0.002 && (gd - self.dist).abs() < 0.002 {
                self.goal = None;
            }
        }
        self.shake *= (-dt * 9.0).exp();
        self.shake_t += dt;
        let s = self.shake * self.dist * 0.004;
        let jitter = Vec3::new((self.shake_t * 71.0).sin() * s, (self.shake_t * 53.0).cos() * s, 0.0);
        let t = self.target + jitter;
        self.eye = t + Vec3::new(0.0, -self.pitch.sin(), self.pitch.cos()) * self.dist;
        self.view = look_at(self.eye, t, Vec3::Y);
        let proj = perspective(self.fovy, self.aspect(), self.dist * 0.05, self.dist * 4.0);
        self.vp = proj * self.view;
        self.inv_vp = self.vp.inverse();
    }

    /// Ray through a device-pixel screen point.
    pub fn ray(&self, sx: f32, sy: f32) -> (Vec3, Vec3) {
        let nx = sx / self.vw * 2.0 - 1.0;
        let ny = 1.0 - sy / self.vh * 2.0;
        let a = self.inv_vp * Vec4::new(nx, ny, -1.0, 1.0);
        let b = self.inv_vp * Vec4::new(nx, ny, 1.0, 1.0);
        let a = a.truncate() / a.w;
        let b = b.truncate() / b.w;
        (a, (b - a).normalize())
    }

    pub fn plane_point(&self, sx: f32, sy: f32, z: f32) -> Option<Vec2> {
        let (o, d) = self.ray(sx, sy);
        if d.z.abs() < 1e-6 {
            return None;
        }
        Some((o + d * ((z - o.z) / d.z)).truncate())
    }

    /// World point -> device pixels.
    pub fn project(&self, p: Vec3) -> Vec2 {
        let c = self.vp * p.extend(1.0);
        let n = c.truncate() / c.w;
        Vec2::new((n.x * 0.5 + 0.5) * self.vw, (0.5 - n.y * 0.5) * self.vh)
    }

    pub fn pan_by(&mut self, d: Vec2) {
        self.goal = None;
        self.target -= d.extend(0.0);
        self.clamp_target();
    }

    pub fn zoom_by(&mut self, factor: f32) {
        self.goal = None;
        self.dist = (self.dist * factor).clamp(self.fit_dist * 0.22, self.fit_dist * 1.25);
        self.clamp_target();
    }

    /// The target may leave the piece area only by as much as the view is
    /// wider than `KEEP` of it; zoomed in, it can still reach every edge.
    /// Ground reach is measured from the target to each screen edge; under
    /// the tilt the near (bottom) side reaches less far than the far side.
    fn clamp_target(&mut self) {
        let (p, f) = (self.pitch, self.fovy * 0.5);
        let x = f.tan() * self.dist * self.aspect();
        let near = self.dist * (p.sin() - p.cos() * (p - f).tan());
        let far = self.dist * (p.cos() * (p + f).tan() - p.sin());
        let keep = (self.bmax - self.bmin) * KEEP;
        let slack = |reach: f32, k: f32| (reach - k).max(0.0);
        let lo = self.bmin - Vec2::new(slack(x, keep.x), slack(far, keep.y));
        let hi = self.bmax + Vec2::new(slack(x, keep.x), slack(near, keep.y));
        self.target = self.target.truncate().clamp(lo, hi).extend(0.0);
    }
}

/// Right-handed look-at view matrix.
pub fn look_at(eye: Vec3, center: Vec3, up: Vec3) -> Mat4 {
    let f = (center - eye).normalize();
    let s = f.cross(up).normalize();
    let u = s.cross(f);
    Mat4::from_cols(
        Vec4::new(s.x, u.x, -f.x, 0.0),
        Vec4::new(s.y, u.y, -f.y, 0.0),
        Vec4::new(s.z, u.z, -f.z, 0.0),
        Vec4::new(-s.dot(eye), -u.dot(eye), f.dot(eye), 1.0),
    )
}

/// OpenGL-style perspective (clip z in -1..1).
pub fn perspective(fovy: f32, aspect: f32, near: f32, far: f32) -> Mat4 {
    let f = 1.0 / (fovy * 0.5).tan();
    let nf = 1.0 / (near - far);
    Mat4::from_cols(
        Vec4::new(f / aspect, 0.0, 0.0, 0.0),
        Vec4::new(0.0, f, 0.0, 0.0),
        Vec4::new(0.0, 0.0, (far + near) * nf, -1.0),
        Vec4::new(0.0, 0.0, 2.0 * far * near * nf, 0.0),
    )
}

/// OpenGL-style orthographic projection.
pub fn orthographic(l: f32, r: f32, b: f32, t: f32, n: f32, f: f32) -> Mat4 {
    Mat4::from_cols(
        Vec4::new(2.0 / (r - l), 0.0, 0.0, 0.0),
        Vec4::new(0.0, 2.0 / (t - b), 0.0, 0.0),
        Vec4::new(0.0, 0.0, -2.0 / (f - n), 0.0),
        Vec4::new(-(r + l) / (r - l), -(t + b) / (t - b), -(f + n) / (f - n), 1.0),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ray_through_projected_point_hits_it() {
        let mut c = Camera::new();
        c.resize(800.0, 1200.0);
        c.fit(Vec2::new(-1.0, -6.0), Vec2::new(7.0, 4.0));
        let p = Vec3::new(2.0, 1.5, 0.0);
        let s = c.project(p);
        let hit = c.plane_point(s.x, s.y, 0.0).unwrap();
        assert!((hit - p.truncate()).length() < 1e-3, "{hit:?}");
        // The board centre is on screen.
        assert!(s.x > 0.0 && s.x < 800.0 && s.y > 0.0 && s.y < 1200.0);
    }

    /// Share of a grid over the area at z = 0 that lands on screen.
    fn on_screen(c: &Camera, bmin: Vec2, bmax: Vec2) -> f32 {
        let mut n = 0;
        for i in 0..20 {
            for j in 0..20 {
                let p = bmin + (bmax - bmin) * Vec2::new(i as f32 + 0.5, j as f32 + 0.5) / 20.0;
                let s = c.project(p.extend(0.0));
                n += (s.x >= 0.0 && s.x <= c.vw && s.y >= 0.0 && s.y <= c.vh) as i32;
            }
        }
        n as f32 / 400.0
    }

    #[test]
    fn panning_keeps_the_area_in_view_and_every_corner_reachable() {
        for (w, h, inset, bmin, bmax) in [
            (780.0, 1688.0, 0.0, Vec2::new(-0.55, -8.9), Vec2::new(6.55, 3.35)),
            (780.0, 1688.0, 220.0, Vec2::new(-0.55, -8.9), Vec2::new(6.55, 3.35)),
            (1600.0, 900.0, 0.0, Vec2::new(-6.0, -0.55), Vec2::new(14.0, 9.55)),
            (1600.0, 900.0, 120.0, Vec2::new(-6.0, -0.55), Vec2::new(14.0, 9.55)),
        ] {
            let mut c = Camera::new();
            c.resize(w, h);
            (c.inset_top, c.inset_bottom) = (inset, inset * 0.9);
            c.fit(bmin, bmax);
            let fit_target = c.target;
            c.pan_by(Vec2::ZERO);
            assert!((c.target - fit_target).length() < 1e-5, "fit view must already satisfy the clamp");
            for zoom in [1.25, 1.0, 0.6, 0.22] {
                for dir in [Vec2::new(1.0, 1.0), Vec2::new(-1.0, 1.0), Vec2::new(1.0, -1.0), Vec2::new(-1.0, -1.0)] {
                    c.fit(bmin, bmax);
                    c.zoom_by(zoom);
                    c.pan_by(dir * 100.0);
                    c.update(0.0);
                    if zoom >= 1.0 {
                        let f = on_screen(&c, bmin, bmax);
                        assert!(f > 0.3, "{w}x{h} zoom {zoom} dir {dir:?}: only {f} on screen");
                    }
                    // The far corner in the pan direction must be reachable.
                    let corner = Vec2::new(if dir.x < 0.0 { bmax.x } else { bmin.x }, if dir.y < 0.0 { bmax.y } else { bmin.y });
                    let s = c.project(corner.extend(0.0));
                    assert!(s.x > -1.0 && s.x < w + 1.0 && s.y > -1.0 && s.y < h + 1.0, "{w}x{h} zoom {zoom}: corner {corner:?} at {s:?}");
                }
            }
        }
    }

    #[test]
    fn fit_frames_the_area_inside_the_band() {
        let mut c = Camera::new();
        c.resize(780.0, 1688.0);
        c.inset_top = 230.0;
        c.inset_bottom = 210.0;
        let (bmin, bmax) = (Vec2::new(-0.55, -8.9), Vec2::new(6.55, 3.35));
        c.fit(bmin, bmax);
        let mut lo = Vec2::splat(f32::MAX);
        let mut hi = Vec2::splat(f32::MIN);
        for z in [0.0, 0.3] {
            for p in [bmin, bmax, Vec2::new(bmin.x, bmax.y), Vec2::new(bmax.x, bmin.y)] {
                let s = c.project(p.extend(z));
                lo = lo.min(s);
                hi = hi.max(s);
            }
        }
        assert!(lo.y >= 230.0 - 1.0 && hi.y <= 1688.0 - 210.0 + 1.0, "{lo:?} {hi:?}");
        assert!(lo.x >= -1.0 && hi.x <= 781.0, "{lo:?} {hi:?}");
        // And it uses the space: one axis is (nearly) filled.
        let fill = ((hi.y - lo.y) / (1688.0 - 440.0)).max((hi.x - lo.x) / 780.0);
        assert!(fill > 0.9, "fill {fill}");
    }
}
