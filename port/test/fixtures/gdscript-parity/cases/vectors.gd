extends RefCounted

func run(t) -> void:
	var a := Vector3(0.1, 0.2, 0.3)
	var b := Vector3(-4, 5.5, 1.0 / 3.0)
	t.check("components are 32 bit", [a.x, a.x + a.y, a.x == 0.1])
	t.check("operators", [a + b, a - b, a * b, a / b, a * 3, 2.5 * a, a / 7, -a, a * 0.1 + b * 0.9])
	t.check("length", [a.length(), a.length_squared(), b.normalized(), Vector3.ZERO.normalized(), a.distance_to(b), a.distance_squared_to(b), a.direction_to(b)])
	t.check("products", [a.dot(b), a.cross(b), a.project(b), a.slide(b.normalized()), a.bounce(b.normalized()), a.reflect(b.normalized())])
	t.check("lerp", [a.lerp(b, 0.3), a.move_toward(b, 0.5), a.move_toward(b, 50), b.limit_length(2), a.limit_length(2)])
	t.check("angles", [a.angle_to(b), a.signed_angle_to(b, Vector3.UP), a.rotated(Vector3.UP, 0.7), a.slerp(b, 0.4)])
	t.check("round", [b.abs(), b.floor(), b.ceil(), b.round(), b.sign(), b.snapped(Vector3(0.5, 0.5, 0.5)), b.clamp(Vector3(-1, -1, -1), Vector3(1, 1, 1)), a.min(b), a.max(b), b.max_axis_index(), b.min_axis_index()])
	t.check("approx", [a.is_equal_approx(a + Vector3(0.000001, 0, 0)), a == a + Vector3(0.000001, 0, 0), a == Vector3(0.1, 0.2, 0.3), Vector3(1, 2, 3) < Vector3(1, 3, 0)])
	var c := a
	c.x = 9
	c.y += 1
	c[2] = 7
	t.check("a copy is a copy", [a, c, c[0]])
	var p := Vector2(3, 4)
	t.check("2d", [p.length(), p.normalized(), p.angle(), p.rotated(1.2), p.angle_to(Vector2(-1, 2)), p.orthogonal(), p.cross(Vector2(1, 2)), Vector2.from_angle(0.5), p.lerp(Vector2.ZERO, 0.25), p.move_toward(Vector2.ONE, 1), p.limit_length(1), p.angle_to_point(Vector2.ZERO), p.aspect()])
	t.check("integer vectors", [Vector2i(7, -7) / 2, Vector2i(7, -7) % 4, Vector3i(1, 2, 3) * 2, Vector3i(1, 2, 3) + Vector3i.ONE, Vector2i(3, 4).length(), Vector3i(-1, 5, 2).abs(), Vector2i(1, 2) * 1.5, Vector2i(Vector2(2.9, -2.9)), Vector3(Vector3i(1, 2, 3)), -Vector2i(1, 0)])
	var cell: Vector2i = Vector2(5.7, 3.2)
	t.check("into integers", cell)
	var col := Color(0.2, 0.4, 0.6)
	t.check("color", [col, col.lerp(Color.WHITE, 0.5), col.darkened(0.25), col.lightened(0.25), col.to_html(), Color("#ff8000"), Color("336699", 0.5), col * 2, col.inverted(), Color.from_hsv(0.6, 0.5, 0.8), Color.from_hsv(0.05, 1, 1), Color(col, 0.3)])
	col.a = 0.5
	t.check("color component", col)
