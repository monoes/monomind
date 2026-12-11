from garden import soil
from garden.plants import Tree, plant_row


def tend():
    tree = Tree("oak")
    tree.mature()
    tree.grow(2)
    plant_row(3, tend)
    soil.rake(2)
    water = lambda: 1
    water()
