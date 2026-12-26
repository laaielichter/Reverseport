extends RefCounted

var grid := {}

func by_weight(a: Dictionary, b: Dictionary) -> bool:
	return a.weight < b.weight

func run(t) -> void:
	var a := [3, 1, 2]
	a.append(5)
	a.push_front(0)
	a.insert(2, 9)
	t.check("build", a)
	t.check("ends", [a[0], a[-1], a.front(), a.back(), a.size()])
	t.check("find", [a.find(9), a.find(77), a.has(3), a.count(1), 2 in a])
	a.erase(9)
	a.remove_at(0)
	t.check("remove", a)
	t.check("pop", [a.pop_back(), a.pop_front(), a.pop_at(0), a])
	t.check("pop empty", [].pop_back())
	var b := [5, 3, 8, 1]
	b.sort()
	t.check("sort", b)
	b.reverse()
	t.check("reverse", b)
	var words := ["pear", "Apple", "fig", "banana"]
	words.sort()
	t.check("sort text", words)
	words.sort_custom(func(x, y): return x.length() < y.length())
	t.check("sort by length", words)
	var many := []
	for i in 60:
		many.append({ "id": i, "weight": (i * 37) % 7 })
	many.sort_custom(by_weight)
	t.check("sort order of ties", many.map(func(m): return m.id))
	var floats: Array[float] = [2.5, -1.0, 9.25]
	floats.sort()
	t.check("typed", [floats, floats.min(), floats.max()])
	t.check("slice", [b.slice(1), b.slice(1, 3), b.slice(-2), b.slice(0, 4, 2), b.slice(3, 0, -1), b.slice(1, 99)])
	t.check("functional", [b.map(func(n): return n * 2), b.filter(func(n): return n > 3), b.reduce(func(acc, n): return acc + n, 0), b.any(func(n): return n == 8), b.all(func(n): return n > 1)])
	t.check("equal", [[1, [2, 3]] == [1, [2, 3]], [1, 2] == [2, 1], { "a": [1] } == { "a": [1] }])
	var c := b
	c.append(100)
	t.check("shared", b.size())
	var d := b.duplicate()
	d.clear()
	t.check("copied", [b.size(), d.size(), d.is_empty()])
	t.check("concat", [1, 2] + [3])
	var filled := []
	filled.resize(3)
	filled.fill(7)
	t.check("fill", filled)
	var packed := PackedFloat32Array([0.1, 0.2])
	packed.append(0.3)
	t.check("packed floats", [packed[0], packed[2], packed.size()])
	var bytes := PackedByteArray([1, 300, -1])
	t.check("bytes", [bytes[0], bytes[1], bytes[2]])
	var ints := PackedInt32Array()
	ints.resize(2)
	ints[1] = 5
	t.check("packed ints", [ints[0], ints[1]])

	for x in 3:
		for y in 2:
			grid[Vector2i(x, y)] = x * 10 + y
	t.check("vector keys", [grid[Vector2i(2, 1)], grid.has(Vector2i(1, 1)), grid.has(Vector2i(9, 9)), grid.size(), Vector2i(0, 1) in grid])
	grid.erase(Vector2i(0, 0))
	t.check("keys keep their order", grid.keys())
	var stats := { "hp": 10, "name": "x", 5: [1, 2] }
	stats.hp -= 3
	stats["mp"] = 4
	stats[5].append(3)
	t.check("dictionary", stats)
	t.check("get", [stats.get("hp"), stats.get("none"), stats.get("none", 7), stats.values().size()])
	stats.merge({ "hp": 99, "new": true })
	t.check("merge", [stats.hp, stats.new])
	stats.merge({ "hp": 99 }, true)
	t.check("merge over", stats.hp)
	var order := ""
	for key in stats:
		order += str(key) + ";"
	t.check("iterate", order)
	var nested := { "pos": Vector3(1, 2, 3), "list": [Vector2(1, 1)] }
	nested.pos.y = 9
	nested.list[0].x += 4
	nested["pos"].z *= 2
	t.check("vector inside a dictionary", nested)
	t.check("truthy", [not [], not {}, not "", not 0, not 0.0, not Vector3.ZERO, not null, not [0], not "0", not Vector2.ONE])
