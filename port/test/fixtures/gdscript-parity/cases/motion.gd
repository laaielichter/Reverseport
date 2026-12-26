extends Node3D
## A vehicle, a turret on it and a chase camera, driven by input over time. Compared after every frame.

@export var acceleration := 12.0
@export var top_speed := 30.0
@export_range(0, 5) var turn_rate := 1.8
@export var drag := 0.6

var t
var velocity := Vector3.ZERO
var heading := 0.0
var fuel := 100
var frame := 0
var turret: Node3D
var camera: Node3D

func _ready() -> void:
	position = Vector3(3, 0, -2)
	scale = Vector3(1, 1, 1) * 1.5
	turret = Node3D.new()
	turret.position = Vector3(0, 1.2, 0.3)
	add_child(turret)
	camera = Node3D.new()
	camera.top_level = true
	add_child(camera)

func _physics_process(delta: float) -> void:
	frame += 1
	match frame:
		2: Input.action_press("up")
		8: Input.action_press("left", 0.6)
		20: Input.action_release("left")
		24: Input.action_press("right")
		30: Input.action_release("up")
	var steer := Input.get_axis("left", "right")
	var move := Input.get_vector("left", "right", "up", "down")
	heading -= steer * turn_rate * delta
	rotation.y = heading
	var forward := -global_transform.basis.z.normalized()
	if Input.is_action_pressed("up") and fuel > 0:
		velocity += forward * acceleration * delta
		fuel -= 1
	velocity = velocity.limit_length(top_speed)
	velocity -= velocity * drag * delta
	velocity.y = move_toward(velocity.y, -9.8, 9.8 * delta)
	position += velocity * delta
	if position.y < 0:
		position.y = 0
		velocity.y = 0
	turret.rotate_y(0.05)
	turret.rotation.x = sin(frame * 0.1) * 0.3
	camera.global_position = camera.global_position.lerp(global_position + Vector3(0, 4, 8), 1.0 - exp(-5.0 * delta))
	camera.look_at(global_position + Vector3.UP)
	t.check("frame %d" % frame, [position, velocity, rotation, move, steer, fuel])
	t.check("turret %d" % frame, [turret.global_transform, turret.rotation, turret.scale])
	t.check("camera %d" % frame, camera.global_transform)
	if frame == 40 or frame == 12:
		t.check("just", [Input.is_action_just_pressed("left"), to_local(Vector3.ZERO), to_global(Vector3.ONE), turret.global_position, turret.quaternion, turret.global_rotation, rotation_degrees])

func _process(_delta: float) -> void:
	if frame == 8 or frame == 9:
		t.check("just pressed in process", [Input.is_action_just_pressed("left"), Input.is_action_pressed("left")])

func _exit_tree() -> void:
	Input.action_release("right")
