type Primitive = { type: 'BoxMesh' | 'PlaneMesh'; size?: number[] };
type Item = { name: string; mesh?: string };
type Result = { ok: true; text: string; itemCount: number } | { ok: false; error: string };

const unsupported = (detail: string): Result => ({ ok: false, error: 'Unsupported offline MeshLibrary scene: ' + detail });
const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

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
  for (let pos = 0; pos < attrs.length;) {
    field.lastIndex = pos;
    const match = field.exec(attrs);
    if (!match || fields.has(match[1]!)) return null;
    fields.set(match[1]!, match[2]!);
    pos = field.lastIndex;
  }
  return { tag: header[1]!, fields };
}

function only(fields: Map<string, string>, allowed: string[]): boolean {
  return [...fields.keys()].every(key => allowed.includes(key));
}

/** A data-only subset, not an editor import: no external resources, scripts, transforms or collisions. */
export function serializeMeshLibrary(scene: string): Result {
  const meshes = new Map<string, Primitive>();
  const items: Item[] = [];
  const names = new Set<string>();
  let headerSeen = false;
  let rootSeen = false;
  let primitive: Primitive | undefined;
  let item: Item | undefined;

  for (const raw of scene.split(/\r?\n/)) {
    const line = sceneLine(raw);
    if (!line) continue;
    if (line.startsWith('[')) {
      const section = parseTag(line);
      if (!section) return unsupported('unrecognized scene section or attributes.');
      const { tag, fields } = section;
      primitive = undefined;
      item = undefined;
      if (tag === 'gd_scene') {
        if (headerSeen || fields.get('format') !== '3' || !only(fields, ['format', 'load_steps', 'uid']) ||
          (fields.has('load_steps') && !/^\d+$/.test(fields.get('load_steps')!)) ||
          (fields.has('uid') && !/^"uid:\/\/[a-z0-9]+"$/.test(fields.get('uid')!))) {
          return unsupported('expected a Godot format=3 scene header.');
        }
        headerSeen = true;
      } else if (!headerSeen) {
        return unsupported('missing scene header.');
      } else if (tag === 'sub_resource') {
        const id = /^"([A-Za-z0-9_-]+)"$/.exec(fields.get('id') ?? '')?.[1];
        const type = fields.get('type');
        if (rootSeen || !only(fields, ['type', 'id']) || !id || meshes.has(id) ||
          (type !== '"BoxMesh"' && type !== '"PlaneMesh"')) {
          return unsupported('expected uniquely named, embedded BoxMesh or PlaneMesh resources.');
        }
        primitive = { type: type === '"BoxMesh"' ? 'BoxMesh' : 'PlaneMesh' };
        meshes.set(id, primitive);
      } else {
        const name = /^"([\p{L}\p{N}_][\p{L}\p{N} _-]*)"$/u.exec(fields.get('name') ?? '')?.[1];
        if (!name || !only(fields, ['name', 'type', 'parent', 'unique_id']) ||
          (fields.has('unique_id') && !/^-?\d+$/.test(fields.get('unique_id')!))) {
          return unsupported('expected a plain named Node3D or MeshInstance3D.');
        }
        if (!rootSeen && fields.get('type') === '"Node3D"' && !fields.has('parent')) {
          rootSeen = true;
        } else if (rootSeen && fields.get('type') === '"MeshInstance3D"' && fields.get('parent') === '"."' && !names.has(name)) {
          item = { name };
          items.push(item);
          names.add(name);
        } else {
          return unsupported('only a Node3D root and uniquely named, direct MeshInstance3D children are supported.');
        }
      }
      continue;
    }
    if (primitive) {
      const size = /^size\s*=\s*Vector([23])\(([^()]*)\)$/.exec(line);
      const arity = primitive.type === 'BoxMesh' ? 3 : 2;
      const parts = size?.[2]?.split(',').map(s => s.trim());
      if (primitive.size || !size || Number(size[1]) !== arity || parts?.length !== arity ||
        !parts.every(s => decimal.test(s) && Number.isFinite(Math.fround(Number(s))) && Math.fround(Number(s)) > 0)) {
        return unsupported('only an optional positive finite primitive size is supported.');
      }
      primitive.size = parts.map(Number);
    } else if (item) {
      const id = /^mesh\s*=\s*SubResource\(\s*"([A-Za-z0-9_-]+)"\s*\)$/.exec(line)?.[1];
      if (item.mesh || !id || !meshes.has(id)) return unsupported('each item needs one local mesh reference and no other properties.');
      item.mesh = id;
    } else {
      return unsupported('unexpected scene or root properties.');
    }
  }
  if (!items.length || items.some(entry => !entry.mesh)) return unsupported('no complete mesh items to export.');

  // Number unique resources in first-use order. Several items can reference the same mesh.
  const references = new Map<string, string>();
  for (const entry of items) if (!references.has(entry.mesh!)) references.set(entry.mesh!, 'Mesh_' + (references.size + 1));
  const lines = ['[gd_resource type="MeshLibrary" load_steps=' + (references.size + 1) + ' format=3]', ''];
  for (const [sourceId, outId] of references) {
    const mesh = meshes.get(sourceId)!;
    lines.push('[sub_resource type="' + mesh.type + '" id="' + outId + '"]');
    if (mesh.size) lines.push('size = Vector' + mesh.size.length + '(' + mesh.size.join(', ') + ')');
    lines.push('');
  }
  lines.push('[resource]');
  items.forEach((entry, i) => {
    lines.push('item/' + i + '/name = ' + JSON.stringify(entry.name));
    lines.push('item/' + i + '/mesh = SubResource("' + references.get(entry.mesh!)! + '")');
  });
  return { ok: true, text: lines.join('\n') + '\n', itemCount: items.length };
}
