package main

import "example.com/garden/plants"

func main() { plants.Row(2, tend) }

func tend() { _ = water() }

func water() int { return 1 }
