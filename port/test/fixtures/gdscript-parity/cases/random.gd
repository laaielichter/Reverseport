extends RefCounted

func run(t) -> void:
	var rng := RandomNumberGenerator.new()
	rng.seed = 12345
	var ints := []
	for i in 8:
		ints.append(rng.randi())
	t.check("randi", ints)
	t.check("randf", [rng.randf(), rng.randf(), rng.randf()])
	t.check("ranges", [rng.randi_range(1, 6), rng.randi_range(-10, 10), rng.randi_range(5, 5), rng.randf_range(-2.5, 7.0), rng.randf_range(0, 1)])
	t.check("randfn", [rng.randfn(), rng.randfn(10.0, 2.0)])
	var saved := rng.state
	var first := rng.randi()
	rng.state = saved
	t.check("state", [saved, first == rng.randi()])
	rng.seed = -7
	t.check("negative seed", rng.randi())
	seed(99)
	t.check("global", [randi(), randf(), randi_range(0, 100), randf_range(-1.0, 1.0), randi() % 20, randfn(0.0, 1.0)])
	var deck := range(12)
	deck.shuffle()
	t.check("shuffle", deck)
	t.check("pick_random", [deck.pick_random(), deck.pick_random(), ["a", "b", "c"].pick_random()])
