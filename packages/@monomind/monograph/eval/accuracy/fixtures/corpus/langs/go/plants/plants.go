package plants

import (
	"fmt"

	s "example.com/garden/soil"
)

type Plant struct{ kind string }

func (p *Plant) Sprout() int { return p.grow(1) }

func (p *Plant) grow(days int) int { return days }

func Row(n int, cb func()) {
	bed := &s.Bed{}
	bed.Moisten(n)
	s.Till(n)
	s.NewBed().Drain()
	cb()
	fmt.Println("Till()")
	var p Plant
	p.Sprout()
	helper := func() int { return s.Rake(n) }
	helper()
}
