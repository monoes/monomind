mod plants;
mod soil;

use crate::plants::Plant;
use crate::soil::till as dig;

fn main() {
    let plant = Plant::new("oak");
    plant.sprout();
    Plant::new("fir").wilt();
    dig(2);
    soil::rake(3);
    let water = |n: u32| n + 1;
    water(1);
    println!("{}", tend(2));
    let rows: Vec<u32> = Vec::new();
    rows.len();
}

fn tend(n: u32) -> u32 {
    // tend(n) here is a comment.
    n
}
