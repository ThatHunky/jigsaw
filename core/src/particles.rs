use crate::rng::Rng;
use glam::{Vec2, Vec3};

pub const SPARK: f32 = 0.0;
pub const DUST: f32 = 1.0;
pub const CONFETTI: f32 = 2.0;
pub const MOTE: f32 = 3.0;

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

/// Ambient dust drifting over the table, apart from the event particles:
/// it lives as long as the game and wraps around whatever is in view.
/// Motes are kept as fractions of the view, moved back by every pan so they
/// stay put on the table (parallax with it) yet stay spread when the view
/// zooms or a new puzzle of another size comes in.
pub struct Motes {
    list: Vec<Mote>,
    time: f32,
    center: Option<Vec2>,
}

struct Mote {
    /// Position as a 0..1 fraction of the visible table rectangle.
    at: Vec2,
    /// Drift in view fractions per second.
    vel: Vec2,
    /// Height above the felt, low enough to stay under the floating pieces.
    z: f32,
    /// Radius as a fraction of the view's diagonal, so motes look the same
    /// size at every puzzle size and zoom.
    size: f32,
    phase: f32,
    twinkle: f32,
}

impl Motes {
    pub fn new(n: usize) -> Self {
        let mut rng = Rng::new(0xD057);
        let list = (0..n)
            .map(|_| Mote {
                at: Vec2::new(rng.range(0.0, 1.0), rng.range(0.0, 1.0)),
                vel: Vec2::new(rng.range(-0.012, 0.012), rng.range(0.004, 0.014)),
                z: rng.range(0.03, 0.1),
                size: rng.range(0.0025, 0.0055),
                phase: rng.range(0.0, std::f32::consts::TAU),
                twinkle: rng.range(0.4, 1.1),
            })
            .collect();
        Motes { list, time: 0.0, center: None }
    }

    /// Drifts every mote within the view rectangle [lo, hi].
    pub fn update(&mut self, dt: f32, lo: Vec2, hi: Vec2) {
        self.time += dt;
        let t = self.time;
        let span = (hi - lo).max(Vec2::splat(1e-3));
        let c = (lo + hi) * 0.5;
        let pan = self.center.map_or(Vec2::ZERO, |p| (c - p) / span);
        self.center = Some(c);
        for m in self.list.iter_mut() {
            let sway = Vec2::new((t * 0.21 + m.phase).sin(), (t * 0.17 + m.phase * 1.3).cos()) * 0.004;
            let a = m.at - pan + (m.vel + sway) * dt;
            m.at = a - a.floor();
        }
    }

    /// Appends instances for the view rectangle [lo, hi], fading out over the
    /// board [0, board] and near the wrap edges.
    pub fn write_instances(&self, out: &mut Vec<f32>, lo: Vec2, hi: Vec2, board: Vec2) {
        let span = (hi - lo).max(Vec2::splat(1e-3));
        let reach = span.length();
        let margin = reach * 0.04;
        for m in &self.list {
            let (p, at) = (lo + span * m.at, m.at);
            let outside = (-p).max(p - board).max_element();
            let edge = at.min(Vec2::ONE - at).min_element() * 12.0;
            let fade = smooth(outside / margin) * smooth(edge);
            let tw = 0.55 + 0.45 * (self.time * m.twinkle + m.phase).sin();
            let alpha = 0.16 * tw * fade;
            if alpha <= 0.002 {
                continue;
            }
            // The disc faces the camera, so it leans back with the camera's
            // pitch (~0.3): lift it that much of its radius to clear the felt.
            let r = m.size * reach;
            out.extend_from_slice(&[
                p.x, p.y, m.z + 0.35 * r, r,
                1.0, 0.9, 0.76, alpha,
                0.0, 0.0, MOTE, 0.0,
            ]);
        }
    }
}

fn smooth(x: f32) -> f32 {
    let t = x.clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}
