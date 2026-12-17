package soil

type Bed struct{ depth int }

func (b *Bed) Moisten(l int) int { return b.absorb(l) }

func (b *Bed) absorb(l int) int { return l * b.depth }

func Till(d int) int { return d + 1 }

func NewBed() *Bed { return &Bed{depth: 1} }

func (b *Bed) Drain() int { return 0 }
