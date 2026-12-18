#include <stdio.h>
#include "plants.h"
#include "soil.h"

static int grow(int days) { return days; }

int sprout(void) { return grow(1); }

int water(int (*cb)(int)) {
    moisten(1);
    cb(2);
    printf("sprout()");
    return level(3);
}
