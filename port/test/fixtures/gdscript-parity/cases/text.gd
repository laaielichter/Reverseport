extends RefCounted

func run(t) -> void:
	var name := "Response Helicopter"
	t.check("basics", [name.length(), name.to_upper(), name.to_lower(), name.substr(3, 5), name.substr(9), name.left(4), name.right(4), name.left(-4), name.right(-4)])
	t.check("search", [name.find("el"), name.find("zz"), name.rfind("e"), name.contains("Heli"), name.begins_with("Res"), name.ends_with("x"), name.count("e"), "p" in name])
	t.check("change", [name.replace("e", "3"), "  trim me \n".strip_edges(), "a-b-c".split("-"), "a,,b".split(",", false), "a.b.c.d".split(".", true, 2), ", ".join(["x", "y"]), "ab".repeat(3), "abc".reverse()])
	t.check("pad", ["7".pad_zeros(3), "-7.5".pad_zeros(3), "3.14159".pad_decimals(2), "3".pad_decimals(2), "ab".lpad(5), "ab".rpad(5, ".")])
	t.check("numbers", ["42".to_int(), "x4y2".to_int(), "3.7".to_int(), "3.75".to_float(), "-1e3".to_float(), "12".is_valid_int(), "1.5".is_valid_int(), "1.5".is_valid_float(), "ff".hex_to_int(), "0x1F".hex_to_int()])
	t.check("affix", ["player_01".trim_prefix("player_"), "file.gd".trim_suffix(".gd"), "res://a/b/car.tscn".get_file(), "res://a/b/car.tscn".get_extension(), "res://a/b/car.tscn".get_basename()])
	t.check("capitalize", ["max_speed".capitalize(), "moveLeft".capitalize(), "level2 start".capitalize()])
	t.check("index", [name[0], name[-1], name.unicode_at(0)])
	t.check("format", ["%d" % 42, "%05d" % 42, "%+d" % 42, "%5d|" % 42, "%-5d|" % 42, "%x" % 255, "%X" % 255, "%o" % 8, "%c" % 65, "100%%" % []])
	t.check("format floats", ["%f" % 1.5, "%.2f" % 3.14159, "%8.3f|" % 2.5, "%08.2f" % -3.14159, "%.0f" % 2.6, "%d" % 3.99, "%.1f" % 7])
	t.check("format text", ["%s is %d" % ["x", 3], "%s" % 5.0, "%s" % 5, "%10s|" % "right", "%-10s|" % "left", "%s" % true, "%s %s" % [null, [1, "a"]]])
	t.check("format names", "{who} has {n}".format({ "who": "Roel", "n": 3 }))
	t.check("str", [str(1), str(true), str(null), str("a", 1, 2.0), str([1, 2.5, "x"]), str({ "a": 1, 2: "b" }), str([]), str({})])
	t.check("str vectors", [str(Vector3(1, 2.5, -3)), str(Vector2(0.1, 100)), str(Vector2i(1, 2)), str(Color(1, 0.5, 0))])
	t.check("compare", ["a" < "b", "B" < "a", "abc" < "abd", "a" == "a", &"name" == "name"])
	t.check("escapes", "tab\tquote\"back\\slash\u00e9")
	t.check("raw", r"C:\new")
	var letters := []
	for c in "añb":
		letters.append(c)
	t.check("characters", letters)
	var line := "score: "
	line += str(12)
	t.check("append", line + "!")
