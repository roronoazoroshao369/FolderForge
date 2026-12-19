export type MeshUvPair = readonly [number, number];
export type MeshVertex = readonly [number, number, number];

type BoxOrPlanePrimitive = {
  kind: 'primitive';
  type: 'BoxMesh' | 'PlaneMesh';
  size?: number[];
};

type ArrayMeshSurface = {
  primitive: number;
  vertices: Array<[number, number, number]>;
  uvs?: Array<[number, number]>;
  indices?: number[];
};

type EmbeddedArrayMesh = {
  kind: 'array';
  type: 'ArrayMesh';
  surfaces: ArrayMeshSurface[];
};

type MeshResource = BoxOrPlanePrimitive | EmbeddedArrayMesh;
type Item = { name: string; mesh?: string };
export type MeshLibraryExportResult =
  | { ok: true; text: string; itemCount: number }
  | { ok: false; error: string };

const GODOT_ARRAY_MAX = 13;
const GODOT_ARRAY_VERTEX = 0;
const GODOT_ARRAY_TEX_UV = 4;
const GODOT_ARRAY_INDEX = 12;
const GODOT_PRIMITIVE_TRIANGLES = 3;
const ARRAY_FORMAT_TEX_UV = 1 << 4;
const ARRAY_FLAG_COMPRESS_ATTRIBUTES = 1 << 30;
const ARRAY_FLAG_USE_2D_VERTICES = 1 << 31;

const unsupported = (detail: string): MeshLibraryExportResult => ({
  ok: false,
  error: 'Unsupported offline MeshLibrary scene: ' + detail,
});
const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

/**
 * Format a finite number as its shortest exact IEEE-754 binary32 decimal literal.
 * Guarantees `Math.fround(Number(out)) === Math.fround(value)` (0 float32 ULP loss,
 * `< 1e-7` max error on `[0, 1]`), avoiding `uint16`/`float16` quantization (`~1.33e-5`).
 */
export function formatFloat32(value: number): string {
  if (!Number.isFinite(value)) {
    throw new RangeError('Expected a finite float32 number.');
  }
  const f32 = Math.fround(value);
  if (!Number.isFinite(f32)) {
    throw new RangeError('Number overflows IEEE-754 float32 range.');
  }
  if (f32 === 0) return '0';

  const plain = String(value);
  if (
    !plain.includes('e') &&
    !plain.includes('E') &&
    plain.length <= 10 &&
    Math.fround(Number(plain)) === f32
  ) {
    return plain;
  }

  for (let precision = 8; precision <= 9; precision += 1) {
    const candidate = String(Number(f32.toPrecision(precision)));
    if (Math.fround(Number(candidate)) === f32) {
      return candidate;
    }
  }
  return String(Number(f32.toPrecision(9)));
}

/**
 * Pack UV coordinates into uncompressed little-endian IEEE-754 float32 bytes
 * (8 bytes per UV pair), avoiding 16-bit attribute compression.
 */
export function packUvFloat32(uvs: ReadonlyArray<MeshUvPair>): Uint8Array {
  const buffer = new ArrayBuffer(uvs.length * 8);
  const view = new DataView(buffer);
  for (let i = 0; i < uvs.length; i += 1) {
    const pair = uvs[i]!;
    const u = Math.fround(pair[0]);
    const v = Math.fround(pair[1]);
    if (!Number.isFinite(u) || !Number.isFinite(v)) {
      throw new RangeError(`Non-finite UV coordinate at index ${i}.`);
    }
    view.setFloat32(i * 8, u, true);
    view.setFloat32(i * 8 + 4, v, true);
  }
  return new Uint8Array(buffer);
}

/**
 * Unpack little-endian IEEE-754 float32 UV bytes into `[u, v]` pairs.
 */
