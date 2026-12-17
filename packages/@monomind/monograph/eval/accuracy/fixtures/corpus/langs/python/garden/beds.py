"""Beds, and what a name in them stands for."""

from .soil import Soil

bed = Soil()


class Sieve:
    def absorb(self, litres):
        return litres


class Border:
    bed = Sieve()

    def soak(self):
        return bed.absorb(1)
