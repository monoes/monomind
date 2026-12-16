package garden.plants;

import java.util.List;

public class Shed {
    static class Sieve {
        void shake() {}
    }

    static class Frame {
        void lift() {}

        void shake() {}
    }

    void sift(List<Sieve> sieves, List<Frame> frames) {
        for (Sieve p : sieves) {
            p.shake();
        }
        for (Frame p : frames) {
            p.lift();
        }
    }
}
