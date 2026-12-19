# FolderForge Bridge (Godot addon)

This addon is the **RUN-channel** piece of the FolderForge Godot integration. It
runs a tiny line-delimited JSON server **inside your live game** so the
FolderForge MCP server can inspect and drive the running process - the part that
makes the `game_*` runtime tools (scene-tree inspection, `game_eval`,
property/signal/input control, screenshots, performance metrics) actually work
against a real engine.

The headless/edit-time tools (create project, edit scenes, scripts, resources,
export) work **without** this addon - they operate on project files directly.
You only need the bridge when you want an agent to control a *running* game.

## Requirements

- Godot **4.2+** (developed against 4.x; uses `TCPServer`, `Expression`,
  `Window`, typed arrays).

## Install

1. Copy the `addons/folderforge_bridge/` folder into your Godot project so the
   path is `res://addons/folderforge_bridge/`.
2. In the editor: **Project > Project Settings > Plugins** and enable
   **FolderForge Bridge**.
   - This registers an autoload singleton named `FolderForgeBridge`, so every
     launched instance of the game starts the server automatically.
3. (Optional) If you don't use the editor plugin, add the autoload manually:
   **Project Settings > Autoload** -> add
   `res://addons/folderforge_bridge/runtime_bridge.gd` with node name
   `FolderForgeBridge`.

## Configuration

The server listens on `127.0.0.1:9090` by default - matching FolderForge's
`adapters.godot.runtimePort`. Override it with either:

- Environment variable: `FOLDERFORGE_RUNTIME_PORT=9100`
- Project setting: `folderforge/runtime_port` (int)

If you change the port, set the same value in FolderForge's config
(`adapters.godot.runtimePort`).

## Wire protocol

Newline-delimited JSON over TCP, one object per line:

```
request : {"id": 1, "op": "get_scene_tree", "params": {"maxDepth": 3}}
response: {"id": 1, "ok": true,  "data": { ... }}
       or {"id": 1, "ok": false, "error": "<message>"}
```

`op: "ping"` is the liveness probe FolderForge uses to answer "is the game
running?". The bridge wraps every op: a bad node path or failed call returns
`{ok:false, error:...}` instead of crashing the game.

Requests are accumulated as raw UTF-8 bytes until a newline. Each frame may
contain at most 32 MiB of bytes, excluding the newline, matching the adapter's
wire-frame guard. An oversized frame disconnects that peer before dispatch;
malformed UTF-8 returns an error without dispatch. Subsequent valid frames are
accepted on an unaffected connection. These are per-message protocol integrity
guards, not limits on the number of connections or operations.

To run the real engine framing regression suite on a disposable test project
from the FolderForge repository root, provide an installed Godot 4.x executable:

```bash
FOLDERFORGE_TEST_GODOT=/absolute/path/to/godot npx vitest run tests/integration/godot-addon-framing.test.ts tests/integration/godot-addon-auth.test.ts
```

Without `FOLDERFORGE_TEST_GODOT` this opt-in native suite is skipped; if
provided, native startup or protocol failures fail the suite.

## Supported ops

- **Liveness / read:** `ping`, `get_scene_tree`, `get_node_info`, `get_ui`,
  `performance`, `get_nodes_in_group`, `find_nodes_by_class`, `get_errors`,
  `get_logs`, `get_property`, `get_camera`, `get_audio`, `os_info`,
  `input_state`, `list_signals`, `serialize_state`.
- **Control / mutation:** `pause`, `wait`, `time_scale`, `eval`, `set_property`,
  `call_method`, `spawn_node`, `remove_node`, `reparent_node`,
  `instantiate_scene`, `change_scene`, `screenshot`, `process_mode`, `window`,
  `world_settings` / `render_settings` / `environment`, `locale`.
- **Signals:** `connect_signal`, `disconnect_signal`, `emit_signal`,
  `await_signal`, `manage_group`.
- **Input injection:** `key_press` / `key_release` / `key_hold`, `input_action`,
  `click`, `mouse_move`, `mouse_drag`, `scroll`, `touch`.
- **Animation / audio:** `play_animation`, `animation_control`, `audio_play`,
  `audio_bus` / `audio_bus_layout`.
- **Generic node-property ops:** `set_camera`, `set_particles`,
  `set_shader_param`, `viewport`, `camera_attributes`, `canvas`, `parallax`,
  `audio_spatial`, `animation_tree`, `light_2d`, `light_3d`, and any unrecognised
  op that carries `path` + `property` falls back to a node property set.

## Security

- The server binds to **loopback only** (`127.0.0.1`). A FolderForge
  `game_run_project` launch supplies a fresh 256-bit run secret and configured
  port via the child environment. The updated addon removes the secret from
  its environment at startup and requires the FFG1 protocol: fresh client
  and server nonces, mutual HMAC-SHA256 proofs covering exact request and
  response bytes, one request per connection. A wrong key, unsupported old
  bridge, or retired managed run cannot fall back to plaintext. The secret
  is not part of tool output or display commands.
- For **external/manual** development only, launching without
  `FOLDERFORGE_RUNTIME_AUTH_SECRET` retains the original unauthenticated
  wire. With that variable present (including an invalid or empty value),
  the addon requires authentication or refuses to listen. Update both sides
  before a managed run; an old addon ignores the new environment setting
  and remains insecure to other local peers even though the new managed
  client refuses to use it.
- Authentication is not encryption, OS isolation, or protection against
  hostile project code, same-UID process inspection, or already-authorized
  arbitrary code execution inside the game. Never forward the bridge port
  to untrusted networks. The managed client tracks the selected run only in
  memory; it does not prove cleanup of a prior listener after restart or
  cancel work already dispatched before process retirement.
- `eval` runs arbitrary GDScript expressions inside your game. FolderForge
  classifies the corresponding `game_eval` tool as **CRITICAL** and routes it
  through its approval queue. Only run the bridge in development.
