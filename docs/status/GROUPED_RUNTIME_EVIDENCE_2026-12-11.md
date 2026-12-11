# Grouped runtime evidence, 2026-12-11 UTC

**Complete Goal Map outcomes: 0/8. Operational C0: HOLD.** This snapshot covers [main after #325](https://github.com/roronoazoroshao/FolderForge/commit/d0a4824be37528c75ab5231110fe97bb9f7f6d08). It supplements the [December 10 acceptance checklist](../strategy/UNIVERSAL_AGENT_GROUPED_VERIFICATION_2026-12-10.md). None of these runs used a new external client or established client feedback, artifact delivery, or deployment.

## What the native tools verified

These disposable fixtures used real applications and synthetic assets. The linked PRs record the native runs on the revisions below. The tested fixture files carried forward; these are not new native runs on the snapshot SHA.

| Native run | What survived reopening or reimport |
| --- | --- |
| [#322](https://github.com/roronoazoroshao/FolderForge/pull/322), `49975e7` | GIMP 3.0.4 reopened both editable XCF revisions with named layers intact. The exported PNG changed at its center and stayed unchanged at a control corner. Godot 4.7.2 separately reopened a MeshLibrary and checked three item IDs/names, mesh dimensions and shared mesh identity. This was not a managed playtest. |
| [#324](https://github.com/roronoazoroshao/FolderForge/pull/324), `f13b1008` | Blender 4.3.2 reopened the revised editable source and independently reimported the GLB to check dimensions and assigned material. The original GLB passed its own checks and failed the revised checks. |
| [#325](https://github.com/roronoazoroshao/FolderForge/pull/325), `572a9d1` | Blender 4.3.2 also recovered the revised face-corner UVs from both the editable source and the GLB, with an unchanged opposite face as a control. This Blender round trip did not verify another importer or raw glTF conformance. |

## What did not change

- [#323](https://github.com/roronoazoroshao/FolderForge/pull/323) clarified endpoint status, the Git marker recorded at workspace activation, and the client-scoped tool catalog. It did not verify endpoint reachability or a real client action. A local artifact byte read in #322 did not establish consumer acknowledgment.
- The benchmark comparison guard in #324 did not run a workload. The Godot scene-input check in #325 did not run a playtest. The [managed Godot session](https://github.com/roronoazoroshao/FolderForge/issues/296) and [first-client-action evidence](https://github.com/roronoazoroshao/FolderForge/issues/297) remain separate.
- [#318](https://github.com/roronoazoroshao/FolderForge/issues/318) closed the Marketplace desktop visual regression only: its [merged-main visual job](https://github.com/roronoazoroshao/FolderForge/actions/runs/48583724223/job/149384149095) found zero differing pixels with the existing threshold. Later success did not turn earlier cancelled macOS jobs into passes.
- [#326](https://github.com/roronoazoroshao/FolderForge/pull/326) was open at this snapshot. Its Blender animation and Godot UV import evidence belongs to that candidate, not to the main revision above.

## Later on December 11: #326 merged

[#326](https://github.com/roronoazoroshao/FolderForge/pull/326) passed all eight hosted jobs on both the [PR head `78376e74`](https://github.com/roronoazoroshao/FolderForge/actions/runs/48679939081) and [merged main `cf55fc41`](https://github.com/roronoazoroshao/FolderForge/actions/runs/48682289071). The ordinary suite intentionally skipped both native opt-ins. In a separate disposable run on the integrated PR source and lockfile, both passed: Blender 4.3.2 recovered editable animation keys and checked motion after GLB reimport; Godot 4.7.2 checked revised UVs and an unchanged face on those exports. Godot did not play the animation or start a managed scene.

[#327](https://github.com/roronoazoroshao/FolderForge/issues/327) tracks deferred real-client and operational acceptance. No client delivery or full outcome was verified here. **Complete Goal Map outcomes: 0/8. Operational C0: HOLD.**
