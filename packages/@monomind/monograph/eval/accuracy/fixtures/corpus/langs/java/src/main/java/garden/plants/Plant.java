package garden.plants;

public class Plant {
    public int sprout() {
        return this.grow(1);
    }

    protected int grow(int days) {
        return days;
    }
}
