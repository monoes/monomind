#pragma once

class Bed {
 public:
  int moisten(int litres);
  int drain() { return 0; }
  static int till(int rows);

 private:
  int absorb(int litres);
  int depth = 0;
};

/* A moisten() of another class: a call on a Bed must not reach it. */
class Pond {
 public:
  int moisten(int litres) { return litres; }
};

namespace tools {
int rake(int rows);
}
