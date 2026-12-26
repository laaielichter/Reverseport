extends RefCounted
## A small generated world, the way games build one in code: seeded, with a grid, roads and buildings.

const SIZE := 24
const TILE := 4.0

enum Tile { GRASS, ROAD, HOUSE, WATER }

class Building:
	var origin: Vector3
	var floors: int
	var turned: float

	func _init(p_origin: Vector3, p_floors: int, p_turned: float) -> void:
		origin = p_origin
		floors = p_floors
		turned = p_turned

	func height() -> float:
		return floors * 2.8 + 0.4

var rng := RandomNumberGenerator.new()
var tiles := {}
var buildings: Array[Building] = []

func noise(x: int, y: int) -> float:
	var n := (x * 1619 + y * 31337 + 1013) & 0x7fffffff
	n = (n >> 13) ^ n
	return 1.0 - ((n * (n * n * 60493 + 19990303) + 1376312589) & 0x7fffffff) / 1073741824.0

func terrain(p: Vector3) -> float:
	var total := 0.0
	var amplitude := 1.0
	for octave in 3:
		total += noise(int(p.x * (octave + 1)), int(p.z * (octave + 1))) * amplitude
		amplitude *= 0.5
	return total

func build(world_seed: int) -> void:
	rng.seed = world_seed
	for x in SIZE:
		for y in SIZE:
			var at := Vector2i(x, y)
			if x % 6 == 0 or y % 6 == 0:
				tiles[at] = Tile.ROAD
			elif noise(x, y) < -0.55:
				tiles[at] = Tile.WATER
			else:
				tiles[at] = Tile.GRASS
	for at in tiles:
		if tiles[at] != Tile.GRASS or rng.randf() > 0.35:
			continue
		var near_road := false
		for side in [Vector2i.LEFT, Vector2i.RIGHT, Vector2i.UP, Vector2i.DOWN]:
			if tiles.get(at + side, Tile.WATER) == Tile.ROAD:
				near_road = true
				break
		if not near_road:
			continue
		var origin := Vector3(at.x * TILE, 0, at.y * TILE)
		origin.y = terrain(origin)
		buildings.append(Building.new(origin, rng.randi_range(1, 9), deg_to_rad(90 * rng.randi_range(0, 3))))
		tiles[at] = Tile.HOUSE

func run(t) -> void:
	build(20261226)
	var counts := {}
	for kind in tiles.values():
		counts[kind] = counts.get(kind, 0) + 1
	t.check("tiles", counts)
	t.check("buildings", buildings.size())
	t.check("placements", buildings.map(func(b): return [b.origin, b.floors, b.turned, b.height()]))
	buildings.sort_custom(func(a, b): return a.floors > b.floors)
	t.check("sorted", buildings.map(func(b): return b.origin))
