# Artifact store and browser quality tools

FolderForge stores large or reusable evidence under the active project's
`.folderforge/artifacts/` directory instead of requiring every client to retain
inline base64 forever. Objects are content-addressed with full SHA-256 IDs and
metadata is written atomically.

## Bounds and integrity

The default per-artifact payload bound is 20 MiB for memory and decoding safety.
There is no total byte or object-count quota; listing uses pagination, and actual
disk exhaustion is reported as an error. Stored
objects are mode `0600` on POSIX, the store directory is mode `0700`, and a local
`.gitignore` prevents accidental commits.

By default, `artifact_get` returns stored metadata without reading the object
bytes. Its ID (`art_<sha256>`) identifies the content. Storing identical bytes
again reuses the original metadata, including any `sourceTool`; it does not
record another producer run. With `includeContent: true`, the store reads the
bytes and verifies their SHA-256 and byte count before returning inline
content, subject to the size and content-type limits. A mismatch fails the read.

Neither lookup records that another agent accepted the artifact. A workflow
claim changes the owner of a workflow, and a worker's signed list of inputs
identifies artifacts declared for its job. Neither is a consumer's
acknowledgement of a specific digest. The proposed handoff receipt is tracked
in [#309](https://github.com/roronoazoroshao/FolderForge/issues/309).

The public tools are:

- `artifact_put`, `artifact_list`, `artifact_get`, and `artifact_delete`;
- `artifact_compare` for deterministic PNG pixel comparison;
- `browser_screenshot`, which now preserves the MCP image block and also returns
  content-addressed artifact metadata. A missing or invalid image block fails
  the screenshot rather than treating a child-reported path as usable image
  evidence. A Playwright PNG screenshot is decoded only after checking the
  existing single-artifact payload bound, non-interlaced framing and actual
  available decode memory; JPEG framing (not entropy/pixel decoding) is
  validated. These checks are not proof that an external client rendered the
  returned image;
- `browser_visual_compare`, which captures a PNG, compares it to a baseline, and
  can store a red diff artifact;
- `browser_accessibility_audit`, which runs a fixed read-only DOM audit.

Visual comparison reports dimensions, total pixels, changed pixels, percentage,
mean channel delta, and threshold. Different image dimensions are reported as
not comparable instead of resizing silently.

Screenshot and visual comparison responses retain one validated rich MCP image
and parent-generated artifact metadata, without duplicating raw child image
base64 in structured text. A failed capture does not promote a child image or
child-supplied artifact/comparison claim. `browser_flow_run` keeps validated
artifact references and comparison summaries with image byte metadata even
when accompanying diagnostics require truncation under the existing response
bound. Retrieve stored bytes using `artifact_get` within its existing content
safety bound. This evidence projection is not proof that a live external
client rendered the image.

## Accessibility scope

The built-in audit checks document language/title, image alternatives, form and
interactive accessible names, duplicate IDs, heading-rank jumps, and a bounded
WCAG AA foreground/background contrast approximation. It examines at most 500
visible direct text nodes for contrast. The script is fixed by FolderForge; the
caller cannot inject JavaScript through this tool.

This is a fast regression gate, not a complete accessibility certification. It
does not replace assistive-technology testing, keyboard review, semantic UX
judgment, or a full standards engine such as axe-core. Public reports must state
this limitation.

## Workflow

```text
browser_open
  -> browser_set_viewport
  -> browser_accessibility_audit
  -> browser_screenshot (save baseline artifact ID)
  -> implement change
  -> browser_visual_compare (baselineId)
  -> artifact_get / artifact_list for evidence
```

Artifacts currently belong to the default project selected when the runtime
starts. Start a separate FolderForge instance per project when durable artifact
isolation is required across simultaneously active projects.
