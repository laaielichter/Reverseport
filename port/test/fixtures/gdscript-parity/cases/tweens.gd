extends Node3D
## Every transition and ease, sequences, parallel steps, loops, relative values, callbacks and stopping.

var t
var ticks := 0
var number := 1.0
var whole := 0
var tint := Color(1, 0, 0)
var moved := Vector3.ZERO
var called := []
var curves: Array[Node3D] = []
var sequence: Tween
var looped: Tween
var stopped: Tween

func _ready() -> void:
	for trans in 12:
		for ease_type in 4:
			var n := Node3D.new()
			add_child(n)
			curves.append(n)
			var tw := create_tween()
			tw.tween_property(n, "position", Vector3(1, -2, 0.5), 0.5).set_trans(trans).set_ease(ease_type)
	sequence = create_tween()
	sequence.set_trans(Tween.TRANS_SINE).set_ease(Tween.EASE_OUT)
	sequence.tween_property(self, "number", 5.0, 0.1)
	sequence.tween_interval(0.05)
	sequence.tween_callback(func(): called.append("after interval"))
	sequence.tween_property(self, "position:y", 3.0, 0.15).from(1.0)
	sequence.parallel().tween_property(self, "rotation:x", 1.0, 0.1).set_delay(0.03)
	sequence.parallel().tween_property(self, "tint", Color(0, 1, 0.5, 0.2), 0.12)
	sequence.tween_method(on_value, 0.0, 10.0, 0.1)
	sequence.tween_callback(mark.bind("done")).set_delay(0.02)
	sequence.finished.connect(func(): called.append("finished"))
	sequence.step_finished.connect(func(i): called.append(i))
	looped = create_tween().set_loops(3)
	looped.tween_property(self, "moved:x", 1.0, 0.07).as_relative()
	looped.tween_property(self, "moved:z", -1.0, 0.03).as_relative()
	looped.loop_finished.connect(func(i): called.append("loop %d" % i))
	stopped = create_tween().set_parallel()
	stopped.tween_property(self, "scale", Vector3(2, 2, 2), 1.0)
	stopped.tween_property(self, "whole", 10, 0.5)
	stopped.set_speed_scale(1.5)
	story()

func on_value(v: float) -> void:
	number = v

func mark(what: String) -> void:
	called.append(what)

func story() -> void:
	var tw := create_tween()
	tw.tween_interval(0.2)
	await tw.finished
	t.check("await a tween", [ticks, tw.is_valid(), tw.is_running()])
	var physics := get_tree().create_tween().bind_node(self).set_process_mode(Tween.TWEEN_PROCESS_PHYSICS)
	physics.tween_property(self, "position:x", 2.0, 0.1)
	await physics.finished
	t.check("physics tween", [ticks, position.x])

func _process(_delta: float) -> void:
	ticks += 1
	if ticks == 12:
		stopped.pause()
	if ticks == 18:
		stopped.play()
	if ticks == 25:
		stopped.kill()
		t.check("killed", [stopped.is_valid(), stopped.is_running()])
	t.check("values %d" % ticks, [number, position, rotation, tint, moved, scale, whole])
	if ticks % 6 == 0:
		t.check("curves %d" % ticks, curves.map(func(n): return n.position))
	if ticks == 39:
		t.check("called", called)
