extends RefCounted

const CELL := 10 / 4
const SALT := 0x1E3779B97F4A7C15 >> 1
enum { NONE, FIRST = 5, SECOND, THIRD = FIRST * 2, FOURTH }
enum State { IDLE, RUN = 10, JUMP }

var untyped = 7
var typed: int = 3.9

func hash_cell(x: int, y: int) -> int:
	var h := x * 374761393 + y * 668265263
	h = (h ^ (h >> 13)) * 1274126177
	return h ^ (h >> 16)

func lcg(seed_value: int, n: int) -> Array[int]:
	var state := seed_value
	var out: Array[int] = []
	for i in n:
		state = (state * 1103515245 + 12345) & 0x7fffffff
		out.append(state % 100)
	return out

func wide(n: int) -> int:
	var state := 1
	for i in n:
		state = state * 6364136223846793005 + 1442695040888963407
	return state

func fnv(text: String) -> int:
	var h := 2166136261
	for c in text:
		h = (h ^ c.unicode_at(0)) * 16777619 & 0xffffffff
	return h

func run(t) -> void:
	t.check("7 / 2", 7 / 2)
	t.check("-7 / 2", -7 / 2)
	t.check("-7 % 3", -7 % 3)
	t.check("7 % -3", 7 % -3)
	t.check("posmod", posmod(-7, 3))
	t.check("const division", CELL)
	t.check("untyped int", untyped / 2)
	t.check("float into int", typed)
	var n := 10
	n -= 2.5
	t.check("int variable minus float", n)
	n /= 3
	t.check("compound division", n)
	n *= -1
	n -= 4
	t.check("negative", n)
	t.check("negate zero", -(n - n))
	t.check("power", 3 ** 5)
	t.check("power left", 2 ** 3 ** 2)
	t.check("negative power", -2 ** 2)
	t.check("bits", [5 & 3, 5 | 3, 5 ^ 3, ~5, 1 << 40, 17 >> 2, 0xff00 >> 4])
	t.check("bits above 32", [0xffffffff & 0xff00ff00, 1 << 62, (1 << 40) | 1, 0x1234567890 ^ 0xff])
	t.check("salt", SALT)
	t.check("overflow", 9223372036854775807 + 1)
	t.check("hash", [hash_cell(0, 0), hash_cell(1, 2), hash_cell(-5, 9), hash_cell(1000, -3000)])
	t.check("lcg", lcg(42, 12))
	t.check("lcg 64 bit", [wide(1), wide(2), wide(3), wide(50)])
	t.check("fnv", [fnv(""), fnv("a"), fnv("Middenwaard"), fnv("tile_12_-4")])
	t.check("enum", [NONE, FIRST, SECOND, THIRD, FOURTH, State.IDLE, State.JUMP])
	t.check("enum names", [State.keys(), State.values(), State.size(), State.find_key(10)])
	t.check("int()", [int(3.99), int(-3.99), int("42"), int("-17abc"), int(true), int("1.9")])
	t.check("min max", [min(3, 1, 2), max(3, 9, 2), clamp(15, 0, 10), mini(4, 2), maxi(4, 2), clampi(-3, 0, 10), absi(-4), abs(-4), signi(-9), sign(3)])
	t.check("max mixes", [max(3, 2.5), max(2, 2.5), min(1, 1.5)])
	t.check("wrap", [wrapi(12, 0, 10), wrapi(-1, 0, 10), wrapi(7, 5, 9), snappedi(17.0, 5), floori(-2.5), ceili(-2.5), roundi(-2.5), roundi(2.5)])
	t.check("compare", [1 == 1.0, 2 < 2.5, 3 != 3.0, 5 in [1, 5], 4 not in [1, 5]])
	var total := 0
	for i in range(10, 0, -3):
		total = total * 10 + i
	t.check("range down", total)
	var seen := []
	for i in range(6):
		i += 1
		seen.append(i)
	t.check("loop variable changed", seen)
	var limit := 3
	var rounds := 0
	for i in range(limit):
		limit += 1
		rounds += 1
	t.check("bounds read once", rounds)
	t.check("nearest_po2", [nearest_po2(100), nearest_po2(64), nearest_po2(1)])
