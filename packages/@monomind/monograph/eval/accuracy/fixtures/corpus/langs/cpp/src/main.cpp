#include "../include/plant.hpp"

static int tend() {
  Tree tree;
  Bed bed;
  return tree.mature() + tree.water(bed);
}

int main() { return tend(); }
