class_name Crate
extends Node3D

@export var spin := 1.0
@export_range(1, 100) var lifetime := 10

var velocity := Vector3.ZERO

func _enter_tree() -> void:
	add_to_group("crates")

func _process(delta: float) -> void:
	velocity += Vector3.DOWN * 9.8 * delta
	position += velocity * delta
	rotate_object_local(Vector3(1, 1, 0).normalized(), spin * delta)
	lifetime -= 1
	if lifetime <= 0:
		queue_free()
