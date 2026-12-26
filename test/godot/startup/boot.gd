extends Node3D

var _frame := 0


func _ready() -> void:
	OS.delay_msec(60)


func _process(_delta: float) -> void:
	_frame += 1
	if _frame == 5:
		get_tree().change_scene_to_file("res://world.tscn")
