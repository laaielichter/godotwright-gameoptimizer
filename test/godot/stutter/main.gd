extends Node3D
## Hitches with a known cause at known frames, for the test of optimizer_stutter. Frames are counted from the start
## of the scene, so the test finds them by their cause and their distance, not by an absolute number.

var _frame := 0
var _spin_physics := false


func _spin(ms: float) -> void:
	var end := Time.get_ticks_usec() + int(ms * 1000.0)
	while Time.get_ticks_usec() < end:
		pass


func _process(_delta: float) -> void:
	_frame += 1
	# A timer that does heavy work: every 40 frames.
	if _frame >= 80 and _frame <= 280 and _frame % 40 == 0:
		_spin(30.0)
	if _frame == 300:
		# A part of the world is made in one frame.
		for index: int in 400:
			add_child(Node3D.new())
		_spin(20.0)
	if _frame == 320:
		_spin_physics = true
	if _frame == 340:
		for child: Node in get_children():
			if not child is Camera3D:
				child.free()
		_spin(20.0)
	if _frame == 360:
		# The first load of a file, on the main thread.
		set_meta(&"kept", load("res://late.tres"))
		_spin(20.0)


func _physics_process(_delta: float) -> void:
	if _spin_physics:
		_spin_physics = false
		_spin(30.0)
