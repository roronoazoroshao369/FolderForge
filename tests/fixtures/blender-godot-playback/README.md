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

## Optional source-removed data-pack comparison

This is a **separate standalone diagnostic**, not part of the Vitest wrapper,
release export, or production import settings. Run as a non-root Linux user
with the same prerequisites, Blender 4.3.2 and Godot 4.7.2 stable. Use only one flag:

```sh
unset FF_NATIVE_BLENDER_GODOT_PLAYBACK
FF_NATIVE_BLENDER_GODOT_PACK=1 FOLDERFORGE_TEST_GODOT=/absolute/path/to/godot \
  node --test tests/fixtures/blender-godot-playback/playback.mjs
```

The pack mode uses `unshare --user --map-current-user --net`. It checks and logs
both versions, verifies direct playback, then packs the same two GLBs as binary scenes using
stock mesh compression (flags 0) and `IMPORT_FLAG_FORCE_DISABLE_MESH_COMPRESSION`
(64), both at 24 fps. It deletes the source directories before loading each
data PCK in a fresh headless process. Each variant checks material color,
bounds, motion and triangle-referenced top and bottom UV corners. The original
must not pass as the revision. The log includes run-specific PCK sizes and
digests; generated files are disposable.

A passing comparison **requires the stock negative control to report
`UV=FAIL`** on both scenes (error at least 1e-5, within one 16-bit step) and
the uncompressed case to report `UV=PASS` (strict error below 1e-5). This
does not qualify stock precision or promise generally lossless output.
Without opt-in, record NOT_RUN. With opt-in, missing tools, namespace failure
or an unexpected result fail the diagnostic. No display, SDK, real-client or
standalone executable result is implied.

## Optional editor reimport at the same path

This standalone diagnostic uses the pack test's Linux, namespace, version
and non-root prerequisites. Set only the reimport flag:

```sh
unset FF_NATIVE_BLENDER_GODOT_PLAYBACK FF_NATIVE_BLENDER_GODOT_PACK
FF_NATIVE_BLENDER_GODOT_REIMPORT=1 FOLDERFORGE_TEST_GODOT=/absolute/path/to/godot \
  node --test tests/fixtures/blender-godot-playback/playback.mjs
```

Two private projects import the original, then the revised GLB as
`res://ff.glb` via `godot --headless --import`. Neither the host scene,
the sidecar nor the import cache is reset between revisions. A fresh
process instantiates the unchanged host scene after each import. Check
the same resource UID, scene binding and sidecar, changed GLB and compiled
scene SHA-256, width 1 → 2, red → green, and world X at 0, 0.5, 0.75 and 1 s.

- **Stock negative control:** Godot 4.7.2's 30 fps bake and AnimationPlayer
  optimizer give X near [0, 0.875, 0.5, 0] and [0, 28/23, 42/23, 0].
  Only 5/8 samples match the authored positions. Both compressed meshes
  miss the UV tolerance. The diagnostic requires these failures specifically.
- **Controlled import:** only in the second disposable project, use 24 fps,
  disable the fixture AnimationPlayer's import optimizer, and set
  `meshes/force_disable_compression=true` for this asset. Require all 8/8
  authored positions within 1e-4 and both UV sets within 1e-5.
  These settings are not production defaults or general import advice.

The log reports exact fixture, binding and artifact hashes for this run.
A reproduced comparison does not qualify stock fidelity, viewport pixels,
a release build, managed SDK operation or delivery to an external user.
Without opt-in, record NOT_RUN. Missing prerequisites with opt-in fail.
