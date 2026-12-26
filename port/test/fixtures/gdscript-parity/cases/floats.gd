extends RefCounted

func run(t) -> void:
	t.check("division", [7.0 / 2, 7 / 2.0, 1.0 / 3])
	t.check("fmod", [fmod(7.5, 2), fmod(-7.5, 2), fposmod(-7.5, 2), fposmod(7.5, -2)])
	t.check("round", [round(2.5), round(-2.5), round(0.49999999999999994), floor(-0.5), ceil(-0.5), snapped(7.3, 0.5), snapped(-7.3, 0.25), snapped(3, 2)])
	t.check("lerp", [lerp(2.0, 10.0, 0.25), lerp(0, 10, 0.5), lerp(1.0, 2.0, 3.0), lerpf(5, 1, 0.1), inverse_lerp(2.0, 10.0, 4.0), remap(5.0, 0.0, 10.0, -1.0, 1.0)])
	t.check("move_toward", [move_toward(1.0, 5.0, 1.5), move_toward(5.0, 1.0, 10.0), move_toward(0.0, -3.0, 0.7)])
	t.check("angles", [deg_to_rad(90), rad_to_deg(PI), lerp_angle(deg_to_rad(350), deg_to_rad(10), 0.5), angle_difference(0.1, TAU - 0.1), rotate_toward(0.0, 3.0, 0.5), rotate_toward(0.0, -2.0, 5.0)])
	t.check("smoothstep", [smoothstep(0.0, 1.0, 0.3), smoothstep(5.0, 1.0, 2.0), smoothstep(0.0, 1.0, 7.0), smoothstep(2.0, 2.0, 2.0)])
	t.check("wrapf", [wrapf(12.5, 0.0, 10.0), wrapf(-0.5, 0.0, 10.0), wrapf(PI * 3, -PI, PI), pingpong(7.5, 5.0), pingpong(-1.0, 3.0)])
	t.check("ease", [ease(0.3, 2.0), ease(0.3, 0.4), ease(0.3, -2.0), ease(0.8, -2.0), ease(1.5, 2.0)])
	t.check("db", [db_to_linear(-6.0), linear_to_db(0.5)])
	t.check("sqrt pow", [sqrt(2.0), pow(2, 10), pow(2.0, 0.5), 2.0 ** 3, 2 ** 0.5])
	t.check("trig", [sin(1.0), cos(1.0), tan(1.0), asin(0.5), acos(0.5), atan(2.0), atan2(1.0, -2.0), exp(1.5), log(10.0)])
	t.check("clamped trig", [asin(1.5), acos(-2.0)])
	t.check("approx", [is_equal_approx(0.1 + 0.2, 0.3), 0.1 + 0.2 == 0.3, is_zero_approx(0.000001), is_nan(NAN), is_inf(INF), is_finite(1.0)])
	t.check("sign", [sign(-2.5), signf(0.0), absf(-1.5), minf(1, 2), maxf(1, 2.5), clampf(5, 0, 1)])
	t.check("text", [str(5.0), str(0.1 + 0.2), str(1.0 / 3.0), str(1234567.891), str(-0.5), str(1e10), str(123456789.123456789), str(1e-7), str(100.25), str(INF), str(-INF)])
	t.check("text large", [str(1e15), str(2.5e17), str(0.00001234)])
	var x := 5
	var y: float = x
	t.check("int into float", y / 2)
	var weak = 5
	weak = 2.5
	t.check("untyped becomes float", weak * 2)
	var hp = 10
	hp -= 1
	t.check("untyped stays int", hp / 2)
	var speed := 3.0
	speed += 2
	speed *= 1.5
	speed /= 2
	t.check("compound", speed)
	t.check("ternary", 1.5 if speed > 3 else 2)
	t.check("precedence", [2 + 3 * 4 - 6 / 4.0, -2.0 ** 2, (1 + 2) * 3.5, 10 - 4 - 3, 2.0 * (3 - (4 - 5))])
