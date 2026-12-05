use crate::rng::Rng;
use glam::Vec3;

pub const SPARK: f32 = 0.0;
pub const DUST: f32 = 1.0;
pub const CONFETTI: f32 = 2.0;

pub struct Particle {
    pub pos: Vec3,
    pub vel: Vec3,
    pub life: f32,
    pub max_life: f32,
    pub size: f32,
    pub color: [f32; 3],
    pub kind: f32,
    pub rot: f32,
    pub rot_v: f32,
}

pub struct Particles {
    pub list: Vec<Particle>,
    rng: Rng,
}

/// Floats per particle instance: pos(3) size(1) rgba(4) rot flutter kind pad.
pub const INST_FLOATS: usize = 12;

impl Particles {
    pub fn new() -> Self {
        Particles { list: Vec::new(), rng: Rng::new(0xC0FFEE) }
    }

    pub fn sparks(&mut self, at: Vec3, n: usize, color: [f32; 3], speed: f32) {
        for _ in 0..n {
            let a = self.rng.range(0.0, std::f32::consts::TAU);
            let s = speed * self.rng.range(0.4, 1.0);
            self.list.push(Particle {
                pos: at,
                vel: Vec3::new(a.cos() * s, a.sin() * s, self.rng.range(0.6, 1.6) * speed),
                life: 0.0,
                max_life: self.rng.range(0.35, 0.7),
                size: self.rng.range(0.035, 0.07),
                color,
                kind: SPARK,
                rot: 0.0,
                rot_v: 0.0,
            });
        }
    }

    pub fn dust(&mut self, at: Vec3, n: usize, radius: f32) {
        for i in 0..n {
            let a = i as f32 / n as f32 * std::f32::consts::TAU + self.rng.range(-0.2, 0.2);
            let d = Vec3::new(a.cos(), a.sin(), 0.0);
            self.list.push(Particle {
                pos: at + d * radius + Vec3::Z * 0.02,
                vel: d * self.rng.range(0.5, 1.1) + Vec3::Z * 0.15,
                life: 0.0,
                max_life: self.rng.range(0.35, 0.55),
                size: self.rng.range(0.06, 0.11),
                color: [0.85, 0.85, 0.9],
                kind: DUST,
                rot: 0.0,
                rot_v: 0.0,
            });
        }
    }

    pub fn confetti(&mut self, center: Vec3, spread: f32, n: usize) {
        const PALETTE: [[f32; 3]; 6] = [
            [1.0, 0.36, 0.42],
            [1.0, 0.78, 0.25],
            [0.35, 0.85, 0.6],
            [0.35, 0.65, 1.0],
            [0.75, 0.5, 1.0],
            [1.0, 1.0, 1.0],
        ];
        for _ in 0..n {
            let a = self.rng.range(0.0, std::f32::consts::TAU);
            let r = self.rng.range(0.0, spread);
            let c = PALETTE[(self.rng.next_u32() % 6) as usize];
            self.list.push(Particle {
                pos: center + Vec3::new(a.cos() * r, a.sin() * r, 0.3),
                vel: Vec3::new(a.cos() * self.rng.range(0.5, 2.5), a.sin() * self.rng.range(0.5, 2.5), self.rng.range(3.5, 7.0)),
                life: 0.0,
                max_life: self.rng.range(2.2, 3.4),
                size: self.rng.range(0.06, 0.1),
                color: c,
                kind: CONFETTI,
                rot: self.rng.range(0.0, 6.28),
                rot_v: self.rng.range(-12.0, 12.0),
            });
        }
    }

    pub fn update(&mut self, dt: f32) {
        for p in self.list.iter_mut() {
            p.life += dt;
            p.rot += p.rot_v * dt;
            match p.kind {
                k if k == CONFETTI => {
                    p.vel.z -= 6.0 * dt;
                    let drag = (-dt * 1.8).exp();
                    p.vel.x *= drag;
                    p.vel.y *= drag;
                    p.vel.z = p.vel.z.max(-1.4); // flutters down
                    if p.pos.z < 0.01 {
                        p.pos.z = 0.01;
                        p.vel *= 0.0;
                        p.rot_v *= 0.9;
                    }
                }
                k if k == DUST => {
                    p.vel *= (-dt * 6.0).exp();
                }
                _ => {
                    p.vel.z -= 4.0 * dt;
                    p.vel *= (-dt * 2.5).exp();
                }
            }
            p.pos += p.vel * dt;
        }
        self.list.retain(|p| p.life < p.max_life);
    }

    pub fn write_instances(&self, out: &mut Vec<f32>) {
        out.clear();
        for p in &self.list {
            let t = p.life / p.max_life;
            let (alpha, size) = match p.kind {
                k if k == SPARK => ((1.0 - t) * (1.0 - t), p.size * (1.0 - 0.5 * t)),
                k if k == DUST => ((1.0 - t) * 0.35, p.size * (1.0 + 1.5 * t)),
                _ => ((1.0 - ((t - 0.8) / 0.2).max(0.0)).min(1.0), p.size),
            };
            out.extend_from_slice(&[
                p.pos.x, p.pos.y, p.pos.z, size,
                p.color[0], p.color[1], p.color[2], alpha,
                p.rot, p.rot * 1.7, p.kind, 0.0,
            ]);
        }
    }
}
