import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_GODOT_RUNTIME_PORT,
  GodotRuntime,
  allocateFreeLoopbackPort,
  computeBridgeMac,
  parseBridgeReadyLine,
} from '../../packages/adapter-godot/src/runtime.js';
import {
  formatFloat32,
  formatPackedVector2Array,
  packUvFloat32,
  parsePackedVector2Array,
  serializeMeshLibrary,
  unpackUvFloat32,
} from '../../packages/adapter-godot/src/mesh-library-export.js';

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolveClose) => {
          server.close(() => resolveClose());
        })
    )
  );
});

async function startMockStrictBridge(
  secret: string,
  sceneLabel: string
): Promise<{ port: number; readyLine: string; rejectedPeers: () => number }> {
  const sockets = new Set<Socket>();
  let rejected = 0;

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());

    let phase: 'hello' | 'request_mac' | 'request' | 'done' = 'hello';
    let clientNonce = '';
    let serverNonce = '';
    let expectedRequestMac = '';
    let pending = '';

    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      pending += chunk;
      for (;;) {
        const nl = pending.indexOf('\n');
        if (nl < 0) break;
        const line = pending.slice(0, nl);
        pending = pending.slice(nl + 1);

        if (phase === 'hello') {
          const match = /^FFG1 HELLO ([0-9a-f]{64})$/.exec(line);
          if (!match) {
            rejected += 1;
            socket.destroy();
            return;
          }
          clientNonce = match[1]!;
          serverNonce = randomBytes(32).toString('hex');
          const challengeProof = computeBridgeMac(secret, 'challenge', clientNonce, serverNonce);
          phase = 'request_mac';
          socket.write(`FFG1 CHALLENGE ${serverNonce} ${challengeProof}\n`);
          continue;
        }

        if (phase === 'request_mac') {
          const match = /^FFG1 REQUEST ([0-9a-f]{64})$/.exec(line);
          if (!match) {
            rejected += 1;
            socket.destroy();
            return;
          }
          expectedRequestMac = match[1]!;
          phase = 'request';
          continue;
        }

        if (phase === 'request') {
          const actualMac = computeBridgeMac(secret, 'request', clientNonce, serverNonce, line);
          if (actualMac !== expectedRequestMac) {
            rejected += 1;
            socket.destroy();
            return;
          }
          phase = 'done';
          const req = JSON.parse(line) as { id: number; op: string; params?: Record<string, unknown> };
          const body = JSON.stringify({
            id: req.id,
            ok: true,
            data:
              req.op === 'ping'
                ? { pong: true, scene: sceneLabel }
                : { scene: sceneLabel, op: req.op, params: req.params ?? {} },
          });
          const respMac = computeBridgeMac(secret, 'response', clientNonce, serverNonce, body);
          socket.end(`FFG1 RESPONSE ${respMac}\n${body}\n`);
          return;
        }

        rejected += 1;
        socket.destroy();
        return;
      }
    });
  });

  servers.push(server);
  server.on('close', () => {
    for (const s of sockets) s.destroy();
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected ephemeral TCP port');
  }
  const readyLine = `FOLDERFORGE_BRIDGE_READY port=${address.port} auth=hmac`;
  return {
    port: address.port,
    readyLine,
    rejectedPeers: () => rejected,
  };
}

