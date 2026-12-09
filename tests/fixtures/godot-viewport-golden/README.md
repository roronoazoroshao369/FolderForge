# UA-021 viewport tile fixture

This Godot 4 scene is designed to match the synthetic tile oracle in
`tests/integration/blender-godot-e2e.test.ts`. That test generates its own PNGs
and does not launch this scene. The logical viewport is 8 × 5 pixels; the requested window is 256 × 160 (32×). The opaque 2 × 2 tile
(`#e8a731`) starts at (1, 1) on a `#17314b` background. Holding the named
InputMap action `fixture_move_right` through a process tick moves it to (5, 1)
once. There is no physical key binding.

For native verification, copy this project into a disposable directory, add the
repository's runtime bridge there as an autoload, and run only on a dedicated
virtual display. Capture the **viewport texture**, not a desktop screenshot.
Retrieve the before frame, press the action, wait until the tile moved and the
new frame was drawn, release, then retrieve the after frame. Verify artifact
hashes and the entire decoded grid for both frames. The existing oracle expects
8 × 5; a different capture size is not equivalent evidence. Headless output and
synthetic PNGs are not native viewport proof. This fixture contains no Blender
asset or export proof.
