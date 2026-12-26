extends RefCounted

signal hit(amount: int, who: String)
signal done

const LIMIT := BASE * 2
const BASE := 21

class Slot:
	var item: String
	var amount := 1
	static var made := 0

	func _init(p_item: String, p_amount := 1) -> void:
		item = p_item
		amount = p_amount
		made += 1

	func describe() -> String:
		return "%s x%d" % [item, amount]

class BigSlot extends Slot:
	var log: Array = []

	func _init(p_item: String) -> void:
		super(p_item, 100)
		log.append("big")

	func describe() -> String:
		return "big " + super.describe()

var log := []
var health := 10:
	set(value):
		log.append("set %d" % value)
		health = clampi(value, 0, 100)
	get:
		return health
var speed := 2.0: set = set_speed
var position := Vector3.ZERO:
	set(v):
		log.append("moved")
		position = v

func set_speed(v: float) -> void:
	speed = v * 2

func on_hit(amount: int, who: String) -> void:
	log.append("%s %d" % [who, amount])

func kind(v: Variant) -> String:
	match v:
		1, 2:
			return "small"
		"x":
			return "text"
		[1, var second, ..]:
			return "list %s" % str(second)
		{ "type": "car", "wheels": var n }:
			return "car %s" % str(n)
		var other when other is int and other > 100:
			return "large"
		null:
			return "nothing"
		_:
			return "other"

func count_up(n: int) -> int:
	var total := 0
	for i in 100:
		match i % 4:
			0:
				continue
			3:
				if i > n:
					break
		total += i
	return total

func fib(n: int) -> int:
	return n if n < 2 else fib(n - 1) + fib(n - 2)

func with_default(a: int, b := 5, c: Vector3 = Vector3.ONE) -> float:
	return a + b + c.x

static func twice(x: float) -> float:
	return x * 2

func wait_for_hit() -> void:
	log.append("waiting")
	var args = await hit
	log.append("resumed with %d" % args[0])
	await done
	log.append("finished")

func slow(x: int) -> int:
	await done
	return x * 2

func use_slow() -> void:
	var v: int = await slow(21)
	log.append("slow gave %d" % v)

func run(t) -> void:
	t.check("constants", [LIMIT, BASE])
	var s := Slot.new("wood")
	var g := BigSlot.new("gold")
	t.check("classes", [s.describe(), g.describe(), g is Slot, s is BigSlot, Slot.made, g.log])
	health = 500
	health -= 30
	self.health += 1
	t.check("setter", [health, log.duplicate()])
	log.clear()
	speed = 3
	t.check("setter by name", speed)
	position.y = 4
	position += Vector3.RIGHT
	t.check("setter on a component", [position, log.duplicate()])
	log.clear()
	t.check("match", [kind(1), kind("x"), kind([1, 9, 3]), kind({ "type": "car", "wheels": 4 }), kind(500), kind(50), kind(null), kind([2])])
	t.check("break and continue in match", count_up(20))
	t.check("recursion", fib(15))
	t.check("defaults", [with_default(1), with_default(1, 2), with_default(1, 2, Vector3(9, 0, 0)), twice(4)])

	var x := 1
	var read := func(): return x
	x = 2
	t.check("a lambda keeps what it saw", [read.call(), x])
	var counter := 0
	var bump := func():
		counter += 1
		return counter
	t.check("a lambda has its own copy", [bump.call(), bump.call(), counter])
	var fns := []
	for i in 3:
		fns.append(func(): return i * 10)
	t.check("loop variable in a lambda", fns.map(func(f): return f.call()))
	var add := func(a: int, b: int) -> int: return a + b
	t.check("bind", [add.bind(10).call(1), add.call(2, 3), add.callv([4, 5])])
	t.check("bind order", (func(a, b, c): return [a, b, c]).bind(3).bind(2).call(1))

	hit.connect(on_hit)
	hit.connect(func(amount, _who): log.append(amount * 2), CONNECT_ONE_SHOT)
	hit.emit(5, "a")
	hit.emit(6, "b")
	t.check("signals", log.duplicate())
	t.check("connected", [hit.is_connected(on_hit), done.has_connections()])
	hit.disconnect(on_hit)
	log.clear()
	wait_for_hit()
	log.append("after start")
	hit.emit(7, "c")
	log.append("after hit")
	use_slow()
	done.emit()
	log.append("after done")
	t.check("await continues inside emit", log.duplicate())
	emit_signal("hit", 1, "d")
	call("on_hit", 8, "called")
	t.check("by name", [log.back(), has_method("on_hit"), has_method("nope"), get("speed")])

	var i := 0
	while true:
		i += 1
		if i == 3: continue
		if i > 6: break
	t.check("while", i)
	var calls := []
	var no := func(): calls.append("evaluated"); return false
	t.check("short circuit", [false and no.call(), true or no.call(), calls])
	var maybe: Slot = null
	t.check("null", [maybe == null, maybe != null, not maybe, s != null])
	t.check("as", [(s as BigSlot) == null, (g as Slot).item, 3.7 as int])
	var untyped = Vector3(1, 2, 3)
	untyped.x = 5
	untyped.y += 1
	t.check("untyped vector", untyped)
	var pair := [Vector3.ZERO, Vector3.ONE]
	pair[1].z = 8
	t.check("vector in an array", pair)
