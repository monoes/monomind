"""Ground a garden grows in."""


class Soil:
    def moisten(self, litres):
        return self.absorb(litres)

    def absorb(self, litres):
        return litres * 2


def till(depth):
    return depth + 1


def rake(rows):
    # till(rows) is only mentioned here.
    return till(rows)
