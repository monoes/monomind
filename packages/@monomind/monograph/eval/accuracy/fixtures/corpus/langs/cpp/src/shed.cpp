#include <vector>

struct Sieve {
  void shake() {}
};

struct Frame {
  void lift() {}
  void shake() {}
};

void sift(std::vector<Sieve>& sieves, std::vector<Frame>& frames) {
  for (Sieve& p : sieves) {
    p.shake();
  }
  for (Frame& p : frames) {
    p.lift();
  }
}
