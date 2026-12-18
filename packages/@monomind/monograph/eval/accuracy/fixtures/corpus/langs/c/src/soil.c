#include "soil.h"

static int absorb(int litres) { return litres; }

int moisten(int litres) { return absorb(litres); }

int till(int rows) { return rows + 1; }
