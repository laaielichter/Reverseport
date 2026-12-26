extends RefCounted

func run(t) -> void:
	var axis := Vector3(1, 2, -0.5).normalized()
	var b := Basis(axis, 0.8)
	t.check("axis angle", b)
	t.check("basis", [b * Vector3(1, 2, 3), b.inverse(), b.transposed(), b.determinant(), b.get_scale(), b.get_euler(), b.scaled(Vector3(1, 2, 3)), b.orthonormalized(), b * b, b.x])
	t.check("euler", [Basis.from_euler(Vector3(0.3, -1.2, 2.0)), Basis.from_euler(Vector3(0.3, -1.2, 2.0)).get_euler(), Basis.from_euler(Vector3(PI / 2, 0.4, 0)).get_euler()])
	t.check("scaled euler", b.scaled(Vector3(2, 2, 2)).get_rotation_quaternion())
	var q := Quaternion(axis, 0.8)
	var r := Quaternion(Vector3.UP, -1.5)
	t.check("quaternion", [q, q * r, q * Vector3(1, 2, 3), q.inverse(), q.slerp(r, 0.35), q.angle_to(r), q.get_axis(), q.get_angle(), q.get_euler(), Quaternion.from_euler(Vector3(0.3, -1.2, 2.0)), Quaternion(b), Basis(q), q.length(), (q * 2).normalized()])
	var x := Transform3D(b, Vector3(10, -2, 3))
	var y := Transform3D(Basis(Vector3.RIGHT, 0.4), Vector3(0, 1, 0))
	t.check("transform", [x * y, x * Vector3(1, 1, 1), x.affine_inverse(), x.inverse(), x.affine_inverse() * (x * Vector3(4, 5, 6)), Vector3(4, 5, 6) * x])
	t.check("moves", [x.translated(Vector3.ONE), x.translated_local(Vector3.ONE), x.rotated(Vector3.UP, 1), x.rotated_local(Vector3.UP, 1), x.scaled(Vector3(2, 3, 4)), x.scaled_local(Vector3(2, 3, 4))])
	t.check("looking_at", [x.looking_at(Vector3(0, 5, -20), Vector3.UP), Basis.looking_at(Vector3(1, 0, 1)), Basis.looking_at(Vector3(0, 0, 3), Vector3.UP, true)])
	t.check("interpolate", x.interpolate_with(y, 0.3))
	t.check("basis slerp", b.slerp(Basis(Vector3.UP, 1.0), 0.6))
	var z := x
	z.origin.y = 50
	z.basis.x = Vector3(5, 0, 0)
	z.origin += Vector3.UP
	t.check("a copy is a copy", [x, z])
	var turn := Transform3D.IDENTITY
	for i in 200:
		turn = turn.rotated_local(Vector3.UP, 0.03).translated_local(Vector3(0, 0.001, -0.1))
	t.check("200 steps", turn)
