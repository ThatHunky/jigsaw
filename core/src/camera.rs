use glam::{Mat4, Vec2, Vec3, Vec4};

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
        }
    }

    pub fn resize(&mut self, w: f32, h: f32) {
        self.vw = w.max(1.0);
        self.vh = h.max(1.0);
    }

    pub fn aspect(&self) -> f32 {
        self.vw / self.vh
    }

    /// Frame the whole play area.
    pub fn fit(&mut self, bmin: Vec2, bmax: Vec2) {
        self.bmin = bmin;
        self.bmax = bmax;
        let c = (bmin + bmax) * 0.5;
        self.target = Vec3::new(c.x, c.y, 0.0);
        let half = (bmax - bmin) * 0.5;
        let t = (self.fovy * 0.5).tan();
        let dy = (half.y * self.pitch.cos() + 0.25) / t;
        let dx = (half.x + 0.15) / (t * self.aspect());
        self.dist = dx.max(dy) * 1.03;
        self.fit_dist = self.dist;
        self.update(0.0);
    }

    pub fn kick(&mut self, amount: f32) {
        self.shake = self.shake.max(amount);
    }

    pub fn update(&mut self, dt: f32) {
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
        let t = self.target.truncate() - d;
        let t = t.clamp(self.bmin, self.bmax);
        self.target = t.extend(0.0);
    }

    pub fn zoom_by(&mut self, factor: f32) {
        self.dist = (self.dist * factor).clamp(self.fit_dist * 0.22, self.fit_dist * 1.25);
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
}
