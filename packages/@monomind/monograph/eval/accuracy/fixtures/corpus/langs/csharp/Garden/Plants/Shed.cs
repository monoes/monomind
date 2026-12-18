using System.Collections.Generic;

namespace Garden.Plants;

public class Shed
{
    private class Sieve
    {
        public void Shake() { }
    }

    private class Frame
    {
        public void Lift() { }

        public void Shake() { }
    }

    public void Sift(List<Sieve> sieves, List<Frame> frames)
    {
        foreach (Sieve p in sieves)
        {
            p.Shake();
        }
        foreach (Frame p in frames)
        {
            p.Lift();
        }
    }
}
