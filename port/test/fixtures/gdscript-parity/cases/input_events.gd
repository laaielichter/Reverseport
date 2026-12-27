extends Node
## Keys, mouse and actions as events: who gets them, in which order, and what the events say.

var t
var ticks := 0

class Listener extends Node:
	var t
	var stops := false

	func _input(event: InputEvent) -> void:
		if event is InputEventKey:
			t.check(name, ["input", event.pressed, event.keycode == KEY_SPACE, event.is_action_pressed("jump"), event.is_action_released("jump"), event.is_action("jump"), event.echo])
		if stops and event is InputEventMouseButton:
			t.check(name, "stops it")
			get_viewport().set_input_as_handled()

	func _unhandled_input(event: InputEvent) -> void:
		t.check(name, ["unhandled", event.is_pressed(), event.is_echo()])

func _ready() -> void:
	for n in ["First", "Second"]:
		var l := Listener.new()
		l.name = n
		l.t = t
		add_child(l)
	$Second.stops = true

func key(code: Key, pressed: bool, echo := false) -> void:
	var e := InputEventKey.new()
	e.keycode = code
	e.physical_keycode = code
	e.pressed = pressed
	e.echo = echo
	Input.parse_input_event(e)

func button(index: MouseButton, pressed: bool) -> void:
	var e := InputEventMouseButton.new()
	e.button_index = index
	e.pressed = pressed
	e.position = Vector2(12, 34)
	Input.parse_input_event(e)

func _input(event: InputEvent) -> void:
	if event is InputEventMouseMotion:
		t.check("motion", [event.relative, event.position, event.is_action_pressed("fire")])
	elif event is InputEventMouseButton:
		t.check("button", [event.button_index, event.button_index == MOUSE_BUTTON_LEFT, event.position, event.is_action_pressed("fire")])

func _process(_delta: float) -> void:
	ticks += 1
	match ticks:
		3: key(KEY_SPACE, true)
		5: key(KEY_SPACE, true, true)
		7: key(KEY_SPACE, false)
		9: button(MOUSE_BUTTON_LEFT, true)
		11: button(MOUSE_BUTTON_LEFT, false)
		13:
			var m := InputEventMouseMotion.new()
			m.relative = Vector2(3, -4)
			m.position = Vector2(50, 60)
			Input.parse_input_event(m)
		15: key(KEY_W, true)
		17: button(MOUSE_BUTTON_RIGHT, true)
	t.check("state %d" % ticks, [Input.is_action_pressed("jump"), Input.is_action_just_pressed("jump"), Input.is_action_just_released("jump"), Input.is_action_pressed("fire"), Input.is_key_pressed(KEY_W), Input.is_physical_key_pressed(KEY_SPACE), Input.is_mouse_button_pressed(MOUSE_BUTTON_RIGHT)])
