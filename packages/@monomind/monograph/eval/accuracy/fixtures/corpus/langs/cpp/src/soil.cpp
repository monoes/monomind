#include "../include/soil.hpp"

int Bed::moisten(int litres) { return absorb(litres); }

int Bed::absorb(int litres) { return litres * depth; }

int Bed::till(int rows) { return rows + 1; }

namespace tools {
int rake(int rows) { return Bed::till(rows); }
}  // namespace tools
