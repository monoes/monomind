namespace Garden.Soil;

public class Rake
{
    /// Calls Till() of the same namespace, which it does not import.
    public static int Dig(int rows)
    {
        return Bed.Till(rows);
    }
}
