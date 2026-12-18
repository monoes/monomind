/* Its own static grow(): plants.c's is another function. */
static int grow(int days) { return days + 1; }

int weed(void) { return grow(2); }