export function unpackUvFloat32(bytes: Uint8Array): Array<[number, number]> {
  if (bytes.byteLength % 8 !== 0) {
    throw new RangeError('Float32 UV byte buffer length must be a multiple of 8.');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = bytes.byteLength / 8;
  const out: Array<[number, number]> = [];
  for (let i = 0; i < count; i += 1) {
    const u = view.getFloat32(i * 8, true);
    const v = view.getFloat32(i * 8 + 4, true);
    if (!Number.isFinite(u) || !Number.isFinite(v)) {
      throw new RangeError(`Non-finite float32 UV decoded at index ${i}.`);
    }
    out.push([u, v]);
  }
  return out;
}

export function formatPackedVector2Array(uvs: ReadonlyArray<MeshUvPair>): string {
  const parts: string[] = [];
  for (const [u, v] of uvs) {
    parts.push(formatFloat32(u), formatFloat32(v));
  }
  return `PackedVector2Array(${parts.join(', ')})`;
}

export function formatPackedVector3Array(vertices: ReadonlyArray<MeshVertex>): string {
  const parts: string[] = [];
  for (const [x, y, z] of vertices) {
    parts.push(formatFloat32(x), formatFloat32(y), formatFloat32(z));
  }
  return `PackedVector3Array(${parts.join(', ')})`;
}

function parseFiniteFloat32List(inner: string): number[] | null {
  const trimmed = inner.trim();
  if (trimmed === '') return [];
  const tokens = trimmed.split(',').map((token) => token.trim());
  const values: number[] = [];
  for (const token of tokens) {
    if (!decimal.test(token)) return null;
    const f32 = Math.fround(Number(token));
    if (!Number.isFinite(f32)) return null;
    values.push(f32 === 0 ? 0 : f32);
  }
  return values;
}

export function parsePackedVector2Array(raw: string): Array<[number, number]> | null {
  const match = /^PackedVector2Array\(([^()]*)\)$/.exec(raw.trim());
  if (!match) return null;
  const nums = parseFiniteFloat32List(match[1]!);
  if (!nums || nums.length % 2 !== 0) return null;
  const pairs: Array<[number, number]> = [];
  for (let i = 0; i < nums.length; i += 2) {
    pairs.push([nums[i]!, nums[i + 1]!]);
  }
  return pairs;
}

export function parsePackedVector3Array(raw: string): Array<[number, number, number]> | null {
  const match = /^PackedVector3Array\(([^()]*)\)$/.exec(raw.trim());
  if (!match) return null;
  const nums = parseFiniteFloat32List(match[1]!);
  if (!nums || nums.length % 3 !== 0) return null;
  const triples: Array<[number, number, number]> = [];
  for (let i = 0; i < nums.length; i += 3) {
    triples.push([nums[i]!, nums[i + 1]!, nums[i + 2]!]);
  }
  return triples;
}

function parsePackedInt32Array(raw: string): number[] | null {
  const match = /^PackedInt32Array\(([^()]*)\)$/.exec(raw.trim());
  if (!match) return null;
  const inner = match[1]!.trim();
  if (inner === '') return [];
  const tokens = inner.split(',').map((token) => token.trim());
  const out: number[] = [];
  for (const token of tokens) {
    if (!/^[+-]?\d+$/.test(token)) return null;
    const n = Number(token);
    if (!Number.isSafeInteger(n) || n < -2147483648 || n > 2147483647) return null;
    out.push(n);
  }
  return out;
}

function parsePackedByteArray(raw: string): Uint8Array | null {
  const match = /^PackedByteArray\(([^()]*)\)$/.exec(raw.trim());
  if (!match) return null;
  const inner = match[1]!.trim();
  if (inner === '') return new Uint8Array(0);
  if (inner.startsWith('"') && inner.endsWith('"') && inner.length >= 2) {
    const b64 = inner.slice(1, -1);
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 !== 0) return null;
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }
  const tokens = inner.split(',').map((token) => token.trim());
  const bytes = new Uint8Array(tokens.length);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (!/^\d+$/.test(token)) return null;
    const b = Number(token);
    if (!Number.isInteger(b) || b < 0 || b > 255) return null;
    bytes[i] = b;
  }
  return bytes;
}

// TSCN comments start at an unquoted semicolon, including after a declaration.
function sceneLine(raw: string): string {
  if (!raw.includes(';')) return raw.trim();
  let quoted = false;
  for (let i = 0; i < raw.length; i++) {
    if (quoted && raw[i] === '\\') i++;
    else if (raw[i] === '"') quoted = !quoted;
    else if (!quoted && raw[i] === ';') return raw.slice(0, i).trim();
  }
  return raw.trim();
}

