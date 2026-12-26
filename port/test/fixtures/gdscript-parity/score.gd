extends Node
## Autoload: the score of the game.

signal changed(value: int)

var value := 0

func add(points: int) -> void:
	value += points
	changed.emit(value)
