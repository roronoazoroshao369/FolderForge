# Blender editable export fixture

This opt-in Linux test requires a provisioned Blender 4.3-compatible CLI with the stock glTF importer/exporter, CPU Cycles, and util-linux `unshare` with unprivileged user and network namespaces enabled. No download, GUI, display, project input, or service is used. From a disposable checkout with dependencies already present:

```sh
FF_NATIVE_BLENDER_EXPORT=1 ./node_modules/.bin/vitest run tests/integration/blender-editable-export.test.ts
```

The driver runs four bounded background Blender processes with a private profile, factory settings, script auto-execution disabled and no external network interface. The synthetic scene has one named cube with a red material. The recipe reopens the original editable file, exports its PNG and GLB, widens the mesh itself and changes the material to green. A fresh process reopens the revised blend and renders/exports it. Two more empty processes independently import the original and revised GLBs. The same oracle checks the mesh's world extents and its assigned material's base color; the original must be importable but fail as the revision. PNG checks sample the opaque center and transparent corner, not file hashes or render time. The temporary products are removed.

The top face also has an asymmetric UV map. The recipe edits those coordinates without changing the opposite face's UVs. Both reopened blends and both fresh GLB imports are checked by face and world-space corner position: triangle order and UV layer names are irrelevant. A separate oracle rejects the original UVs as revised without looking at paint or dimensions. The untextured PNG is not evidence for UVs.

On the same mesh, the editable `FF Slide` action moves along X and returns to rest over one second. At 24 fps the original peaks at frame 12 (X=1); the revision peaks at frame 18 (X=2). Reopened blends must retain the named action and its three linear X-location keys. Each fresh GLB import must animate the named mesh to the expected world positions at 0, 0.5, 0.75 and 1 second. Imported action names and key counts are not compared. Frame 0 remains the stationary pose for geometry, UVs and PNGs. This checks Blender-to-Blender playback, not every instant or another player's interpretation.

Without the flag only the offline rejection checks run. With it, missing executables, namespace restrictions, lost observations or wrong products fail the test rather than skip. A pass is evidence for a local Blender fixture only, not external client feedback, managed artifact provenance, delivery or Godot acceptance.
