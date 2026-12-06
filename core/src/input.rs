//! Pointer bookkeeping, kept apart from WebGL so it runs under `cargo test`.
//! One pointer may hold a piece; every other pointer drives the camera
//! (one pans, two pinch), so a second finger can move the view mid-drag.

use glam::Vec2;

/// What a pointer move asks the game to do.
#[derive(Debug, PartialEq)]
pub enum Move {
    None,
    /// The holding pointer moved: the piece follows it.
    Drag(Vec2),
    /// Pan so the ground under `from` ends up under `to`.
    Pan { from: Vec2, to: Vec2 },
    /// Zoom by `zoom` (distance factor), then pan the old midpoint to the new.
    Pinch { zoom: f32, from: Vec2, to: Vec2 },
}

#[derive(Default)]
pub struct Gestures {
    ptrs: Vec<(i32, Vec2)>,
    held: Option<i32>,
    /// Span and midpoint of the two pinching pointers at the last move.
    pinch: Option<(f32, Vec2)>,
}

impl Gestures {
    /// Records a new pointer; true when it is the only one down, so it may
    /// pick up a piece (call `hold` if it did).
    pub fn down(&mut self, id: i32, p: Vec2) -> bool {
        if self.held == Some(id) {
            // The holding pointer went down again (its up went missing): it
            // keeps the piece, which an `up` will still drop.
            if let Some(slot) = self.ptrs.iter_mut().find(|q| q.0 == id) {
                slot.1 = p;
            }
            return false;
        }
        self.ptrs.retain(|q| q.0 != id);
        self.ptrs.push((id, p));
        self.rebase();
        self.ptrs.len() == 1
    }

    pub fn hold(&mut self, id: i32) {
        self.held = Some(id);
        self.rebase();
    }

    pub fn moved(&mut self, id: i32, p: Vec2) -> Move {
        let Some(slot) = self.ptrs.iter_mut().find(|q| q.0 == id) else { return Move::None };
        let prev = std::mem::replace(&mut slot.1, p);
        if self.held == Some(id) {
            return Move::Drag(p);
        }
        let cam: Vec<Vec2> = self.camera_ptrs().take(2).map(|q| q.1).collect();
        match (cam.as_slice(), self.pinch) {
            ([a, b], Some((span, mid))) => {
                let (nspan, nmid) = span_mid(*a, *b);
                self.pinch = Some((nspan, nmid));
                Move::Pinch { zoom: span / nspan, from: mid, to: nmid }
            }
            ([_], _) => Move::Pan { from: prev, to: p },
            _ => Move::None,
        }
    }

    /// Forgets a pointer; true if it was holding the piece (drop it now).
    pub fn up(&mut self, id: i32) -> bool {
        self.ptrs.retain(|q| q.0 != id);
        let was_held = self.held == Some(id);
        if was_held {
            self.held = None;
        }
        self.rebase();
        was_held
    }

    /// Screen position of the holding pointer, if a piece is held.
    pub fn held_at(&self) -> Option<Vec2> {
        let h = self.held?;
        self.ptrs.iter().find(|q| q.0 == h).map(|q| q.1)
    }

    pub fn holding(&self) -> bool {
        self.held.is_some()
    }

    pub fn clear(&mut self) {
        *self = Gestures::default();
    }

    fn camera_ptrs(&self) -> impl Iterator<Item = &(i32, Vec2)> {
        self.ptrs.iter().filter(move |q| Some(q.0) != self.held)
    }

    /// Restart the pinch from where the fingers are now, so a finger landing
    /// or lifting never makes the view jump.
    fn rebase(&mut self) {
        let cam: Vec<Vec2> = self.camera_ptrs().take(2).map(|q| q.1).collect();
        self.pinch = match cam.as_slice() {
            [a, b] => Some(span_mid(*a, *b)),
            _ => None,
        };
    }
}

fn span_mid(a: Vec2, b: Vec2) -> (f32, Vec2) {
    ((a - b).length().max(1.0), (a + b) * 0.5)
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: Vec2 = Vec2::new(100.0, 100.0);
    const B: Vec2 = Vec2::new(300.0, 300.0);
    const C: Vec2 = Vec2::new(500.0, 300.0);

    #[test]
    fn second_finger_pans_while_the_first_holds() {
        let mut g = Gestures::default();
        assert!(g.down(1, A));
        g.hold(1);
        assert!(!g.down(2, B), "a second finger never picks");
        assert_eq!(g.moved(2, B + Vec2::X * 10.0), Move::Pan { from: B, to: B + Vec2::X * 10.0 });
        assert_eq!(g.held_at(), Some(A));
        assert_eq!(g.moved(1, A + Vec2::Y), Move::Drag(A + Vec2::Y));
    }

    #[test]
    fn two_extra_fingers_pinch_during_a_drag() {
        let mut g = Gestures::default();
        g.down(1, A);
        g.hold(1);
        g.down(2, B);
        g.down(3, C);
        match g.moved(3, C + Vec2::X * 200.0) {
            Move::Pinch { zoom, from, .. } => {
                assert!(zoom < 1.0, "spreading fingers zooms in");
                assert_eq!(from, (B + C) * 0.5);
            }
            m => panic!("expected pinch, got {m:?}"),
        }
    }

    #[test]
    fn lifting_either_finger_leaves_a_clean_state() {
        // Pan finger first: the drag goes on.
        let mut g = Gestures::default();
        g.down(1, A);
        g.hold(1);
        g.down(2, B);
        assert!(!g.up(2));
        assert!(g.holding());
        assert_eq!(g.moved(1, B), Move::Drag(B));
        assert!(g.up(1));
        assert!(!g.holding());
        assert!(g.down(5, A), "next single finger may pick again");

        // Drag finger first: the piece drops, the other finger pans on, no jump.
        let mut g = Gestures::default();
        g.down(1, A);
        g.hold(1);
        g.down(2, B);
        assert!(g.up(1));
        assert_eq!(g.moved(2, B + Vec2::Y), Move::Pan { from: B, to: B + Vec2::Y });
        assert!(!g.up(2));
        assert!(g.down(7, C));
    }

    #[test]
    fn a_repeat_down_from_the_holding_pointer_keeps_the_hold() {
        let mut g = Gestures::default();
        assert!(g.down(1, A));
        g.hold(1);
        assert!(!g.down(1, B), "no second pick while the piece is held");
        assert!(g.holding());
        assert_eq!(g.held_at(), Some(B));
        assert!(g.up(1), "the up still drops the piece");
        assert!(!g.holding());
    }

    #[test]
    fn pinch_rebases_when_a_finger_leaves() {
        let mut g = Gestures::default();
        g.down(1, A);
        g.down(2, B);
        assert!(matches!(g.moved(2, B + Vec2::X), Move::Pinch { .. }));
        g.up(1);
        assert_eq!(g.moved(2, B), Move::Pan { from: B + Vec2::X, to: B });
        g.down(3, C);
        // The new pair starts from where it is: zero zoom on the first move.
        match g.moved(3, C) {
            Move::Pinch { zoom, from, to } => {
                assert!((zoom - 1.0).abs() < 1e-6 && from == to);
            }
            m => panic!("expected pinch, got {m:?}"),
        }
    }
}
