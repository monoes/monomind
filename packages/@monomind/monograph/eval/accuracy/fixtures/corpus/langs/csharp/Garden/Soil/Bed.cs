namespace Garden.Soil;

public class Bed
{
    private int depth;

    public int Moisten(int litres)
    {
        return Absorb(litres);
    }

    private int Absorb(int litres)
    {
        return litres * depth;
    }

    public int Drain()
    {
        return 0;
    }

    public static int Till(int rows)
    {
        return rows + 1;
    }
}
