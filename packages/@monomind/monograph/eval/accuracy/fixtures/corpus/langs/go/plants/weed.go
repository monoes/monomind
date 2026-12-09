package plants

type Weed struct{}

func (w *Weed) Sprout() int { return w.grow(0) }

func (w *Weed) grow(days int) int { return -days }
