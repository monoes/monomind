from .soil import Soil, till


class Plant:
    def __init__(self, kind):
        self.kind = kind

    def sprout(self):
        return self.grow(1)

    def grow(self, days):
        return days


class Tree(Plant):
    def mature(self):
        return self.sprout()


def plant_row(count, callback):
    bed = Soil()
    bed.moisten(count)
    Soil().absorb(count)
    till(count)
    callback()
    items = []
    items.append(count)
    print("till(3)")
    return [Plant(kind) for kind in range(count)]
