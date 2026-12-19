extends Node2D

func _process(_delta: float) -> void:
	if Input.is_action_pressed(&"fixture_move_right"):
		$Tile.position = Vector2(5, 1)
		set_process(false)
