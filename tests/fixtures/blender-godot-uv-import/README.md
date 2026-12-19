# Blender GLB → Godot face UVs

This optional Linux test runs stock background Blender and a headless Godot 4 importer on **synthetic files only**. It uses the existing [Blender recipe](../blender-editable-export/fixture.py) unchanged. In the disposable art directory, that recipe saves and reopens the two editable revisions and emits the GLBs. The reader receives only those two GLBs and a fixed inspection script in its private project. It never instantiates the meshes, opens an editor or plays the scene.

With compatible software already provisioned (Blender 4.3.2 with CPU Cycles and glTF support, Godot 4.7.2, util-linux user/network namespaces, and the locked test dependencies), run:

```sh
FF_NATIVE_BLENDER_GODOT_UV=1 FOLDERFORGE_TEST_GODOT=/absolute/path/to/godot \
  ./node_modules/.bin/vitest run tests/integration/blender-godot-uv-import.test.ts
```

Use a trusted PATH to the stock Blender and unshare executables. Each bounded child runs with no external network interface, private HOME/config/cache/temp directories and no inherited display environment. Blender uses factory settings and disables automatic execution of embedded scripts. This isn't a general-purpose asset loader or a filesystem sandbox. An explicitly requested native run fails, rather than skipping, if a dependency, import or observation is missing. Products are temporary.

Godot's `GLTFDocument` decodes the named cube into an `ImporterMesh`. The test compares physical triangle corners, not vertex order, GLB hashes, rendered pixels or Blender's reimported values. For this producer's default Y-up export, Blender `(x,y,z)` becomes Godot `(x,z,-y)` and `(u,v)` becomes `(u,1-v)`. The expected top-face UVs change; the bottom face must keep its mapping. Every repeated corner must agree within an absolute tolerance of 0.00001. The original GLB must pass as original and fail as revised on UVs alone. The original GLB also differs in geometry and color; the offline negatives hold positions fixed to isolate a stale UV, a corner swap, a V flip and a changed control face.

A pass is local evidence for these two Blender → Godot imports only. It doesn't establish raw glTF format conformance, arbitrary model support, gameplay, editor import/cache behavior, external delivery or a managed SDK session.
