#include <cstdio>

#include "../include/plant.hpp"

int Tree::mature() { return sprout() + Plant::grow(2); }

int Tree::water(Bed& other) {
  bed.moisten(1);
  other.moisten(2);
  Bed().drain();
  new Bed();
  std::printf("mature()");
  return tools::rake(3) + Bed::till(4);
}
