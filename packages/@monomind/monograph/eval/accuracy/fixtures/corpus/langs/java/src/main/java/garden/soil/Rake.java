package garden.soil;

public class Rake {
    /** Calls till() of the same package, which it does not import. */
    public static int rake(int rows) {
        return Bed.till(rows);
    }
}
