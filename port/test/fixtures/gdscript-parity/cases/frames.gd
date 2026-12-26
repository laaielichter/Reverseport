extends Node3D
## The life of nodes over 40 frames: order of callbacks, timers, deferred calls, removal and await.

var t
var ticks := 0
var physics_ticks := 0

class Part extends Node3D:
	var t
	var frame := 0

	func _init(p_t = null, p_name := "Part") -> void:
		t = p_t
		name = p_name

	func _enter_tree() -> void:
		t.check(name, "enter")

	func _ready() -> void:
		t.check(name, "ready")

	func _exit_tree() -> void:
		t.check(name, "exit")

	func _process(_delta: float) -> void:
		frame += 1
		if frame <= 2:
			t.check(name, "process %d" % frame)

	func _physics_process(_delta: float) -> void:
		if frame <= 1:
			t.check(name, "physics after %d" % frame)

@onready var first: Part = $First

func _enter_tree() -> void:
	t.check("case", "enter")
	var a := Part.new(t, "First")
	a.add_child(Part.new(t, "Child"))
	add_child(a)
	add_child(Part.new(t, "Second"))

func _ready() -> void:
	t.check("case", ["ready", first.name, get_child_count(), first.get_index(), $First/Child.name, get_node("Second").get_index()])
	$Second.process_priority = -1
	var late := Part.new(t, "Late")
	add_child(late)
	t.check("case", "after late")
	add_to_group("cases")
	first.add_to_group("parts")
	late.add_to_group("parts")
	var timer := Timer.new()
	timer.wait_time = 0.1
	timer.timeout.connect(_on_timer)
	add_child(timer)
	timer.start()
	mark.call_deferred("deferred")
	call_deferred("mark", "deferred by name")
	mark("direct")
	story()

func mark(what: String) -> void:
	t.check("mark", what)

func _on_timer() -> void:
	t.check("timer", [ticks, physics_ticks])

func story() -> void:
	t.check("story", "start")
	await get_tree().process_frame
	t.check("story", ["next frame", ticks])
	await get_tree().create_timer(0.25).timeout
	t.check("story", ["timer", ticks, physics_ticks])
	await get_tree().physics_frame
	t.check("story", ["physics", ticks, physics_ticks])
	$Late.queue_free()
	t.check("story", [$Late.is_queued_for_deletion(), has_node("Late")])
	await get_tree().process_frame
	t.check("story", [has_node("Late"), get_tree().get_nodes_in_group("parts").size()])

func _process(delta: float) -> void:
	ticks += 1
	if ticks == 1:
		t.check("delta", delta)
	if ticks == 5:
		Score.changed.connect(func(v): t.check("score", v))
		Score.add(15)
	if ticks == 6:
		first.reparent($Second)
		t.check("reparent", [first.get_parent().name, $Second/First/Child.name, get_child_count()])
	if ticks == 8:
		remove_child($Second)
		t.check("removed", get_child_count())

func _physics_process(_delta: float) -> void:
	physics_ticks += 1