function parseTag(line: string): { tag: string; fields: Map<string, string> } | null {
  const header = /^\[(gd_scene|sub_resource|node)([ \t].*)\]$/.exec(line);
  if (!header) return null;
  const fields = new Map<string, string>();
  const attrs = header[2]!.trimEnd();
  const field = /[ \t]+([a-z_]+)[ \t]*=[ \t]*("[^"\\]*"|-?\d+)/y;
  for (let pos = 0; pos < attrs.length; ) {
    field.lastIndex = pos;
    const match = field.exec(attrs);
    if (!match || fields.has(match[1]!)) return null;
    fields.set(match[1]!, match[2]!);
    pos = field.lastIndex;
  }
  return { tag: header[1]!, fields };
}

function only(fields: Map<string, string>, allowed: string[]): boolean {
  return [...fields.keys()].every((key) => allowed.includes(key));
}

function bracketBalanceDelta(line: string): number {
  let delta = 0;
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quoted && ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '"') {
      quoted = !quoted;
      continue;
    }
    if (quoted) continue;
    if (ch === '{' || ch === '[' || ch === '(') delta += 1;
    else if (ch === '}' || ch === ']' || ch === ')') delta -= 1;
  }
  return delta;
}

function splitTopLevelItems(inner: string): string[] | null {
  const out: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (quoted && ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '"') {
      quoted = !quoted;
      continue;
    }
    if (quoted) continue;
    if (ch === '{' || ch === '[' || ch === '(') depth += 1;
    else if (ch === '}' || ch === ']' || ch === ')') {
      depth -= 1;
      if (depth < 0) return null;
    } else if (ch === ',' && depth === 0) {
      out.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (quoted || depth !== 0) return null;
  const tail = inner.slice(start).trim();
  if (tail !== '') out.push(tail);
  return out;
}

function parseGodotDictEntries(dictLiteral: string): Map<string, string> | null {
  const trimmed = dictLiteral.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  const inner = trimmed.slice(1, -1).trim();
  const map = new Map<string, string>();
  if (inner === '') return map;
  const entries = splitTopLevelItems(inner);
  if (!entries) return null;
  for (const entry of entries) {
    let quoted = false;
    let depth = 0;
    let colonPos = -1;
    for (let i = 0; i < entry.length; i += 1) {
      const ch = entry[i]!;
      if (quoted && ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '"') {
        quoted = !quoted;
        continue;
      }
      if (quoted) continue;
      if (ch === '{' || ch === '[' || ch === '(') depth += 1;
      else if (ch === '}' || ch === ']' || ch === ')') depth -= 1;
      else if (ch === ':' && depth === 0) {
        colonPos = i;
        break;
      }
    }
    if (colonPos < 0) return null;
    const rawKey = entry.slice(0, colonPos).trim();
    const rawVal = entry.slice(colonPos + 1).trim();
    const keyMatch = /^"([a-z0-9_]+)"$/.exec(rawKey);
    if (!keyMatch || map.has(keyMatch[1]!)) return null;
    map.set(keyMatch[1]!, rawVal);
  }
  return map;
}

function validateSurfaceGeometry(
  primitive: number,
  vertices: Array<[number, number, number]>,
  uvs: Array<[number, number]> | undefined,
  indices: number[] | undefined
): ArrayMeshSurface | null {
  if (!Number.isInteger(primitive) || primitive < 0 || primitive > 6) return null;
  if (vertices.length === 0) return null;
  if (primitive === GODOT_PRIMITIVE_TRIANGLES && (indices ? indices.length : vertices.length) < 3) {
    return null;
  }
  if (
    primitive === GODOT_PRIMITIVE_TRIANGLES &&
    (indices ? indices.length : vertices.length) % 3 !== 0
  ) {
    return null;
  }
  if (uvs !== undefined && uvs.length !== vertices.length) return null;
  if (indices !== undefined) {
    if (indices.length === 0) return null;
    for (const idx of indices) {
      if (idx < 0 || idx >= vertices.length) return null;
    }
  }
  return {
    primitive,
    vertices,
    ...(uvs !== undefined ? { uvs } : {}),
    ...(indices !== undefined ? { indices } : {}),
  };
}

function parseSurfaceArraysDict(dictLiteral: string): ArrayMeshSurface | null {
  const entries = parseGodotDictEntries(dictLiteral);
  if (!entries) return null;
  const allowedKeys = new Set(['primitive', 'arrays', 'vertices', 'uvs', 'indices']);
  for (const key of entries.keys()) {
    if (!allowedKeys.has(key)) return null;
  }

  const primRaw = entries.get('primitive') ?? String(GODOT_PRIMITIVE_TRIANGLES);
  if (!/^\d+$/.test(primRaw)) return null;
  const primitive = Number(primRaw);

  if (entries.has('arrays')) {
    if (entries.has('vertices') || entries.has('uvs') || entries.has('indices')) return null;
    const rawArrays = entries.get('arrays')!.trim();
    if (!rawArrays.startsWith('[') || !rawArrays.endsWith(']')) return null;
    const slots = splitTopLevelItems(rawArrays.slice(1, -1));
    if (!slots || slots.length !== GODOT_ARRAY_MAX) return null;

    for (let i = 0; i < slots.length; i += 1) {
      if (i !== GODOT_ARRAY_VERTEX && i !== GODOT_ARRAY_TEX_UV && i !== GODOT_ARRAY_INDEX) {
        if (slots[i] !== 'null') return null;
      }
    }
    const vertices = parsePackedVector3Array(slots[GODOT_ARRAY_VERTEX]!);
    if (!vertices) return null;

    let uvs: Array<[number, number]> | undefined;
    if (slots[GODOT_ARRAY_TEX_UV] !== 'null') {
      const parsedUvs = parsePackedVector2Array(slots[GODOT_ARRAY_TEX_UV]!);
      if (!parsedUvs) return null;
      uvs = parsedUvs;
    }

    let indices: number[] | undefined;
    if (slots[GODOT_ARRAY_INDEX] !== 'null') {
      const parsedIndices = parsePackedInt32Array(slots[GODOT_ARRAY_INDEX]!);
      if (!parsedIndices) return null;
      indices = parsedIndices;
    }

    return validateSurfaceGeometry(primitive, vertices, uvs, indices);
  }

  const vertRaw = entries.get('vertices');
  if (!vertRaw) return null;
  const vertices = parsePackedVector3Array(vertRaw);
  if (!vertices) return null;

  let uvs: Array<[number, number]> | undefined;
  if (entries.has('uvs') && entries.get('uvs') !== 'null') {
    const parsedUvs = parsePackedVector2Array(entries.get('uvs')!);
    if (!parsedUvs) return null;
    uvs = parsedUvs;
  }

  let indices: number[] | undefined;
  if (entries.has('indices') && entries.get('indices') !== 'null') {
    const parsedIndices = parsePackedInt32Array(entries.get('indices')!);
    if (!parsedIndices) return null;
    indices = parsedIndices;
  }

  return validateSurfaceGeometry(primitive, vertices, uvs, indices);
}

function parseBinarySurfacesArray(arrayLiteral: string): ArrayMeshSurface[] | null {
  const trimmed = arrayLiteral.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
  const items = splitTopLevelItems(trimmed.slice(1, -1));
  if (!items || items.length === 0) return null;

  const surfaces: ArrayMeshSurface[] = [];
  for (const item of items) {
    const entries = parseGodotDictEntries(item);
    if (!entries) return null;
    const primRaw = entries.get('primitive') ?? String(GODOT_PRIMITIVE_TRIANGLES);
    const vCountRaw = entries.get('vertex_count');
    const vDataRaw = entries.get('vertex_data');
    const formatRaw = entries.get('format') ?? '1';
    if (!vCountRaw || !vDataRaw || !/^\d+$/.test(primRaw) || !/^\d+$/.test(vCountRaw) || !/^\d+$/.test(formatRaw)) {
      return null;
    }
    const primitive = Number(primRaw);
    const vertexCount = Number(vCountRaw);
    const formatFlags = Number(formatRaw);
    if ((formatFlags & ARRAY_FLAG_USE_2D_VERTICES) !== 0 || vertexCount <= 0) return null;

    const vertexBytes = parsePackedByteArray(vDataRaw);
    if (!vertexBytes || vertexBytes.byteLength < vertexCount * 12) return null;
    const vView = new DataView(
      vertexBytes.buffer,
      vertexBytes.byteOffset,
      vertexBytes.byteLength
    );
    const vertices: Array<[number, number, number]> = [];
    for (let i = 0; i < vertexCount; i += 1) {
      const x = vView.getFloat32(i * 12, true);
      const y = vView.getFloat32(i * 12 + 4, true);
      const z = vView.getFloat32(i * 12 + 8, true);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
      vertices.push([x, y, z]);
    }

    let uvs: Array<[number, number]> | undefined;
    if (entries.has('attribute_data')) {
      const attrBytes = parsePackedByteArray(entries.get('attribute_data')!);
      if (!attrBytes) return null;
      const hasUv = (formatFlags & ARRAY_FORMAT_TEX_UV) !== 0 || attrBytes.byteLength > 0;
      if (hasUv) {
        const compressed =
          (formatFlags & ARRAY_FLAG_COMPRESS_ATTRIBUTES) !== 0 &&
          attrBytes.byteLength === vertexCount * 4;
        if (compressed) {
          let uvScale: [number, number, number, number] = [0, 0, 0, 0];
          if (entries.has('uv_scale')) {
            const scaleMatch = /^Vector4\(([^()]*)\)$/.exec(entries.get('uv_scale')!.trim());
            const scaleNums = scaleMatch ? parseFiniteFloat32List(scaleMatch[1]!) : null;
            if (!scaleNums || scaleNums.length !== 4) return null;
            uvScale = [scaleNums[0]!, scaleNums[1]!, scaleNums[2]!, scaleNums[3]!];
          }
          const aView = new DataView(attrBytes.buffer, attrBytes.byteOffset, attrBytes.byteLength);
          uvs = [];
          for (let i = 0; i < vertexCount; i += 1) {
            const rawU = aView.getUint16(i * 4, true) / 65535;
            const rawV = aView.getUint16(i * 4 + 2, true) / 65535;
            const u =
              uvScale[0] !== 0 || uvScale[1] !== 0
                ? Math.fround((rawU - 0.5) * uvScale[0] + uvScale[2])
                : Math.fround(rawU);
            const v =
              uvScale[0] !== 0 || uvScale[1] !== 0
                ? Math.fround((rawV - 0.5) * uvScale[1] + uvScale[3])
                : Math.fround(rawV);
            uvs.push([u, v]);
          }
        } else if (attrBytes.byteLength === vertexCount * 8) {
          try {
            uvs = unpackUvFloat32(attrBytes);
          } catch {
            return null;
          }
        } else {
          return null;
        }
      }
    }

    let indices: number[] | undefined;
    if (entries.has('index_count') || entries.has('index_data')) {
      const idxCountRaw = entries.get('index_count');
      const idxDataRaw = entries.get('index_data');
      if (!idxCountRaw || !idxDataRaw || !/^\d+$/.test(idxCountRaw)) return null;
      const indexCount = Number(idxCountRaw);
      const idxBytes = parsePackedByteArray(idxDataRaw);
      if (!idxBytes || indexCount <= 0) return null;
      const iView = new DataView(idxBytes.buffer, idxBytes.byteOffset, idxBytes.byteLength);
      indices = [];
      if (vertexCount <= 65535 && idxBytes.byteLength === indexCount * 2) {
        for (let i = 0; i < indexCount; i += 1) {
          indices.push(iView.getUint16(i * 2, true));
        }
      } else if (idxBytes.byteLength === indexCount * 4) {
        for (let i = 0; i < indexCount; i += 1) {
          indices.push(iView.getInt32(i * 4, true));
        }
      } else {
        return null;
      }
    }

    const validated = validateSurfaceGeometry(primitive, vertices, uvs, indices);
    if (!validated) return null;
    surfaces.push(validated);
  }
  return surfaces;
}

function serializeArrayMeshSurface(index: number, surface: ArrayMeshSurface): string {
  const slots: string[] = Array.from({ length: GODOT_ARRAY_MAX }, () => 'null');
  slots[GODOT_ARRAY_VERTEX] = formatPackedVector3Array(surface.vertices);
  if (surface.uvs) {
    slots[GODOT_ARRAY_TEX_UV] = formatPackedVector2Array(surface.uvs);
  }
  if (surface.indices) {
    slots[GODOT_ARRAY_INDEX] = `PackedInt32Array(${surface.indices.join(', ')})`;
  }
  return [
    `surfaces/${index} = {`,
    `"arrays": [${slots.join(', ')}],`,
    `"primitive": ${surface.primitive}`,
    '}',
  ].join('\n');
}

/**
 * A data-only subset, not an editor import: no external resources, scripts, transforms or collisions.
 * Supports embedded `BoxMesh`, `PlaneMesh`, and `ArrayMesh` (preserving full IEEE-754 float32 UV accuracy).
 */
export function serializeMeshLibrary(scene: string): MeshLibraryExportResult {
  const meshes = new Map<string, MeshResource>();
  const items: Item[] = [];
  const names = new Set<string>();
  let headerSeen = false;
  let rootSeen = false;
  let currentMesh: MeshResource | undefined;
  let item: Item | undefined;
  let pendingMultilineProp = '';
  let pendingBalance = 0;

  for (const raw of scene.split(/\r?\n/)) {
    const line = sceneLine(raw);
    if (!line) continue;

    if (pendingBalance !== 0) {
      if (line.startsWith('[')) {
        return unsupported('unterminated multiline mesh surface property.');
      }
      pendingMultilineProp += ' ' + line;
      pendingBalance += bracketBalanceDelta(line);
      if (pendingBalance < 0) {
        return unsupported('malformed multiline mesh surface property.');
      }
      if (pendingBalance > 0) continue;
    }

    const statement = pendingMultilineProp ? pendingMultilineProp : line;
    pendingMultilineProp = '';

    if (statement.startsWith('[')) {
      const section = parseTag(statement);
      if (!section) return unsupported('unrecognized scene section or attributes.');
      const { tag, fields } = section;
      currentMesh = undefined;
      item = undefined;
      if (tag === 'gd_scene') {
        if (
          headerSeen ||
          fields.get('format') !== '3' ||
          !only(fields, ['format', 'load_steps', 'uid']) ||
          (fields.has('load_steps') && !/^\d+$/.test(fields.get('load_steps')!)) ||
          (fields.has('uid') && !/^"uid:\/\/[a-z0-9]+"$/.test(fields.get('uid')!))
        ) {
          return unsupported('expected a Godot format=3 scene header.');
        }
        headerSeen = true;
      } else if (!headerSeen) {
        return unsupported('missing scene header.');
      } else if (tag === 'sub_resource') {
        const id = /^"([A-Za-z0-9_-]+)"$/.exec(fields.get('id') ?? '')?.[1];
        const type = fields.get('type');
        if (
          rootSeen ||
          !only(fields, ['type', 'id']) ||
          !id ||
          meshes.has(id) ||
          (type !== '"BoxMesh"' && type !== '"PlaneMesh"' && type !== '"ArrayMesh"')
        ) {
          return unsupported(
            'expected uniquely named, embedded BoxMesh, PlaneMesh, or ArrayMesh resources.'
          );
        }
        currentMesh =
          type === '"ArrayMesh"'
            ? { kind: 'array', type: 'ArrayMesh', surfaces: [] }
            : { kind: 'primitive', type: type === '"BoxMesh"' ? 'BoxMesh' : 'PlaneMesh' };
        meshes.set(id, currentMesh);
      } else {
        const name = /^"([\p{L}\p{N}_][\p{L}\p{N} _-]*)"$/u.exec(fields.get('name') ?? '')?.[1];
        if (
          !name ||
          !only(fields, ['name', 'type', 'parent', 'unique_id']) ||
          (fields.has('unique_id') && !/^-?\d+$/.test(fields.get('unique_id')!))
        ) {
          return unsupported('expected a plain named Node3D or MeshInstance3D.');
        }
        if (!rootSeen && fields.get('type') === '"Node3D"' && !fields.has('parent')) {
          rootSeen = true;
        } else if (
          rootSeen &&
          fields.get('type') === '"MeshInstance3D"' &&
          fields.get('parent') === '"."' &&
          !names.has(name)
        ) {
          item = { name };
          items.push(item);
          names.add(name);
        } else {
          return unsupported(
            'only a Node3D root and uniquely named, direct MeshInstance3D children are supported.'
          );
        }
      }
      continue;
    }

    if (currentMesh?.kind === 'array') {
      const balance = bracketBalanceDelta(statement);
      if (balance < 0) return unsupported('malformed ArrayMesh property.');
      if (balance > 0) {
        pendingMultilineProp = statement;
        pendingBalance = balance;
        continue;
      }

      const surfaceProp = /^surfaces\/(\d+)\s*=\s*(\{.*\})$/.exec(statement);
      if (surfaceProp) {
        const surfaceIndex = Number(surfaceProp[1]);
        if (surfaceIndex !== currentMesh.surfaces.length) {
          return unsupported('ArrayMesh surfaces must be numbered sequentially from 0.');
        }
        const parsedSurface = parseSurfaceArraysDict(surfaceProp[2]!);
        if (!parsedSurface) {
          return unsupported('invalid ArrayMesh surface geometry or UV coordinates.');
        }
        currentMesh.surfaces.push(parsedSurface);
        continue;
      }

      const binarySurfacesProp = /^_surfaces\s*=\s*(\[.*\])$/.exec(statement);
      if (binarySurfacesProp) {
        if (currentMesh.surfaces.length > 0) {
          return unsupported('duplicate ArrayMesh surface definitions.');
        }
        const parsedSurfaces = parseBinarySurfacesArray(binarySurfacesProp[1]!);
        if (!parsedSurfaces) {
          return unsupported('invalid ArrayMesh _surfaces buffer or UV coordinates.');
        }
        currentMesh.surfaces.push(...parsedSurfaces);
        continue;
      }

      return unsupported('unsupported ArrayMesh property.');
    }

    if (currentMesh?.kind === 'primitive') {
      const size = /^size\s*=\s*Vector([23])\(([^()]*)\)$/.exec(statement);
      const arity = currentMesh.type === 'BoxMesh' ? 3 : 2;
      const parts = size?.[2]?.split(',').map((s) => s.trim());
      if (
        currentMesh.size ||
        !size ||
        Number(size[1]) !== arity ||
        parts?.length !== arity ||
        !parts.every(
          (s) =>
            decimal.test(s) &&
            Number.isFinite(Math.fround(Number(s))) &&
            Math.fround(Number(s)) > 0
        )
      ) {
        return unsupported('only an optional positive finite primitive size is supported.');
      }
      currentMesh.size = parts.map((s) => Math.fround(Number(s)));
    } else if (item) {
      const id = /^mesh\s*=\s*SubResource\(\s*"([A-Za-z0-9_-]+)"\s*\)$/.exec(statement)?.[1];
      if (item.mesh || !id || !meshes.has(id)) {
        return unsupported('each item needs one local mesh reference and no other properties.');
      }
      item.mesh = id;
    } else {
      return unsupported('unexpected scene or root properties.');
    }
  }

  if (pendingBalance !== 0) {
    return unsupported('unterminated multiline mesh surface property.');
  }
  if (!items.length || items.some((entry) => !entry.mesh)) {
    return unsupported('no complete mesh items to export.');
  }
  for (const entry of items) {
    const referenced = meshes.get(entry.mesh!);
    if (referenced?.kind === 'array' && referenced.surfaces.length === 0) {
      return unsupported('embedded ArrayMesh must define at least one surface.');
    }
  }

  // Number unique resources in first-use order. Several items can reference the same mesh.
  const references = new Map<string, string>();
  for (const entry of items) {
    if (!references.has(entry.mesh!)) {
      references.set(entry.mesh!, 'Mesh_' + (references.size + 1));
    }
  }
  const lines = [
    '[gd_resource type="MeshLibrary" load_steps=' + (references.size + 1) + ' format=3]',
    '',
  ];
  for (const [sourceId, outId] of references) {
    const mesh = meshes.get(sourceId)!;
    lines.push('[sub_resource type="' + mesh.type + '" id="' + outId + '"]');
    if (mesh.kind === 'primitive') {
      if (mesh.size) {
        lines.push(
          'size = Vector' +
            mesh.size.length +
            '(' +
            mesh.size.map((n) => formatFloat32(n)).join(', ') +
            ')'
        );
      }
    } else {
      mesh.surfaces.forEach((surface, surfaceIdx) => {
        lines.push(serializeArrayMeshSurface(surfaceIdx, surface));
      });
    }
    lines.push('');
  }
  lines.push('[resource]');
  items.forEach((entry, i) => {
    lines.push('item/' + i + '/name = ' + JSON.stringify(entry.name));
    lines.push('item/' + i + '/mesh = SubResource("' + references.get(entry.mesh!)! + '")');
  });
  return { ok: true, text: lines.join('\n') + '\n', itemCount: items.length };
}
