namespace Garden.Plants;

public class Plant
{
    public int Sprout()
    {
        return this.Grow(1);
    }

    protected int Grow(int days)
    {
        return days;
    }
}
