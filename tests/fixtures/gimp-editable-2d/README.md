# GIMP editable-layer fixture

This optional Linux integration test requires GIMP 3’s headless `gimp-console` executable on `PATH` and its stock Python batch interpreter. It does not install GIMP, use the desktop, or read user documents. The fixture itself requires no external service; its private profile does not enforce network restrictions on installed third-party plugins. Run from a disposable checkout with the repository dependencies already available:

```sh
FF_NATIVE_GIMP_GOLDEN=1 ./node_modules/.bin/vitest run tests/integration/gimp-editable-layer.test.ts
```

The driver creates a temporary workspace and private profile. The batch creates a white background and an amber Accent layer, saves an original XCF, reopens it and exports a PNG. It revises the same reopened Accent to teal, saves a second XCF, reopens that XCF and exports the revised PNG. Both reopens check layer names and dimensions. The driver verifies every RGBA pixel of both 32×32 PNGs against the expected 16×16 Accent and white background.

The same checked bytes go through the local FolderForge tool registry. The driver verifies SHA-256 IDs for the two XCF sources and two PNGs via `artifact_put` and `artifact_get`, checks the XCF bytes directly in the local store (binary sources are not returned inline), and retrieves both PNGs inline. At zero threshold, `artifact_compare` must report exactly 256 of 1,024 pixels changed. Scratch files and the local store are removed afterward.

Without the opt-in, three offline checks exercise the image-only and wrong-pixel rejection rules; the native case is skipped. With the opt-in, a missing GIMP/interpreter, timeout, missing completion marker, or incorrect product fails the test. A native pass is evidence only for this specific local GIMP batch. It does not verify client feedback, delivery, a retained proof pack or general creative-app support. See [UA-022 issue #284](https://github.com/roronoazoroshao/FolderForge/issues/284) for the earlier, separate experiment.
