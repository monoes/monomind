use crate::soil::Bed;

pub struct Plant {
    kind: String,
}

impl Plant {
    pub fn new(kind: &str) -> Self {
        Self { kind: kind.to_string() }
    }

    pub fn sprout(&self) -> u32 {
        self.grow(1)
    }

    pub fn wilt(&self) -> u32 {
        0
    }

    fn grow(&self, days: u32) -> u32 {
        days
    }

    pub fn water(&self, bed: &Bed) -> u32 {
        bed.moisten(2) + Self::grow(self, 1)
    }
}

pub fn grow(days: u32) -> u32 {
    days * 2
}

pub trait Grows {
    fn height(&self) -> u32;
}

impl Grows for Plant {
    fn height(&self) -> u32 {
        3
    }
}

pub fn measure<T: Grows>(item: &T) -> u32 {
    item.height()
}

fn weed() -> u32 {
    grow(1)
}
