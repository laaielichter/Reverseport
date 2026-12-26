class_name Crane
extends Node3D
## Turns, swings its arm and drops crates while the game runs.

signal turned(times: int)

const CRATE := preload("res://yard/crate.tscn")

@export var speed := 0.5
@export var offset := Vector3.ZERO

var angle := 0.0
var times := 0
var ticks := 0

@onready var arm: Node3D = $Arm
@onready var hook: Node3D = $Arm/Hook

func _ready() -> void:
	position += offset

func _physics_process(delta: float) -> void:
	ticks += 1
	angle += speed * delta * 10
	rotation.y = angle
	arm.rotation_degrees.x = sin(ticks * 0.2) * 20
	if angle > PI * (times + 1):
		times += 1
		turned.emit(times)
	if ticks % 8 == 0:
		drop()

func drop() -> void:
	var crate: Crate = CRATE.instantiate()
	crate.lifetime = 12 + ticks / 5
	get_parent().add_child(crate)
	crate.global_transform = hook.global_transform
	crate.global_position.y -= 0.5
