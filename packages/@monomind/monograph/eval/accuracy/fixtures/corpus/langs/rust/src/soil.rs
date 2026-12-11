pub fn till(rows: u32) -> u32 {
    rows + 1
}

pub fn rake(rows: u32) -> u32 {
    till(rows)
}

pub struct Bed {
    depth: u32,
}

impl Bed {
    pub fn moisten(&self, litres: u32) -> u32 {
        self.absorb(litres)
    }

    fn absorb(&self, litres: u32) -> u32 {
        litres * self.depth
    }
}
