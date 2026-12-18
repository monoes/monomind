#include "plants.h"
#include "soil.h"

static int tend(void) { return sprout() + till(2); }

int main(void) {
    int (*fp)(int) = moisten;
    fp(1);
    water(fp);
    return tend();
}
