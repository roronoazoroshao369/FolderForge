# Blender to Godot: controlled playback

This opt-in fixture runs the existing synthetic Blender producer (create, then
reopen and revise), then instantiates only those two GLBs in a disposable
headless Godot scene tree. The separate UV import fixture stays data-only.

Use Linux with working user and network namespaces, Node 22 or 24, a trusted
installed Blender on PATH and the absolute path to a trusted Godot executable.
No download or fallback is provided. The native processes run under
`unshare --user --map-root-user --net` with disposable home and config paths.
Run from the repo root:

```sh
export FF_NATIVE_BLENDER_GODOT_PLAYBACK=1
export FOLDERFORGE_TEST_GODOT=/absolute/path/to/godot
node --test tests/fixtures/blender-godot-playback/playback.mjs
```

Alternatively run `node_modules/.bin/vitest run tests/integration/blender-godot-playback.test.ts`
with those same variables. Without opt-in, Vitest exercises only the offline
oracle and skips the native case. With opt-in, a missing prerequisite fails
the test. The harness prints GLB SHA-256 values and measured positions.

The producer uses 24 fps. The reader explicitly calls
`GLTFDocument.generate_scene(state, 24.0)` and manually advances the real
AnimationPlayer. At 0, 0.5, 0.75 and 1 second, the original mesh's world X
must be 0, 1, 0.5, 0 and the revised mesh's 0, 4/3, 2, 0. Both keep Y and Z
at zero. A stale trajectory on revised geometry must fail.

**Timing boundary:** With Blender 4.3.2 and Godot 4.7.2, the default
`generate_scene(state)` and explicit 30 fps both measured revised X about
1.911111 at 0.75 seconds: the bake grid missed the authored peak of 2.
This fixture controls the rate, not the editor's import defaults. It does
not check viewport pixels, exported builds, managed sessions or delivery
to a real client.
