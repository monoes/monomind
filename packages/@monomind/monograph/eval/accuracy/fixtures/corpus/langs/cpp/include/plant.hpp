#pragma once
#include "soil.hpp"

class Plant {
 public:
  int sprout() { return grow(1); }

 protected:
  int grow(int days) { return days; }
};

class Tree : public Plant {
 public:
  int mature();
  int water(Bed& other);

 private:
  Bed bed;
};