describe('Godot parallel ephemeral port allocation and FFG1 HMAC runtime isolation', () => {
  it('allocates distinct non-default ephemeral loopback ports concurrently', async () => {
    const excluded = new Set<number>([9091, 9092]);
    const ports = await Promise.all(
      Array.from({ length: 16 }, () => allocateFreeLoopbackPort({ excludePorts: excluded }))
    );

    expect(new Set(ports).size).toBe(16);
    for (const port of ports) {
      expect(port).toBeGreaterThanOrEqual(1024);
      expect(port).toBeLessThanOrEqual(65535);
      expect(port).not.toBe(DEFAULT_GODOT_RUNTIME_PORT);
      expect(excluded.has(port)).toBe(false);
    }
  });

  it('parses structured FOLDERFORGE_BRIDGE_READY lines and enforces strict auth in runtime_bridge.gd', () => {
    const logs = [
      '[12:00:00] FolderForge bridge listening on 127.0.0.1:51423',
      'FOLDERFORGE_BRIDGE_READY port=51423 auth=hmac',
    ].join('\n');
    expect(parseBridgeReadyLine(logs)).toEqual({ port: 51423, auth: 'hmac' });
    expect(parseBridgeReadyLine('FOLDERFORGE_BRIDGE_READY port=49152 auth=legacy')).toEqual({
      port: 49152,
      auth: 'legacy',
    });
    expect(parseBridgeReadyLine('FOLDERFORGE_BRIDGE_READY port=0 auth=hmac')).toBeNull();
    expect(parseBridgeReadyLine('unrelated stdout line')).toBeNull();

    const gdSource = readFileSync(
      new URL('../../addons/folderforge_bridge/runtime_bridge.gd', import.meta.url),
      'utf8'
    );
    expect(gdSource).toContain('FOLDERFORGE_BRIDGE_SECRET');
    expect(gdSource).toContain('FOLDERFORGE_BRIDGE_REQUIRE_AUTH');
    expect(gdSource).toContain('_server.get_local_port()');
    expect(gdSource).toContain('FOLDERFORGE_BRIDGE_READY port=%d auth=%s');
  });

  it('isolates parallel GodotRuntime sessions with distinct ports and FFG1 HMAC secrets while rejecting unauthenticated or wrong-HMAC peers', async () => {
    const secretA = randomBytes(32).toString('hex');
    const secretB = randomBytes(32).toString('hex');

    const [bridgeA, bridgeB] = await Promise.all([
      startMockStrictBridge(secretA, 'ArenaAlpha'),
      startMockStrictBridge(secretB, 'DungeonBeta'),
    ]);
    expect(bridgeA.port).not.toBe(bridgeB.port);

    const parsedA = parseBridgeReadyLine(bridgeA.readyLine);
    const parsedB = parseBridgeReadyLine(bridgeB.readyLine);
    expect(parsedA).toEqual({ port: bridgeA.port, auth: 'hmac' });
    expect(parsedB).toEqual({ port: bridgeB.port, auth: 'hmac' });

    const runtimeA = new GodotRuntime({ runtimePort: parsedA!.port }, '127.0.0.1', secretA);
    const runtimeB = new GodotRuntime({ runtimePort: parsedB!.port }, '127.0.0.1', secretB);

    // Parallel requests across both sessions return their isolated scene trees without collision.
    const [resA, resB] = await Promise.all([
      runtimeA.getSceneTree(4),
      runtimeB.getSceneTree(2),
    ]);
    expect(resA).toEqual({
      ok: true,
      data: { scene: 'ArenaAlpha', op: 'get_scene_tree', params: { maxDepth: 4 } },
    });
    expect(resB).toEqual({
      ok: true,
      data: { scene: 'DungeonBeta', op: 'get_scene_tree', params: { maxDepth: 2 } },
    });

    // Unauthenticated legacy client is rejected before dispatch.
    const legacyPeer = new GodotRuntime({ runtimePort: bridgeA.port }, '127.0.0.1', undefined);
    const legacyRes = await legacyPeer.getSceneTree();
    expect(legacyRes.ok).toBe(false);

    // Cross-session wrong-HMAC peer (secretA talking to bridgeB) is rejected.
    const crossPeer = new GodotRuntime({ runtimePort: bridgeB.port }, '127.0.0.1', secretA);
    const crossRes = await crossPeer.send('set_property', {
      path: '/root/Player',
      property: 'hp',
      value: 0,
    });
    expect(crossRes).toMatchObject({
      ok: false,
      error: expect.stringMatching(/authentication failed/i),
    });

    // Raw socket sending forged FFG1 REQUEST MAC is disconnected immediately.
    await new Promise<void>((resolveRaw, rejectRaw) => {
      const sock = createConnection(bridgeA.port, '127.0.0.1');
      let buf = '';
      sock.setEncoding('utf8');
      sock.on('error', rejectRaw);
      sock.on('connect', () => {
        sock.write(`FFG1 HELLO ${'a'.repeat(64)}\n`);
      });
      sock.on('data', (chunk: string) => {
        buf += chunk;
        if (buf.includes('\n')) {
          sock.write(
            `FFG1 REQUEST ${'b'.repeat(64)}\n{"id":1,"op":"eval","params":{"code":"quit()"}}\n`
          );
        }
      });
      sock.on('close', () => resolveRaw());
    });

    expect(bridgeA.rejectedPeers()).toBeGreaterThanOrEqual(2);
    expect(await runtimeA.isRunning()).toBe(true);
    expect(await runtimeB.isRunning()).toBe(true);
  });
});

