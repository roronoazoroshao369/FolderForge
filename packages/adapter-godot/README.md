# @folderforge/adapter-godot

Godot integration primitives extracted from FolderForge's governance runtime.

The package contains two implementation channels:

- `GodotCli`: headless engine probes and project-file operations.
- `GodotRuntime`: a short-lived TCP client for the optional in-game runtime bridge.

It does not register MCP tools, evaluate FolderForge policy, or grant filesystem
access. A host application must supply its own governance and path boundary.

```ts
import { GodotCli, GodotRuntime } from '@folderforge/adapter-godot';

const config = {
  enabled: true,
  godotPath: 'godot',
  editorPort: 6550,
  runtimePort: 9090,
};

const cli = new GodotCli(config);
const runtime = new GodotRuntime(config);
```

This package is currently a local extraction candidate. Publishing it requires a
separate versioning, compatibility, and release decision; the root FolderForge
package temporarily consumes its built artifact through an internal import map.

### Authenticated runtime bridge

A managed game launch supplies an ephemeral run key to the updated addon.
A direct client with the same 64-character lowercase hexadecimal key may
construct `new GodotRuntime(config, '127.0.0.1', runKey)`. This requires the
FFG1 mutual nonce/HMAC exchange and does not retry using the legacy protocol.
Without a key, the constructor retains the original external/manual
loopback development mode. A `null` key represents a disabled/retired
managed runtime and makes no connection. Do not expose the key, reuse it
across runs, or expose the TCP endpoint to untrusted networks.
