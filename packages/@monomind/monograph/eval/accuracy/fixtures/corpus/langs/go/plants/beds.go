// Frames and sieves: two types that share a method name.
package plants

type Sieve struct{}

func (s Sieve) Shake() {}

type Frame struct{}

func (f Frame) Lift() {}

func (f Frame) Shake() {}

func sift() {
	{
		p := Sieve{}
		p.Shake()
	}
	{
		p := Frame{}
		p.Lift()
	}
}
