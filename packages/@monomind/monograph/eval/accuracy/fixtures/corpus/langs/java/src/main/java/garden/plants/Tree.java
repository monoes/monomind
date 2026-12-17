package garden.plants;

import garden.soil.Bed;
import java.util.ArrayList;
import java.util.List;

import static garden.soil.Rake.rake;

public class Tree extends Plant {
    private final Bed bed;

    public Tree() {
        this.bed = new Bed();
    }

    public int mature() {
        return sprout() + super.grow(2);
    }

    public int water(Bed other) {
        bed.moisten(1);
        other.moisten(2);
        new Bed().drain();
        List<String> names = new ArrayList<>();
        names.add("mature()");
        Runnable later = () -> rake(3);
        later.run();
        return Bed.till(4);
    }
}
