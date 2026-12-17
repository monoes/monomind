//! Frames and sieves: two types that share a method name.

struct Sieve;

impl Sieve {
    fn shake(&self) {}
}

struct Frame;

impl Frame {
    fn lift(&self) {}

    fn shake(&self) {}
}

fn sift() {
    let p = Sieve {};
    p.shake();
    let p = Frame {};
    p.lift();
}
