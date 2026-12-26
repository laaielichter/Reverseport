extends SceneTree
## Records what Godot computes for every case: godot --headless --fixed-fps 60 --path . -s record.gd
## Numbers are written as their bits, so nothing is lost on the way to golden.json.

var golden := {}
var current: Array = []
var frame_cases: Array[String] = []
var frames := 0
var node: Node
var scene := false

func _initialize() -> void:
	var names := DirAccess.get_files_at("res://cases")
	for file in names:
		if not file.ends_with(".gd"):
			continue
		var script: GDScript = load("res://cases/" + file)
		var made: Object = script.new()
		if made is Node:
			made.free()
			frame_cases.append(file)
			continue
		current = []
		made.run(self)
		golden[file.get_basename()] = current
	_next()

func _next() -> void:
	if frame_cases.is_empty():
		if golden.has("yard"):
			_finish()
			return
		# The scene is not a case with checks: every place of every node is recorded, frame by frame.
		current = []
		golden["yard"] = current
		frames = 0
		node = load("res://yard/yard.tscn").instantiate()
		root.get_node("Score").value = 0
		root.add_child(node)
		current_scene = node
		scene = true
		return
	current = []
	golden[frame_cases[0].get_basename()] = current
	frames = 0
	node = load("res://cases/" + frame_cases[0]).new()
	node.t = self
	node.name = "Case"
	root.add_child(node)

func _process(_delta: float) -> bool:
	if node == null:
		return false
	frames += 1
	if scene:
		if frames <= 3 or frames % 9 == 0:
			# This runs before the nodes' own _process(); a timer that is due now fires after it.
			create_timer(0).timeout.connect(_snapshot.bind(frames))
	if frames == (90 if scene else 40):
		if scene:
			create_timer(0).timeout.connect(_finish)
			node = null
			return false
		node.free()
		node = null
		frame_cases.pop_front()
		_next()
	return false

func _snapshot(frame: int) -> void:
	var rows := []
	_places(root.get_node("Yard"), "", rows)
	current.append(["frame %d" % frame, { "array": rows }])

func _places(n: Node, path: String, rows: Array) -> void:
	if n is Node3D:
		rows.append([path, encode(n.global_transform)])
	for c in n.get_children():
		_places(c, path + "/" + ("@" if str(c.name).begins_with("@") else str(c.name)), rows)

func _finish() -> void:
	var out := FileAccess.open("res://golden.json", FileAccess.WRITE)
	out.store_string(JSON.stringify({ "godot": Engine.get_version_info().string, "cases": golden }, " ", false) + "\n")
	out.close()
	quit()

func check(label: String, value: Variant) -> void:
	current.append([label, encode(value)])

func bits(x: float) -> String:
	var b := PackedByteArray()
	b.resize(8)
	b.encode_double(0, x)
	b.reverse()
	return b.hex_encode()

func encode(v: Variant) -> Variant:
	match typeof(v):
		TYPE_NIL, TYPE_BOOL: return v
		TYPE_INT: return "i" + str(v)
		TYPE_FLOAT: return "f" + bits(v)
		TYPE_STRING, TYPE_STRING_NAME, TYPE_NODE_PATH: return "s" + str(v)
		TYPE_VECTOR2: return ["Vector2", bits(v.x), bits(v.y)]
		TYPE_VECTOR3: return ["Vector3", bits(v.x), bits(v.y), bits(v.z)]
		TYPE_VECTOR2I: return ["Vector2i", "i" + str(v.x), "i" + str(v.y)]
		TYPE_VECTOR3I: return ["Vector3i", "i" + str(v.x), "i" + str(v.y), "i" + str(v.z)]
		TYPE_COLOR: return ["Color", bits(v.r), bits(v.g), bits(v.b), bits(v.a)]
		TYPE_QUATERNION: return ["Quaternion", bits(v.x), bits(v.y), bits(v.z), bits(v.w)]
		TYPE_BASIS: return ["Basis", encode(v.x), encode(v.y), encode(v.z)]
		TYPE_TRANSFORM3D: return ["Transform3D", encode(v.basis), encode(v.origin)]
		TYPE_DICTIONARY:
			var pairs := []
			for k in v:
				pairs.append([encode(k), encode(v[k])])
			return { "dictionary": pairs }
	var items := []
	for x in v:
		items.append(encode(x))
	return { "array": items }
