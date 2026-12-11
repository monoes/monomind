package garden.soil;

public class Bed {
    private int depth;

    public int moisten(int litres) {
        return absorb(litres);
    }

    private int absorb(int litres) {
        return litres * depth;
    }

    public int drain() {
        return 0;
    }

    public static int till(int rows) {
        return rows + 1;
    }
}
