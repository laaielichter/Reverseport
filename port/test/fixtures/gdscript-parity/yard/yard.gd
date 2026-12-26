extends Node3D

var turns := 0

func _on_crane_turned(times: int) -> void:
	turns = times
	Score.add(times * 10)
	$Marker.scale = Vector3.ONE * (1 + Score.value * 0.1)

func _process(_delta: float) -> void:
	$Marker.position.x = get_tree().get_nodes_in_group("crates").size()
