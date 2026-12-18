using System;
using System.Collections.Generic;
using Garden.Soil;
using static Garden.Soil.Rake;

namespace Garden.Plants;

public class Tree : Plant
{
    private readonly Bed bed;

    public Tree()
    {
        this.bed = new Bed();
    }

    public int Mature()
    {
        return Sprout() + base.Grow(2);
    }

    public int Water(Bed other)
    {
        bed.Moisten(1);
        other.Moisten(2);
        new Bed().Drain();
        var names = new List<string>();
        names.Add("Mature()");
        Func<int> later = () => Dig(3);
        later();
        Console.WriteLine("Sprout()");
        return Bed.Till(4);
    }
}