describe('MeshLibrary UV IEEE-754 float32 precision (< 1e-7 max error)', () => {
  it('preserves full float32 accuracy (< 1e-7 max error) across binary packing and PackedVector2Array formatting', () => {
    const sampleUvs: Array<[number, number]> = [
      [1 / 3, 2 / 3],
      [1 / 7, 6 / 7],
      [0.12345679, 0.87654321],
      [0.00013333, 0.99986667],
      [0.31415927, 0.27182818],
    ];
    for (let i = 1; i <= 100; i += 1) {
      sampleUvs.push([(i * Math.SQRT2) % 1, (i * Math.PI) % 1]);
    }

    const packed = packUvFloat32(sampleUvs);
    expect(packed.byteLength).toBe(sampleUvs.length * 8);
    const unpacked = unpackUvFloat32(packed);

    const text = formatPackedVector2Array(sampleUvs);
    const reparsed = parsePackedVector2Array(text);
    expect(reparsed).not.toBeNull();

    let maxBinaryError = 0;
    let maxTextError = 0;
    for (let i = 0; i < sampleUvs.length; i += 1) {
      const [origU, origV] = sampleUvs[i]!;
      const [binU, binV] = unpacked[i]!;
      const [txtU, txtV] = reparsed![i]!;

      maxBinaryError = Math.max(maxBinaryError, Math.abs(binU - origU), Math.abs(binV - origV));
      maxTextError = Math.max(maxTextError, Math.abs(txtU - origU), Math.abs(txtV - origV));
      expect(Number(formatFloat32(origU))).toBeCloseTo(origU, 7);
    }

    expect(maxBinaryError).toBeLessThan(1e-7);
    expect(maxTextError).toBeLessThan(1e-7);
  });

  it('exports embedded ArrayMesh UV coordinates in MeshLibrary with < 1e-7 precision without breaking primitive meshes', () => {
    const authoredUvs: Array<[number, number]> = [
      [0.12345679, 0.87654321],
      [0.33333334, 0.66666669],
      [0.7654321, 0.00013333],
      [0.99986667, 0.45678902],
    ];

    const scene = `[gd_scene load_steps=4 format=3]
[sub_resource type="ArrayMesh" id="TexturedTile"]
surfaces/0 = {
"arrays": [PackedVector3Array(0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1), null, null, null, ${formatPackedVector2Array(authoredUvs)}, null, null, null, null, null, null, null, PackedInt32Array(0, 1, 2, 0, 2, 3)],
"primitive": 3
}
[sub_resource type="BoxMesh" id="PillarBox"]
size = Vector3(1, 2, 3)
[node name="Tiles" type="Node3D"]
[node name="QuadTile" type="MeshInstance3D" parent="."]
mesh = SubResource("TexturedTile")
[node name="Pillar" type="MeshInstance3D" parent="."]
mesh = SubResource("PillarBox")
`;

    const exported = serializeMeshLibrary(scene);
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;

    expect(exported.itemCount).toBe(2);
    expect(exported.text).toContain('[sub_resource type="ArrayMesh" id="Mesh_1"]');
    expect(exported.text).toContain('[sub_resource type="BoxMesh" id="Mesh_2"]');
    expect(exported.text).toContain('size = Vector3(1, 2, 3)');

    const uvMatch = /PackedVector2Array\([^()]*\)/.exec(exported.text);
    expect(uvMatch).not.toBeNull();
    const exportedUvs = parsePackedVector2Array(uvMatch![0]);
    expect(exportedUvs).toHaveLength(authoredUvs.length);

    for (let i = 0; i < authoredUvs.length; i += 1) {
      expect(Math.abs(exportedUvs![i]![0] - authoredUvs[i]![0])).toBeLessThan(1e-7);
      expect(Math.abs(exportedUvs![i]![1] - authoredUvs[i]![1])).toBeLessThan(1e-7);
    }

    // Also verify binary _surfaces uncompressed float32 attribute_data round-trip.
    const vertexBuffer = new ArrayBuffer(3 * 12);
    const vView = new DataView(vertexBuffer);
    const triVerts: Array<[number, number, number]> = [
      [0, 0, 0],
      [1, 0, 0],
      [0, 0, 1],
    ];
    triVerts.forEach(([x, y, z], idx) => {
      vView.setFloat32(idx * 12, x, true);
      vView.setFloat32(idx * 12 + 4, y, true);
      vView.setFloat32(idx * 12 + 8, z, true);
    });
    const triUvs: Array<[number, number]> = [
      [0.11111111, 0.88888889],
      [0.44444445, 0.55555556],
      [0.77777779, 0.22222222],
    ];
    const vBytes = [...new Uint8Array(vertexBuffer)].join(', ');
    const aBytes = [...packUvFloat32(triUvs)].join(', ');

    const binarySurfaceScene = `[gd_scene load_steps=2 format=3]
[sub_resource type="ArrayMesh" id="BinMesh"]
_surfaces = [{"aabb": AABB(0, 0, 0, 1, 0, 1), "attribute_data": PackedByteArray(${aBytes}), "format": 17, "primitive": 3, "vertex_count": 3, "vertex_data": PackedByteArray(${vBytes})}]
[node name="Root" type="Node3D"]
[node name="Tri" type="MeshInstance3D" parent="."]
mesh = SubResource("BinMesh")
`;
    const binExported = serializeMeshLibrary(binarySurfaceScene);
    expect(binExported.ok).toBe(true);
    if (!binExported.ok) return;
    const binUvMatch = /PackedVector2Array\([^()]*\)/.exec(binExported.text);
    expect(binUvMatch).not.toBeNull();
    const binExportedUvs = parsePackedVector2Array(binUvMatch![0])!;
    for (let i = 0; i < triUvs.length; i += 1) {
      expect(Math.abs(binExportedUvs[i]![0] - triUvs[i]![0])).toBeLessThan(1e-7);
      expect(Math.abs(binExportedUvs[i]![1] - triUvs[i]![1])).toBeLessThan(1e-7);
    }
  });
});
