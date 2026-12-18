import { execa } from 'execa';
import { listSceneConnections, listSceneTags } from './scene-connections.js';
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  lstatSync,
  realpathSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  renameSync,
} from 'node:fs';
import { resolve, join, relative, sep, dirname } from 'node:path';
import type { GodotAdapterConfig } from './types.js';
import { serializeMeshLibrary } from './mesh-library-export.js';

/**
 * Godot headless-CLI adapter (Step 1 - read tier).
 *
 * This is the **CLI channel** of the Godot integration: it shells out to
 * `godot --headless` for version/engine probes and parses Godot project files
 * (`project.godot`, `*.tscn`) directly on disk for the read-only tools. It does
 * NOT need a running game or the editor open.
 *
 * Design notes:
 *  - A missing Godot binary is a normal, recoverable state. Pure file reads
 *    (`readScene`, `readProjectSettings`, `listProjectFiles`, `readFile`) work
 *    without the binary because they parse files directly. Engine-only probes
 *    (`version`) return a structured "not available" error instead of throwing.
 *  - Every path is resolved and guarded to stay inside the Godot project root,
 *    mirroring how the rest of FolderForge sandboxes file access.
 *  - No global state: one instance per call is fine; construction is cheap.
 */

export interface GodotCliResult<T> {
  ok: boolean;
  data?: T;
  error?: string;
}

export interface GodotVersionInfo {
  available: boolean;
  version?: string;
  path: string;
}

export interface GodotProjectInfo {
  projectRoot: string;
  name: string | null;
  /** Raw config_version from project.godot, if present. */
  configVersion: number | null;
  mainScene: string | null;
  hasProjectFile: boolean;
}

export interface GodotSceneNode {
  name: string;
  type: string | null;
  parent: string | null;
  /** The instanced scene path (res://...) when this node is a scene instance. */
  instance: string | null;
}

export interface GodotSceneInfo {
  path: string;
  resPath: string;
  nodeCount: number;
  nodes: GodotSceneNode[];
  /** ext_resource entries referenced by the scene. */
  resources: Array<{ type: string | null; path: string | null; id: string | null }>;
}

export interface GodotProjectFile {
  path: string;
  resPath: string;
  /** Adjacent .import file observed in this inventory; not evidence of a successful import. */
  importMetadataResPath?: string;
  size: number;
  kind: 'scene' | 'script' | 'resource' | 'asset' | 'other';
}

const KIND_BY_EXT: Record<string, GodotProjectFile['kind']> = {
  '.tscn': 'scene',
  '.scn': 'scene',
  '.gd': 'script',
  '.cs': 'script',
  '.tres': 'resource',
  '.res': 'resource',
  '.gdshader': 'resource',
  '.png': 'asset',
  '.jpg': 'asset',
  '.jpeg': 'asset',
  '.svg': 'asset',
  '.ogg': 'asset',
  '.wav': 'asset',
  '.mp3': 'asset',
  '.gltf': 'asset',
  '.glb': 'asset',
};

const DEFAULT_IGNORES = new Set(['.git', '.godot', '.import', 'node_modules']);

export class GodotCli {
  constructor(private readonly config: GodotAdapterConfig) {}

  /** Whether the Godot adapter is turned on in config. */
  isEnabled(): boolean {
    return this.config.enabled === true;
  }

  /**
   * Probe the Godot binary for its version. Returns `available: false` (not an
   * error) when the binary cannot be found or run, so callers can degrade
   * gracefully instead of treating a missing engine as a failure.
   */
  async version(timeoutMs = 15_000): Promise<GodotCliResult<GodotVersionInfo>> {
    const bin = this.config.godotPath || 'godot';
    try {
      const sub = await execa(bin, ['--headless', '--version'], {
        timeout: timeoutMs,
        reject: false,
      });
      // Some builds report their version and exit non-zero. A partial line
      // from an interrupted probe is never evidence of a completed launch.
      if (sub.exitCode !== undefined && !sub.timedOut && !sub.isCanceled && !sub.isMaxBuffer) {
        const version = parseVersion(sub.stdout) ?? parseVersion(sub.stderr);
        if (version) return { ok: true, data: { available: true, version, path: bin } };
      }
      return { ok: true, data: { available: false, path: bin } };
    } catch {
      // ENOENT / spawn failure -> not available, but this is a normal state.
      return { ok: true, data: { available: false, path: bin } };
    }
  }

  /**
   * Read high-level project metadata by parsing `project.godot`. Works without
   * the Godot binary.
   */
  readProjectInfo(projectRoot: string): GodotCliResult<GodotProjectInfo> {
    const root = resolve(projectRoot);
    const projectFileResult = this.safeResolve(projectRoot, 'project.godot');
    if (!projectFileResult.ok) return { ok: false, error: projectFileResult.error };
    const projectFile = projectFileResult.path;
    if (!existsSync(projectFile)) {
      return {
        ok: true,
        data: {
          projectRoot: root,
          name: null,
          configVersion: null,
          mainScene: null,
          hasProjectFile: false,
        },
      };
    }
    const text = readFileSync(projectFile, 'utf8');
    const { name, mainScene, configVersion } = projectFileMetadata(text);
    return {
      ok: true,
      data: {
        projectRoot: root,
        name,
        configVersion,
        mainScene,
        hasProjectFile: true,
      },
    };
  }

  /**
   * Parse a `.tscn` scene file into a flat node list + ext_resource references.
   * Pure file read; no engine required. Only the text-based `.tscn` format is
   * supported (binary `.scn` returns a clear error).
   */
  readScene(projectRoot: string, scenePath: string): GodotCliResult<GodotSceneInfo> {
    const abs = this.safeResolve(projectRoot, scenePath);
    if (!abs.ok) return { ok: false, error: abs.error };
    const file = abs.path;
    if (!existsSync(file)) return { ok: false, error: `Scene not found: ${scenePath}` };
    const extension = extOf(file);
    if (extension === '.scn') {
      return { ok: false, error: 'Binary .scn scenes are not supported; provide a text .tscn file.' };
    }
    if (extension !== '.tscn') {
      return { ok: false, error: 'Expected a text .tscn scene file.' };
    }
    const text = readFileSync(file, 'utf8');
    if (!hasSceneDeclaration(text)) return { ok: false, error: 'Expected a leading [gd_scene] declaration.' };

    const resources: GodotSceneInfo['resources'] = [];
    for (const tag of listSceneTags(text, 'ext_resource')) {
      const fields = sceneFields(tag);
      resources.push({
        type: sceneDisplayValue(fields.get('type')),
        path: sceneDisplayValue(fields.get('path')),
        id: fields.get('id') ?? null,
      });
    }

    const nodes: GodotSceneNode[] = [];
    for (const tag of listSceneTags(text, 'node')) {
      const fields = sceneFields(tag);
      const name = sceneDisplayValue(fields.get('name'));
      if (name === null) continue;
      nodes.push({
        name,
        type: sceneDisplayValue(fields.get('type')),
        parent: sceneDisplayValue(fields.get('parent')),
        instance: fields.get('instance') ?? null,
      });
    }

    return {
      ok: true,
      data: {
        path: file,
        resPath: toResPath(projectRoot, file),
        nodeCount: nodes.length,
        nodes,
        resources,
      },
    };
  }

  /**
   * Read the full text of `project.godot` plus its section names in file order. Works without
   * the engine.
   */
  readProjectSettings(projectRoot: string): GodotCliResult<{ raw: string; sections: string[] }> {
    const projectFileResult = this.safeResolve(projectRoot, 'project.godot');
    if (!projectFileResult.ok) return { ok: false, error: projectFileResult.error };
    const projectFile = projectFileResult.path;
    if (!existsSync(projectFile)) {
      return { ok: false, error: 'No project.godot found in the project root.' };
    }
    const raw = readFileSync(projectFile, 'utf8');
    const { sections } = projectFileMetadata(raw);
    return { ok: true, data: { raw, sections } };
  }

  /**
   * List project files (recursively), skipping VCS/import/cache dirs. Returns
   * res:// paths with a coarse kind classification.
   */
  listProjectFiles(projectRoot: string, subdir = ''): GodotCliResult<GodotProjectFile[]> {
    const base = this.safeResolve(projectRoot, subdir || '.');
    if (!base.ok) return { ok: false, error: base.error };
    const root = resolve(projectRoot);
    const out: GodotProjectFile[] = [];
    const walk = (dir: string): void => {
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        return;
      }
      for (const entry of entries) {
        if (DEFAULT_IGNORES.has(entry)) continue;
        const full = join(dir, entry);
        let st;
        try {
          st = lstatSync(full);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          walk(full);
        } else if (st.isFile()) {
          const ext = extOf(entry);
          out.push({
            path: full,
            resPath: toResPath(root, full),
            size: st.size,
            kind: KIND_BY_EXT[ext] ?? 'other',
          });
        }
      }
    };
    walk(base.path);
    // Link only ordinary files already present in this scan, never read or follow a sidecar.
    const sidecars = new Set(out.filter(file => file.resPath.endsWith('.import')).map(file => file.resPath));
    for (const file of out) {
      if (file.resPath.endsWith('.import')) continue;
      const sidecar = file.resPath + '.import';
      if (sidecars.has(sidecar)) file.importMetadataResPath = sidecar;
    }
    out.sort((a, b) => a.resPath.localeCompare(b.resPath));
    return { ok: true, data: out };
  }

  /** Read a UTF-8 text file from inside the project. */
  readFile(projectRoot: string, filePath: string, maxBytes = 200_000): GodotCliResult<{ resPath: string; content: string; truncated: boolean }> {
    const abs = this.safeResolve(projectRoot, filePath);
    if (!abs.ok) return { ok: false, error: abs.error };
    if (!existsSync(abs.path)) return { ok: false, error: `File not found: ${filePath}` };
    const buf = readFileSync(abs.path);
    const truncated = buf.length > maxBytes;
    return {
      ok: true,
      data: {
        resPath: toResPath(projectRoot, abs.path),
        content: buf.subarray(0, maxBytes).toString('utf8'),
        truncated,
      },
    };
  }

  // -------------------------------------------------------------------------
  // Step 2 - headless edit tier. All of these mutate files on disk inside the
  // project root (guarded by safeResolve). They are text-based edits to the
  // Godot `.tscn` / `project.godot` / source files, so they need no running
  // engine or editor. Risk bands (HIGH, plus CRITICAL for delete/script) are
  // declared in src/policy/risk.ts and gated by the normal pipeline.
  // -------------------------------------------------------------------------

  /** Write a UTF-8 text file, creating parent dirs. Refuses to clobber unless overwrite. */
  writeFile(
    projectRoot: string,
    filePath: string,
    content: string,
    overwrite = true
  ): GodotCliResult<{ resPath: string; bytes: number; created: boolean }> {
    const abs = this.safeResolve(projectRoot, filePath);
    if (!abs.ok) return { ok: false, error: abs.error };
    const existed = existsSync(abs.path);
    if (existed && !overwrite) {
      return { ok: false, error: `File exists (pass overwrite=true to replace): ${filePath}` };
    }
    mkdirSync(dirname(abs.path), { recursive: true });
    writeFileSync(abs.path, content, 'utf8');
    return {
      ok: true,
      data: { resPath: toResPath(projectRoot, abs.path), bytes: Buffer.byteLength(content), created: !existed },
    };
  }

  /** Delete a file (CRITICAL). Refuses directories to avoid mass deletion. */
  deleteFile(projectRoot: string, filePath: string): GodotCliResult<{ resPath: string }> {
    const abs = this.safeResolve(projectRoot, filePath);
    if (!abs.ok) return { ok: false, error: abs.error };
    if (!existsSync(abs.path)) return { ok: false, error: `File not found: ${filePath}` };
    if (statSync(abs.path).isDirectory()) {
      return { ok: false, error: `Refusing to delete a directory: ${filePath}` };
    }
    rmSync(abs.path);
    return { ok: true, data: { resPath: toResPath(projectRoot, abs.path) } };
  }

  /** Create a directory (recursive). */
  createDirectory(projectRoot: string, dirPath: string): GodotCliResult<{ resPath: string; created: boolean }> {
    const abs = this.safeResolve(projectRoot, dirPath);
    if (!abs.ok) return { ok: false, error: abs.error };
    const existed = existsSync(abs.path);
    mkdirSync(abs.path, { recursive: true });
    return { ok: true, data: { resPath: toResPath(projectRoot, abs.path), created: !existed } };
  }

  /** Rename/move a file inside the project. Refuses to clobber unless overwrite. */
  renameFile(
    projectRoot: string,
    from: string,
    to: string,
    overwrite = false
  ): GodotCliResult<{ from: string; to: string }> {
    const src = this.safeResolve(projectRoot, from);
    if (!src.ok) return { ok: false, error: src.error };
    const dst = this.safeResolve(projectRoot, to);
    if (!dst.ok) return { ok: false, error: dst.error };
    if (!existsSync(src.path)) return { ok: false, error: `Source not found: ${from}` };
    if (existsSync(dst.path) && !overwrite) {
      return { ok: false, error: `Destination exists (pass overwrite=true): ${to}` };
    }
    mkdirSync(dirname(dst.path), { recursive: true });
    renameSync(src.path, dst.path);
    return {
      ok: true,
      data: { from: toResPath(projectRoot, src.path), to: toResPath(projectRoot, dst.path) },
    };
  }

  /**
   * Create a new `.tscn` scene with a single root node. Refuses to clobber
   * unless overwrite. The format is the minimal valid text scene Godot 4 emits.
   */
  createScene(
    projectRoot: string,
    scenePath: string,
    rootName = 'Root',
    rootType = 'Node',
    overwrite = false
  ): GodotCliResult<{ resPath: string }> {
    const abs = this.safeResolve(projectRoot, scenePath);
    if (!abs.ok) return { ok: false, error: abs.error };
    if (!abs.path.endsWith('.tscn')) {
      return { ok: false, error: 'Scene path must end in .tscn' };
    }
    if (existsSync(abs.path) && !overwrite) {
      return { ok: false, error: `Scene exists (pass overwrite=true): ${scenePath}` };
    }
    const body = `[gd_scene format=3]\n\n[node name="${rootName}" type="${rootType}"]\n`;
    mkdirSync(dirname(abs.path), { recursive: true });
    writeFileSync(abs.path, body, 'utf8');
    return { ok: true, data: { resPath: toResPath(projectRoot, abs.path) } };
  }

  /** Append a node to a scene under `parent` (default the root, ".") . */
  addNode(
    projectRoot: string,
    scenePath: string,
    name: string,
    type: string,
    parent = '.'
  ): GodotCliResult<{ resPath: string; nodeCount: number }> {
    const loaded = this.loadScene(projectRoot, scenePath);
    if (!loaded.ok) return { ok: false, error: loaded.error };
    let text = loaded.text;
    if (new RegExp(`\\[node name="${escapeRe(name)}"[^\\]]*parent="${escapeRe(parent)}"`).test(text)) {
      return { ok: false, error: `Node "${name}" already exists under parent "${parent}".` };
    }
    const block = `\n[node name="${name}" type="${type}" parent="${parent}"]\n`;
    text = `${text.replace(/\s*$/, '')}\n${block}`;
    writeFileSync(loaded.path, text, 'utf8');
    const count = (text.match(/^\[node\s/gm) ?? []).length;
    return { ok: true, data: { resPath: toResPath(projectRoot, loaded.path), nodeCount: count } };
  }

  /** Remove a node block (and its property lines) by name. */
  removeSceneNode(
    projectRoot: string,
    scenePath: string,
    name: string
  ): GodotCliResult<{ resPath: string; removed: boolean }> {
    const loaded = this.loadScene(projectRoot, scenePath);
    if (!loaded.ok) return { ok: false, error: loaded.error };
    const blockRe = new RegExp(
      `\\n?\\[node name="${escapeRe(name)}"[^\\]]*\\][^\\[]*`,
      'm'
    );
    if (!blockRe.test(loaded.text)) {
      return { ok: false, error: `Node "${name}" not found in ${scenePath}.` };
    }
    const text = loaded.text.replace(blockRe, '\n');
    writeFileSync(loaded.path, text.replace(/\n{3,}/g, '\n\n'), 'utf8');
    return { ok: true, data: { resPath: toResPath(projectRoot, loaded.path), removed: true } };
  }

  /** Set/replace a property line inside a node block. */
  modifySceneNode(
    projectRoot: string,
    scenePath: string,
    name: string,
    property: string,
    value: string
  ): GodotCliResult<{ resPath: string }> {
    const loaded = this.loadScene(projectRoot, scenePath);
    if (!loaded.ok) return { ok: false, error: loaded.error };
    const updated = upsertNodeProperty(loaded.text, name, property, value);
    if (updated === null) return { ok: false, error: `Node "${name}" not found in ${scenePath}.` };
    writeFileSync(loaded.path, updated, 'utf8');
    return { ok: true, data: { resPath: toResPath(projectRoot, loaded.path) } };
  }

  /**
   * Attach a script (res:// path) to a node: ensure an ext_resource entry for
   * the script, then set `script = ExtResource("id")` on the node block.
   */
  attachScript(
    projectRoot: string,
    scenePath: string,
    name: string,
    scriptResPath: string
  ): GodotCliResult<{ resPath: string; scriptId: string }> {
    const loaded = this.loadScene(projectRoot, scenePath);
    if (!loaded.ok) return { ok: false, error: loaded.error };
    let text = loaded.text;
    // Reuse an existing ext_resource for this script, else create one.
    let id = existingSceneResource(text, scriptResPath, 'Script');
    if (id === false) return { ok: false, error: 'Existing resource type is incompatible with Script.' };
    if (id === null) {
      id = `${nextExtId(text)}_${randomTag()}`;
      const extLine = `[ext_resource type="Script" path="${scriptResPath}" id="${id}"]`;
      const inserted = insertExtResource(text, extLine);
      if (!inserted) return { ok: false, error: 'Expected a leading [gd_scene] declaration on its own line.' };
      text = inserted;
    }
    const updated = upsertNodeProperty(text, name, 'script', `ExtResource("${id}")`);
    if (updated === null) return { ok: false, error: `Node "${name}" not found in ${scenePath}.` };
    writeFileSync(loaded.path, withLoadSteps(updated), 'utf8');
    return { ok: true, data: { resPath: toResPath(projectRoot, loaded.path), scriptId: id } };
  }

  /**
   * Create a GDScript file (CRITICAL - it is executable code). Writes a minimal
   * `extends <base>` stub unless explicit content is supplied.
   */
  createScript(
    projectRoot: string,
    scriptPath: string,
    opts: { extends?: string; content?: string; overwrite?: boolean } = {}
  ): GodotCliResult<{ resPath: string }> {
    const abs = this.safeResolve(projectRoot, scriptPath);
    if (!abs.ok) return { ok: false, error: abs.error };
    if (!abs.path.endsWith('.gd')) return { ok: false, error: 'Script path must end in .gd' };
    if (existsSync(abs.path) && !opts.overwrite) {
      return { ok: false, error: `Script exists (pass overwrite=true): ${scriptPath}` };
    }
    const content = opts.content ?? `extends ${opts.extends ?? 'Node'}\n\n\nfunc _ready() -> void:\n\tpass\n`;
    mkdirSync(dirname(abs.path), { recursive: true });
    writeFileSync(abs.path, content, 'utf8');
    return { ok: true, data: { resPath: toResPath(projectRoot, abs.path) } };
  }

  /**
   * Create a text `.tres` resource with a [resource] section and optional
   * scalar/string properties.
   */
  createResource(
    projectRoot: string,
    resPath: string,
    type: string,
    properties: Record<string, unknown> = {},
    overwrite = false
  ): GodotCliResult<{ resPath: string }> {
    const abs = this.safeResolve(projectRoot, resPath);
    if (!abs.ok) return { ok: false, error: abs.error };
    if (!abs.path.endsWith('.tres')) return { ok: false, error: 'Resource path must end in .tres' };
    if (existsSync(abs.path) && !overwrite) {
      return { ok: false, error: `Resource exists (pass overwrite=true): ${resPath}` };
    }
    const props = Object.entries(properties)
      .map(([k, v]) => `${k} = ${serializeValue(v)}`)
      .join('\n');
    const body = `[gd_resource type="${type}" format=3]\n\n[resource]\n${props ? `${props}\n` : ''}`;
    mkdirSync(dirname(abs.path), { recursive: true });
    writeFileSync(abs.path, body, 'utf8');
    return { ok: true, data: { resPath: toResPath(projectRoot, abs.path) } };
  }

  /**
   * Set a `key=value` setting in `project.godot` under the given section,
   * creating the section/key if needed. `value` is written verbatim if it
   * already looks like a Godot literal, else quoted as a string.
   */
  modifyProjectSettings(
    projectRoot: string,
    section: string,
    key: string,
    value: string
  ): GodotCliResult<{ section: string; key: string }> {
    const projectFileResult = this.safeResolve(projectRoot, 'project.godot');
    if (!projectFileResult.ok) return { ok: false, error: projectFileResult.error };
    const projectFile = projectFileResult.path;
    if (!existsSync(projectFile)) return { ok: false, error: 'No project.godot found in the project root.' };
    const literal = looksLikeLiteral(value) ? value : `"${value}"`;
    const updated = upsertIniKey(readFileSync(projectFile, 'utf8'), section, key, literal);
    writeFileSync(projectFile, updated, 'utf8');
    return { ok: true, data: { section, key } };
  }

  /**
   * Scan a directory (non-recursive by default, one level deep) for Godot
   * projects - any immediate subdirectory containing a `project.godot`. The
   * search root itself is included when it is a project. No engine required.
   */
  listProjects(searchDir: string): GodotCliResult<{ root: string; projects: { path: string; name: string }[] }> {
    const root = resolve(searchDir);
    if (!existsSync(root) || !statSync(root).isDirectory()) {
      return { ok: false, error: `Not a directory: ${searchDir}` };
    }
    const found: { path: string; name: string }[] = [];
    const consider = (dir: string): void => {
      const pf = join(dir, 'project.godot');
      if (existsSync(pf)) {
        const info = this.readProjectInfo(dir);
        found.push({ path: dir, name: info.ok ? (info.data?.name ?? '') : '' });
      }
    };
    consider(root);
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) {
        consider(join(root, entry.name));
      }
    }
    return { ok: true, data: { root, projects: found } };
  }

  /**
   * Create a new Godot project: make the directory (if needed) and write a
   * minimal valid `project.godot` (config_version 5, the Godot 4.x format).
   * Refuses to clobber an existing project unless `overwrite`. No engine
   * required - the file is the canonical bootstrap Godot itself accepts.
   */
  createProject(
    targetDir: string,
    name: string,
    opts: { features?: string; mainScene?: string; overwrite?: boolean } = {}
  ): GodotCliResult<{ projectRoot: string; projectFile: string; created: boolean }> {
    const root = resolve(targetDir);
    const projectFile = join(root, 'project.godot');
    const existed = existsSync(projectFile);
    if (existed && !opts.overwrite) {
      return { ok: false, error: `A project.godot already exists at ${targetDir} (pass overwrite=true).` };
    }
    let mainLine = '';
    if (opts.mainScene) {
      const scene = mainSceneSetting(opts.mainScene);
      if (!scene.ok) return scene;
      mainLine = `run/main_scene="${scene.resPath}"\n`;
    }
    mkdirSync(root, { recursive: true });
    const features = opts.features ?? '4.4';
    const body =
      `; Engine configuration file.\n` +
      `; Generated by FolderForge.\n\n` +
      `config_version=5\n\n` +
      `[application]\n\n` +
      `config/name=${projectString(name)}\n` +
      mainLine +
      `config/features=PackedStringArray(${projectString(features)})\n`;
    writeFileSync(projectFile, body, 'utf8');
    return { ok: true, data: { projectRoot: root, projectFile, created: !existed } };
  }

  /**
   * "Save" a text `.tscn` scene: validate it loads and rewrite it normalized.
   * For text scenes this is an idempotent round-trip (no engine needed); it is
   * the headless equivalent of a save so callers can confirm a scene is valid.
   */
  saveScene(projectRoot: string, scenePath: string): GodotCliResult<{ resPath: string; nodeCount: number }> {
    const loaded = this.loadScene(projectRoot, scenePath);
    if (!loaded.ok) return { ok: false, error: loaded.error };
    writeFileSync(loaded.path, loaded.text, 'utf8');
    const count = (loaded.text.match(/^\[node\s/gm) ?? []).length;
    return { ok: true, data: { resPath: toResPath(projectRoot, loaded.path), nodeCount: count } };
  }

  /**
   * Read the `uid="uid://..."` token from a text scene/resource header, when
   * present (Godot 4.4+ writes one). Returns `uid: null` when the file predates
   * UIDs or has none. No engine required.
   */
  getUid(projectRoot: string, filePath: string): GodotCliResult<{ resPath: string; uid: string | null }> {
    const abs = this.safeResolve(projectRoot, filePath);
    if (!abs.ok) return { ok: false, error: abs.error };
    if (!existsSync(abs.path)) return { ok: false, error: `File not found: ${filePath}` };
    const head = readFileSync(abs.path, 'utf8').slice(0, 2000);
    // Only the first tag identifies this file. A UID on a later ext_resource identifies a dependency.
    const tokens = (head.match(/;[^\r\n]*|"(?:\\[\s\S]|[^"\\])*(?:"|$)|[[\]{}()=]|[^\s";[\]{}()=]+/g) ?? [])
      .filter(token => !token.startsWith(';'));
    let uid: string | null = null;
    if (tokens[0] === '[' && (tokens[1] === 'gd_scene' || tokens[1] === 'gd_resource')) {
      let depth = 0;
      for (let i = 2; i < tokens.length; i++) {
        const token = tokens[i]!;
        if (depth === 0 && token === ']') break;
        if (token === '[' || token === '{' || token === '(') depth++;
        else if (token === ']' || token === '}' || token === ')') depth--;
        else if (depth === 0 && token === 'uid' && tokens[i + 1] === '=') {
          const value = tokens[i + 2] ?? '';
          const id = value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
          uid = /^uid:\/\/[^"\s\]]+$/.test(id) ? id : null;
          break;
        }
      }
    }
    return { ok: true, data: { resPath: toResPath(projectRoot, abs.path), uid } };
  }

  /**
   * Add/remove an autoload (singleton) entry in `project.godot` under
   * `[autoload]`. `op`: `add` writes `name="*res://path"` (the leading `*`
   * enables the singleton), `remove` deletes the key. No engine required.
   */
  manageAutoloads(
    projectRoot: string,
    op: 'add' | 'remove',
    name: string,
    scriptPath?: string
  ): GodotCliResult<{ autoload: string; op: string }> {
    if (op === 'add') {
      if (!scriptPath) return { ok: false, error: 'scriptPath is required to add an autoload.' };
      const res = scriptPath.startsWith('res://') ? scriptPath : `res://${scriptPath.replace(/^\.?\//, '')}`;
      const r = this.modifyProjectSettings(projectRoot, 'autoload', name, `"*${res}"`);
      if (!r.ok) return { ok: false, error: r.error ?? 'Godot operation failed' };
      return { ok: true, data: { autoload: name, op } };
    }
    const r = this.removeProjectKey(projectRoot, 'autoload', name);
    if (!r.ok) return { ok: false, error: r.error ?? 'Godot operation failed' };
    return { ok: true, data: { autoload: name, op } };
  }

  /**
   * Define an input action in `project.godot` under `[input]`. Writes a Godot
   * InputMap entry with the given physical key/button events. No engine needed.
   */
  manageInputMap(
    projectRoot: string,
    op: 'add' | 'remove',
    action: string,
    keys: string[] = []
  ): GodotCliResult<{ action: string; op: string }> {
    const resolved = this.safeResolve(projectRoot, 'project.godot');
    if (!resolved.ok) return { ok: false, error: resolved.error };
    if (!existsSync(resolved.path)) return { ok: false, error: 'No project.godot found in the project root.' };
    const text = readFileSync(resolved.path, 'utf8');
    const location = locateInputAction(text, action);
    if (location === false) return { ok: false, error: 'Input action is not a complete dictionary; project.godot was not changed.' };
    if (op === 'remove') {
      if ('entry' in location) {
        const { lineStart, lineEnd } = location.entry;
        writeFileSync(resolved.path, text.slice(0, lineStart) + text.slice(lineEnd), 'utf8');
      }
    } else {
      const events = keys.map((k) => `Object(InputEventKey,"keycode":${JSON.stringify(k)})`).join(', ');
      const literal = `{\n"deadzone": 0.5,\n"events": [${events}]\n}`;
      // This generated Variant is a dictionary, not a string to auto-quote.
      if ('entry' in location) {
        const { valueStart, valueEnd } = location.entry;
        writeFileSync(resolved.path, text.slice(0, valueStart) + literal + text.slice(valueEnd), 'utf8');
      } else {
        const at = location.insertAt ?? text.length;
        const before = text.slice(0, at);
        const eol = text.includes('\r\n') ? '\r\n' : '\n';
        const separator = before && !before.endsWith('\n') ? eol : '';
        const header = location.insertAt === null ? `${eol}[input]${eol}${eol}` : '';
        writeFileSync(resolved.path, `${before}${separator}${header}${action}=${literal}${eol}${text.slice(at)}`, 'utf8');
      }
    }
    return { ok: true, data: { action, op } };
  }

  /**
   * Register a translation `.po`/`.translation` file in `project.godot` under
   * `[internationalization]` `locale/translations`. No engine needed.
   */
  manageTranslations(
    projectRoot: string,
    files: string[]
  ): GodotCliResult<{ count: number }> {
    const list = files
      .map((f) => `"${f.startsWith('res://') ? f : `res://${f.replace(/^\.?\//, '')}"`}`)
      .join(', ');
    const r = this.modifyProjectSettings(
      projectRoot,
      'internationalization',
      'locale/translations',
      `PackedStringArray(${list})`
    );
    if (!r.ok) return { ok: false, error: r.error ?? 'Godot operation failed' };
    return { ok: true, data: { count: files.length } };
  }

  /**
   * Name a 2D or 3D physics/render layer in `project.godot` under `[layer_names]`.
   * `kind` selects the layer group (e.g. `2d_physics`, `3d_render`). No engine.
   */
  manageLayers(
    projectRoot: string,
    kind: string,
    index: number,
    name: string
  ): GodotCliResult<{ key: string }> {
    const key = `${kind}/layer_${index}`;
    const r = this.modifyProjectSettings(projectRoot, 'layer_names', key, `"${name}"`);
    if (!r.ok) return { ok: false, error: r.error ?? 'Godot operation failed' };
    return { ok: true, data: { key } };
  }

  /**
   * Enable/disable an editor plugin in `project.godot` under
   * `[editor_plugins]` `enabled`. This is a coarse text edit of the enabled
   * PackedStringArray. No engine needed.
   */
  managePlugins(
    projectRoot: string,
    op: 'enable' | 'disable',
    pluginPath: string
  ): GodotCliResult<{ plugin: string; op: string }> {
    const projectFileResult = this.safeResolve(projectRoot, 'project.godot');
    if (!projectFileResult.ok) return { ok: false, error: projectFileResult.error };
    const projectFile = projectFileResult.path;
    if (!existsSync(projectFile)) return { ok: false, error: 'No project.godot found in the project root.' };
    const res = pluginPath.startsWith('res://') ? pluginPath : `res://addons/${pluginPath}/plugin.cfg`;
    const text = readFileSync(projectFile, 'utf8');
    const current = matchValue(text, /enabled\s*=\s*PackedStringArray\(([^)]*)\)/);
    const items = current
      ? current.split(',').map((s) => s.trim().replace(/^"|"$/g, '')).filter(Boolean)
      : [];
    const set = new Set(items);
    if (op === 'enable') set.add(res);
    else set.delete(res);
    const literal = `PackedStringArray(${[...set].map((i) => `"${i}"`).join(', ')})`;
    writeFileSync(projectFile, upsertIniKey(text, 'editor_plugins', 'enabled', literal), 'utf8');
    return { ok: true, data: { plugin: res, op } };
  }

  /**
   * Set a `key=value` in `export_presets.cfg` under a `[preset.N]`-style
   * section, creating the file/section/key as needed. This is the headless
   * way to script export presets without opening the editor. No engine needed.
   */
  setExportPreset(
    projectRoot: string,
    section: string,
    key: string,
    value: string
  ): GodotCliResult<{ section: string; key: string }> {
    const fileResult = this.safeResolve(projectRoot, 'export_presets.cfg');
    if (!fileResult.ok) return { ok: false, error: fileResult.error };
    const file = fileResult.path;
    // Preset identifiers and paths are strings, even when a label such as
    // Linux(Release) or 0012 resembles a Variant. Preserve prequoted input.
    const textField = /^preset\.\d+$/.test(section) && ['name', 'platform', 'export_path'].includes(key);
    const raw = textField ? /^"(?:[^"\\\r\n]|\\.)*"$/.test(value.trim()) : looksLikeLiteral(value);
    const literal = raw ? value : JSON.stringify(value);
    const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
    writeFileSync(file, upsertIniKey(text, section, key, literal), 'utf8');
    return { ok: true, data: { section, key } };
  }

  /** Remove a `key` from a `[section]` of `project.godot`. */
  private removeProjectKey(
    projectRoot: string,
    section: string,
    key: string
  ): GodotCliResult<{ removed: boolean }> {
    const projectFileResult = this.safeResolve(projectRoot, 'project.godot');
    if (!projectFileResult.ok) return { ok: false, error: projectFileResult.error };
    const projectFile = projectFileResult.path;
    if (!existsSync(projectFile)) return { ok: false, error: 'No project.godot found in the project root.' };
    const text = readFileSync(projectFile, 'utf8');
    const lineRe = new RegExp(`^${escapeRe(key)}\\s*=.*$\\n?`, 'm');
    if (!lineRe.test(text)) return { ok: true, data: { removed: false } };
    writeFileSync(projectFile, text.replace(lineRe, ''), 'utf8');
    return { ok: true, data: { removed: true } };
  }

  /** Convenience: set `application/run/main_scene` in project.godot. */
  setMainScene(projectRoot: string, scenePath: string): GodotCliResult<{ mainScene: string }> {
    const resolved = this.safeResolve(projectRoot, 'project.godot');
    if (!resolved.ok) return { ok: false, error: resolved.error };
    if (!existsSync(resolved.path)) return { ok: false, error: 'No project.godot found in the project root.' };
    const scene = mainSceneSetting(scenePath);
    if (!scene.ok) return scene;
    const { resPath } = scene;
    const raw = readFileSync(resolved.path, 'utf8');
    const { mainSceneRange, applicationHeaderEnd } = projectFileMetadata(raw);
    let updated: string;
    if (mainSceneRange === 'unsupported') {
      return { ok: false, error: 'The effective main scene is not a supported string; project.godot was not changed.' };
    }
    if (mainSceneRange) {
      // Replace only the winning string, preserving comments, indentation and shadowed settings.
      const [start, end] = mainSceneRange;
      updated = raw.slice(0, start) + resPath + raw.slice(end);
    } else {
      const eol = raw.includes('\r\n') ? '\r\n' : '\n';
      const line = `run/main_scene="${resPath}"`;
      updated = applicationHeaderEnd === null
        ? `${raw}${eol}[application]${eol}${line}${eol}`
        : raw.slice(0, applicationHeaderEnd) + eol + line + raw.slice(applicationHeaderEnd);
    }
    if (projectFileMetadata(updated).mainScene !== resPath) {
      return { ok: false, error: 'Could not locate a complete main scene setting; project.godot was not changed.' };
    }
    writeFileSync(resolved.path, updated, 'utf8');
    return { ok: true, data: { mainScene: resPath } };
  }

  // --- Step 5d: remaining editor/scene helpers ----------------------------

  /**
   * Attach a 2D/3D texture to a sprite-like node in a scene (Family 2). Ensures
   * an `ext_resource type="Texture2D"` entry for the texture, then sets the
   * given `property` (default `texture`) to `ExtResource("id")` on the node.
   */
  loadSprite(
    projectRoot: string,
    scenePath: string,
    nodeName: string,
    texturePath: string,
    property = 'texture'
  ): GodotCliResult<{ resPath: string; textureId: string }> {
    const loaded = this.loadScene(projectRoot, scenePath);
    if (!loaded.ok) return { ok: false, error: loaded.error };
    let text = loaded.text;
    let id = existingSceneResource(text, texturePath, 'Texture2D');
    if (id === false) return { ok: false, error: 'Existing resource type is incompatible with Texture2D.' };
    if (id === null) {
      id = `${nextExtId(text)}_${randomTag()}`;
      const extLine = `[ext_resource type="Texture2D" path="${texturePath}" id="${id}"]`;
      const inserted = insertExtResource(text, extLine);
      if (!inserted) return { ok: false, error: 'Expected a leading [gd_scene] declaration on its own line.' };
      text = inserted;
    }
    const updated = upsertNodeProperty(text, nodeName, property, `ExtResource("${id}")`);
    if (updated === null) return { ok: false, error: `Node "${nodeName}" not found in ${scenePath}.` };
    writeFileSync(loaded.path, withLoadSteps(updated), 'utf8');
    return { ok: true, data: { resPath: toResPath(projectRoot, loaded.path), textureId: id } };
  }
  /** Serialize a supported embedded primitive scene to a text MeshLibrary; no native import is performed. */
  exportMeshLibrary(
    projectRoot: string,
    scenePath: string,
    outPath: string,
    overwrite = false
  ): GodotCliResult<{ resPath: string; source: string; itemCount: number }> {
    const src = this.loadScene(projectRoot, scenePath);
    if (!src.ok) return { ok: false, error: src.error };
    const abs = this.safeResolve(projectRoot, outPath);
    if (!abs.ok) return { ok: false, error: abs.error };
    if (!abs.path.endsWith('.tres')) {
      return { ok: false, error: 'Offline MeshLibrary export writes text .tres only; .res and .meshlib are not supported.' };
    }
    if (existsSync(abs.path) && !overwrite) {
      return { ok: false, error: `Output exists (pass overwrite=true): ${outPath}` };
    }
    const library = serializeMeshLibrary(src.text);
    if (!library.ok) return { ok: false, error: library.error };
    mkdirSync(dirname(abs.path), { recursive: true });
    writeFileSync(abs.path, library.text, 'utf8');
    return { ok: true, data: { resPath: toResPath(projectRoot, abs.path), source: toResPath(projectRoot, src.path), itemCount: library.itemCount } };
  }

  /**
   * Manage `[connection]` entries in a `.tscn` (Family 24).
   *  - `connect`: append a signal connection (requires signal/from/to/method).
   *  - `disconnect`: remove the matching connection line.
   *  - `list`: return all connections found in the scene.
   */
  manageSceneSignals(
    projectRoot: string,
    scenePath: string,
    op: 'connect' | 'disconnect' | 'list',
    spec: { signal?: string | undefined; from?: string | undefined; to?: string | undefined; method?: string | undefined } = {}
  ): GodotCliResult<{ resPath: string; connections: string[]; op: string }> {
    const loaded = this.loadScene(projectRoot, scenePath);
    if (!loaded.ok) return { ok: false, error: loaded.error };

    const resPath = toResPath(projectRoot, loaded.path);
    if (op === 'list') {
      return { ok: true, data: { resPath, op, connections: listSceneConnections(loaded.text) } };
    }
    const { signal, from, to, method } = spec;
    if (!signal || !from || !to || !method) {
      return { ok: false, error: 'signal, from, to, and method are required.' };
    }
    const line = `[connection signal="${signal}" from="${from}" to="${to}" method="${method}"]`;
    if (op === 'connect') {
      const text = `${loaded.text.replace(/\s*$/, '')}\n\n${line}\n`;
      writeFileSync(loaded.path, text, 'utf8');
      return { ok: true, data: { resPath, op, connections: listSceneConnections(text) } };
    }
    // disconnect
    const re = new RegExp(`\\n?${escapeRe(line)}\\n?`);
    if (!re.test(loaded.text)) return { ok: false, error: 'No matching connection to disconnect.' };
    const text = loaded.text.replace(re, '\n').replace(/\n{3,}/g, '\n\n');
    writeFileSync(loaded.path, text, 'utf8');
    return { ok: true, data: { resPath, op, connections: listSceneConnections(text) } };
  }

  /**
   * Create or overwrite a shader file (Family 24, CRITICAL - it is executable
   * GPU code). Writes a minimal canvas_item stub unless explicit content is
   * supplied. Accepts `.gdshader` (text) only.
   */
  manageShader(
    projectRoot: string,
    shaderPath: string,
    opts: { content?: string | undefined; shaderType?: string | undefined; overwrite?: boolean | undefined } = {}
  ): GodotCliResult<{ resPath: string }> {
    const abs = this.safeResolve(projectRoot, shaderPath);
    if (!abs.ok) return { ok: false, error: abs.error };
    if (!abs.path.endsWith('.gdshader')) return { ok: false, error: 'Shader path must end in .gdshader' };
    if (existsSync(abs.path) && !opts.overwrite) {
      return { ok: false, error: `Shader exists (pass overwrite=true): ${shaderPath}` };
    }
    const content =
      opts.content ??
      `shader_type ${opts.shaderType ?? 'canvas_item'};\n\nvoid fragment() {\n\t// COLOR = texture(TEXTURE, UV);\n}\n`;
    mkdirSync(dirname(abs.path), { recursive: true });
    writeFileSync(abs.path, content, 'utf8');
    return { ok: true, data: { resPath: toResPath(projectRoot, abs.path) } };
  }

  /**
   * Create or update a Theme resource (Family 24). With no `properties` it
   * bootstraps an empty `.tres` Theme; with properties it upserts scalar/string
   * entries into the `[resource]` section.
   */
  manageThemeResource(
    projectRoot: string,
    resPath: string,
    properties: Record<string, unknown> = {},
    overwrite = false
  ): GodotCliResult<{ resPath: string }> {
    const abs = this.safeResolve(projectRoot, resPath);
    if (!abs.ok) return { ok: false, error: abs.error };
    if (!abs.path.endsWith('.tres')) return { ok: false, error: 'Theme resource path must end in .tres' };
    if (!existsSync(abs.path)) {
      const created = this.createResource(projectRoot, resPath, 'Theme', properties, overwrite);
      return created;
    }
    // Existing theme: upsert each property in the [resource] section.
    let text = readFileSync(abs.path, 'utf8');
    for (const [k, v] of Object.entries(properties)) {
      text = upsertResourceProperty(text, k, serializeValue(v));
    }
    writeFileSync(abs.path, text, 'utf8');
    return { ok: true, data: { resPath: toResPath(projectRoot, abs.path) } };
  }

  /**
   * Generic text-resource management (Family 24).
   *  - `create`: delegate to {@link createResource} (a typed `.tres`).
   *  - `set`: upsert a `key = value` in an existing resource's `[resource]` block.
   *  - `read`: return the raw resource text.
   */
  manageResource(
    projectRoot: string,
    op: 'create' | 'set' | 'read',
    resPath: string,
    opts: { type?: string | undefined; key?: string | undefined; value?: unknown; overwrite?: boolean | undefined } = {}
  ): GodotCliResult<{ resPath: string; content?: string }> {
    const abs = this.safeResolve(projectRoot, resPath);
    if (!abs.ok) return { ok: false, error: abs.error };
    if (op === 'create') {
      if (!opts.type) return { ok: false, error: 'type is required to create a resource.' };
      return this.createResource(projectRoot, resPath, opts.type, {}, opts.overwrite ?? false);
    }
    if (!existsSync(abs.path)) return { ok: false, error: `Resource not found: ${resPath}` };
    if (!abs.path.endsWith('.tres')) return { ok: false, error: 'Only text .tres resources can be read or updated.' };
    if (op === 'read') {
      return { ok: true, data: { resPath: toResPath(projectRoot, abs.path), content: readFileSync(abs.path, 'utf8') } };
    }
    // set
    if (!opts.key) return { ok: false, error: 'key is required for op "set".' };
    const text = upsertResourceProperty(readFileSync(abs.path, 'utf8'), opts.key, serializeValue(opts.value));
    writeFileSync(abs.path, text, 'utf8');
    return { ok: true, data: { resPath: toResPath(projectRoot, abs.path) } };
  }

  /** Load a `.tscn` for editing: resolve, existence + text-format guard, read. */
  private loadScene(
    projectRoot: string,
    scenePath: string
  ): { ok: true; path: string; text: string } | { ok: false; error: string } {
    const abs = this.safeResolve(projectRoot, scenePath);
    if (!abs.ok) return { ok: false, error: abs.error };
    if (!existsSync(abs.path)) return { ok: false, error: `Scene not found: ${scenePath}` };
    if (!abs.path.endsWith('.tscn')) {
      return { ok: false, error: 'Only text .tscn scenes can be edited.' };
    }
    return { ok: true, path: abs.path, text: readFileSync(abs.path, 'utf8') };
  }

  /**
   * Resolve a project-relative or res:// path to an absolute path, refusing any
   * path that escapes the project root.
   */
  private safeResolve(projectRoot: string, p: string): { ok: true; path: string } | { ok: false; error: string } {
    const root = resolve(projectRoot);
    const stripped = p.startsWith('res://') ? p.slice('res://'.length) : p;
    const abs = resolve(root, stripped);
    const rel = relative(root, abs);
    if (rel === '..' || rel.startsWith(`..${sep}`)) {
      return { ok: false, error: `Path escapes the project root: ${p}` };
    }

    try {
      const canonicalRoot = realpathSync(root);
      let existing = abs;
      while (!existsSync(existing)) {
        const parent = dirname(existing);
        if (parent === existing) break;
        existing = parent;
      }
      const canonicalExisting = realpathSync(existing);
      const canonicalRel = relative(canonicalRoot, canonicalExisting);
      if (canonicalRel === '..' || canonicalRel.startsWith(`..${sep}`)) {
        return { ok: false, error: `Path resolves outside the project root: ${p}` };
      }
      if (existsSync(abs)) {
        const stat = lstatSync(abs);
        if (stat.isSymbolicLink()) {
          return { ok: false, error: `Symbolic links are not allowed for Godot project paths: ${p}` };
        }
      }
    } catch (error) {
      return { ok: false, error: `Unable to validate project path ${p}: ${error instanceof Error ? error.message : String(error)}` };
    }

    return { ok: true, path: abs };
  }
}

// These fields are string data, not preformatted Variant literals.
function projectString(value: string): string {
  return `"${value.replace(/["\\]/g, '\\$&')}"`;
}

function mainSceneSetting(scenePath: string): { ok: true; resPath: string } | { ok: false; error: string } {
  const path = scenePath.replaceAll('\\', '/');
  if (!path || /["\r\n]/.test(path) || path.includes('\0')) {
    return { ok: false, error: 'Expected a single scene path without quotes or line breaks.' };
  }
  const resPath = path.startsWith('res://') ? path : `res://${path.replace(/^\.?\//, '')}`;
  return { ok: true, resPath };
}

function parseVersion(s: string | undefined): string | undefined {
  // Match a complete version line or engine banner, not a version mentioned
  // inside launcher diagnostics (e.g. "requires Godot 4.7.2").
  return s?.match(/^[ \t]*(?:Godot(?: Engine)?[ \t]+v?)?(\d+\.\d+(?:[.+_~-][a-z0-9]+)*)(?:[ \t]+-[ \t]+https:\/\/godotengine\.org\/?)?[ \t]*$/im)?.[1];
}

/** Read the format version, sections and application metadata without opening a scene. */
function projectFileMetadata(raw: string): Pick<GodotProjectInfo, 'configVersion' | 'name' | 'mainScene'> & {
  sections: string[];
  mainSceneRange: [number, number] | 'unsupported' | null;
  applicationHeaderEnd: number | null;
} {
  // Ignore only a file-leading BOM for metadata; callers still receive the original raw text.
  const text = raw.replace(/^\uFEFF/, '');
  const rawOffset = raw.length - text.length;
  const sections: string[] = [];
  let mainSceneRange: [number, number] | 'unsupported' | null = null;
  let applicationHeaderEnd: number | null = null;
  let name: string | null = null;
  let mainScene: string | null = null;
  let configVersion: number | null = null;
  let awaitingValue = false;
  let quoted = false;
  let depth = 0;
  // Only a root declaration describes the format. A comment may separate the key and value.
  const versionSetting = /[ \t]*(?:config_version|"config_version")[ \t]*=(?:[ \t\r\n]|;[^\r\n]*[\r\n])*(\d+)[ \t]*(?:;[^\r\n]*)?(?=[\r\n]|$)/y;
  // Godot accepts quoted keys and comments between '=' and a string Variant.
  const settingKey = /[ \t]*("?)([a-z_/]+)\1\s*=/y;
  const stringValue = /(?:[ \t\r\n]|;[^\r\n]*[\r\n])*&?"((?:\\[\s\S]|[^"\\])*)"[ \t]*(?:;[^\r\n]*)?(?=[\r\n]|$)/dy;
  for (const { 0: line, index } of text.matchAll(/[^\r\n]+/g)) {
    // After a bare '=' the next token is a Variant value (even if it looks like a header).
    if (awaitingValue && /^[ \t]*(?:;.*)?$/.test(line)) continue;
    const settingStart = !quoted && depth === 0 && !awaitingValue;
    awaitingValue = false;
    const header = settingStart && /^[ \t]*\[([^\]\r\n]+)\][ \t]*(?:;.*)?$/.exec(line);
    if (header && header[1]) {
      sections.push(header[1]);
      if (header[1].trim() === 'application') applicationHeaderEnd = rawOffset + index + line.length;
      continue;
    }
    if (settingStart) {
      const section = sections.at(-1)?.trim() ?? '';
      if (sections.length === 0 && configVersion === null) {
        versionSetting.lastIndex = index;
        const version = versionSetting.exec(text);
        if (version) configVersion = numberOrNull(version[1]!);
      }
      settingKey.lastIndex = index;
      const setting = settingKey.exec(text);
      if (setting) {
        // Root, [application] and nested sections can assign the same setting.
        const key = section ? section + '/' + setting[2] : setting[2];
        stringValue.lastIndex = settingKey.lastIndex;
        if (key === 'application/config/name') {
          name = stringValue.exec(text)?.[1]?.replace(/\\(["\\])/g, '$1') ?? null;
        }
        if (key === 'application/run/main_scene') {
          const value = stringValue.exec(text);
          mainScene = value?.[1] ?? null;
          // Retain raw string offsets for the setter. A non-string override is not an absent key.
          const span = value?.indices?.[1];
          mainSceneRange = span ? [rawOffset + span[0], rawOffset + span[1]] : 'unsupported';
        }
      }
    }
    for (let i = 0; i < line.length; i++) {
      const c = line.charAt(i);
      if (quoted && c === '\\') i++; // An escaped quote does not end the string.
      else if (c === '"') quoted = !quoted;
      else if (!quoted) {
        if (c === ';') break;
        if (c === '=' && settingStart && depth === 0 && /^[ \t]*(?:;.*)?$/.test(line.slice(i + 1))) awaitingValue = true;
        if ('[{('.includes(c)) depth++;
        else if (']})'.includes(c) && depth > 0) depth--;
      }
    }
  }
  return { sections, mainScene, name, configVersion, mainSceneRange, applicationHeaderEnd };
}

/** Recognize the complete first tag, not engine-level validity of all scene fields or nodes. */
function hasSceneDeclaration(text: string): boolean {
  const prefix = ['[', 'gd_scene'];
  let matched = 0;
  let depth = 0;
  // Treat comments and quoted fields as whole tokens so their brackets cannot close the tag.
  for (const [token] of text.matchAll(/;[^\r\n]*|"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|\[|\]|[^\s";[\]]+/g)) {
    if (token.startsWith(';')) continue;
    if (matched < prefix.length) {
      if (token !== prefix[matched]) return false;
      matched++;
    }
    if (token === '[') depth++;
    else if (token === ']' && --depth === 0) return true;
  }
  return false;
}

/** Decode scalar Unicode escapes in read-only scene labels, not IDs or filesystem lookups. */
function sceneDisplayValue(raw: string | undefined): string | null {
  return raw?.replace(/\\\\|\\u[\da-fA-F]{4}|\\U[\da-fA-F]{6}/g, escape => {
    if (escape === '\\\\') return '\\'; // A literal backslash must not start a second escape.
    const point = Number.parseInt(escape.slice(2), 16);
    return point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff) ? escape : String.fromCodePoint(point);
  }) ?? null;
}

/** Read top-level scene attributes only. Whitespace and comments can separate any two tokens. */
function sceneFields(tag: string): Map<string, string> {
  // Keep quoted text intact and numeric ID spelling unchanged for legacy ExtResource references.
  const tokens = tag.slice(1, -1).matchAll(/;[^\r\n]*|"((?:\\[\s\S]|[^"\\])*)"|[A-Za-z_]\w*|((?:[+-]?\d+(?:\.\d*)?|-\.\d+)(?:[eE][+-]?\d+)?)|[^\s]/g);
  const fields = new Map<string, string>();
  const next = () => {
    let item = tokens.next();
    while (!item.done && item.value[0].startsWith(';')) item = tokens.next();
    return item.value;
  };
  let depth = 0;
  let key = '';
  for (let entry = next(); entry; entry = next()) {
    const token = entry[0];
    if ('[{('.includes(token)) depth++;
    else if (']})'.includes(token)) depth--;
    else if (depth === 0 && token === '=') {
      const value = next();
      if (!value) break;
      if ('[{('.includes(value[0])) depth++;
      else if (key === 'instance' && value[0] === 'ExtResource' && next()?.[0] === '(') {
        const ref = next();
        const id = ref?.[1] ?? ref?.[2];
        if (id && next()?.[0] === ')') fields.set(key, id);
      } else if (key === 'id') {
        const id = value[1] ?? value[2];
        if (id) fields.set(key, id);
      } else if (key !== 'instance' && value[1] !== undefined) fields.set(key, value[1]);
    }
    key = token;
  }
  return fields;
}

function matchValue(text: string, re: RegExp): string | null {
  const m = text.match(re);
  return m && m[1] !== undefined ? m[1] : null;
}

function numberOrNull(v: string | null): number | null {
  if (v === null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function extOf(name: string): string {
  const i = name.lastIndexOf('.');
  return i === -1 ? '' : name.slice(i).toLowerCase();
}

function toResPath(projectRoot: string, abs: string): string {
  const rel = relative(resolve(projectRoot), resolve(abs)).split(sep).join('/');
  return `res://${rel}`;
}

// --- edit-tier helpers (Step 2) -------------------------------------------

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function randomTag(): string {
  return Math.random().toString(36).slice(2, 8);
}

/**
 * Match the same raw path the caller supplied. Preserve subtype aliases and
 * only reject explicit conflicts between the supported script/texture kinds.
 * null means absent; false means there is a conflict and no reusable ID.
 */
function existingSceneResource(text: string, path: string, kind: 'Script' | 'Texture2D'): string | null | false {
  const opposite = kind === 'Script' ? ['Texture', 'Texture2D', 'GradientTexture1D'] : ['Script', 'GDScript'];
  let alternate: string | undefined;
  let conflict = false;
  for (const tag of listSceneTags(text, 'ext_resource')) {
    const fields = sceneFields(tag);
    if (fields.get('path') !== path) continue;
    const id = fields.get('id');
    if (!id) continue;
    const declared = fields.get('type') ?? '';
    if (declared === kind) return id;
    if (opposite.includes(declared)) conflict = true;
    else alternate ??= id;
  }
  return alternate ?? (conflict ? false : null);
}

/** Next free ext_resource integer id (max existing leading int + 1). */
function nextExtId(text: string): number {
  let max = 0;
  const re = /\[ext_resource[^\]]*id="?(\d+)/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return max + 1;
}

/** Insert only in the leading resource block, preserving its line endings. */
function insertExtResource(text: string, line: string): string | null {
  if (!hasSceneDeclaration(text)) return null;
  const header = /^[ \t\uFEFF]*\[gd_scene\b[^\]]*\][ \t]*(?:;[^\r\n]*)?(\r?\n)/m.exec(text);
  if (!header) return null;
  let at = header.index + header[0].length;
  const eol = header[1];
  // Stop at the first non-resource block, ignoring blank and comment lines.
  const resource = /(?:[ \t]*(?:;[^\r\n]*)?\r?\n)*[ \t]*\[ext_resource\b[^\r\n]*\][ \t]*(?:;[^\r\n]*)?\r?\n/y;
  resource.lastIndex = at;
  while (resource.test(text)) at = resource.lastIndex;
  const gap = at === header.index + header[0].length ? eol : '';
  return text.slice(0, at) + gap + line + eol + text.slice(at);
}

/** Keep the gd_scene `load_steps` in sync with the ext_resource count. */
function withLoadSteps(text: string): string {
  const extCount = (text.match(/\[ext_resource\s/g) ?? []).length;
  const loadSteps = extCount + 1;
  if (/\[gd_scene[^\]]*load_steps=\d+/.test(text)) {
    return text.replace(/(\[gd_scene[^\]]*load_steps=)\d+/, `$1${loadSteps}`);
  }
  return text.replace(/\[gd_scene\b/, `[gd_scene load_steps=${loadSteps}`);
}

/**
 * Set/replace a `property = value` line inside a node block identified by name.
 * Returns null when the node is not found. Properties are inserted directly
 * under the matched `[node ...]` header line.
 */
function upsertNodeProperty(
  text: string,
  nodeName: string,
  property: string,
  value: string
): string | null {
  const headerRe = new RegExp(`\\[node name="${escapeRe(nodeName)}"[^\\]]*\\]`, 'm');
  const header = text.match(headerRe);
  if (!header || header.index === undefined) return null;
  const blockStart = header.index + header[0].length;
  const rest = text.slice(blockStart);
  const nextHeader = rest.search(/\n\[/);
  const blockEnd = nextHeader === -1 ? text.length : blockStart + nextHeader;
  const block = text.slice(blockStart, blockEnd);
  const propRe = new RegExp(`(^|\\n)${escapeRe(property)}\\s*=\\s*[^\\r\\n]*`);
  let newBlock: string;
  if (propRe.test(block)) {
    newBlock = block.replace(propRe, `$1${property} = ${value}`);
  } else {
    const eol = rest.match(/\r?\n/)?.[0] ?? text.match(/\r?\n/)?.[0] ?? '\n';
    newBlock = eol + property + ' = ' + value + block;
  }
  return text.slice(0, blockStart) + newBlock + text.slice(blockEnd);
}

/** Whether a raw setting value already looks like a Godot literal (not a string). */
function looksLikeLiteral(v: string): boolean {
  const t = v.trim();
  if (t === 'true' || t === 'false') return true;
  if (/^-?\d+(\.\d+)?$/.test(t)) return true;
  // Quoted strings, arrays, dictionaries, and constructor calls are literals.
  if (/^".*"$/.test(t)) return true;
  if (/^[[{].*[\]}]$/.test(t)) return true;
  if (/^[A-Z][A-Za-z0-9_]*\(.*\)$/.test(t)) return true;
  return false;
}

/** Serialize a JS value to a Godot resource literal. */
function serializeValue(v: unknown): string {
  if (typeof v === 'string') return looksLikeLiteral(v) ? v : `"${v}"`;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (v === null || v === undefined) return 'null';
  return `"${String(v)}"`;
}

/**
 * Upsert a `property = value` line inside the `[resource]` section of a text
 * `.tres` resource. Appends the section if it is missing; replaces the property
 * in place if present, else inserts it under the header.
 */
function upsertResourceProperty(text: string, property: string, value: string): string {
  const headerRe = /\[resource\][^\n]*\n/;
  const header = text.match(headerRe);
  const line = `${property} = ${value}`;
  if (!header || header.index === undefined) {
    const tail = text.endsWith('\n') ? '' : '\n';
    return `${text}${tail}\n[resource]\n${line}\n`;
  }
  const blockStart = header.index + header[0].length;
  const rest = text.slice(blockStart);
  const nextHeader = rest.search(/\n\[/);
  const blockEnd = nextHeader === -1 ? text.length : blockStart + nextHeader;
  const block = text.slice(blockStart, blockEnd);
  const propRe = new RegExp(`(^|\\n)${escapeRe(property)}\\s*=\\s*[^\\n]*`);
  let newBlock: string;
  if (propRe.test(block)) {
    newBlock = block.replace(propRe, `$1${line}`);
  } else {
    newBlock = `${line}\n${block.replace(/^\n/, '')}`;
  }
  return text.slice(0, blockStart) + newBlock + text.slice(blockEnd);
}

/** Find a complete input dictionary or an insertion point within the same recognized section. */
function locateInputAction(text: string, action: string): {
  entry: { lineStart: number; valueStart: number; valueEnd: number; lineEnd: number };
} | { insertAt: number | null } | false {
  if (!action || /[\r\n]/.test(action)) return false;
  const markers = new RegExp(
    ';[^\\n]*|"(?:\\\\[\\s\\S]|[^"\\\\])*(?:"|$)|^[ \\t]*\\[([^\\]\\r\\n]+)\\][ \\t]*(?:;[^\\r\\n]*)?\\r?$' +
    '|^[ \\t]*(' + escapeRe(action) + ')[ \\t]*=[ \\t]*', 'gm');
  let section = '';
  let inputEnd: number | null = null;
  for (const m of text.matchAll(markers)) {
    if (m[1] !== undefined) {
      if (section === 'input' && inputEnd === null) inputEnd = m.index;
      section = m[1];
    }
    if (section !== 'input' || m[2] === undefined) continue;
    const lineStart = m.index;
    const valueStart = lineStart + m[0].length;
    // Earlier versions wrapped this exact generated multiline dictionary in extra quotes.
    const wrapped = text[valueStart] === '"' && /^"\{\r?\n"deadzone": 0\.5,\r?\n"events": \[/.test(text.slice(valueStart));
    const start = valueStart + (wrapped ? 1 : 0);
    if (text[start] !== '{') return false;
    const stack = ['}'];
    // Skip single-line strings/comments. Never cross a new assignment or section to find a closing brace.
    const syntax = /"(?:\\[^\r\n]|[^"\\\r\n])*"|;[^\n]*|^[ \t]*\[[^[\]{}():=",;\r\n]+\][ \t]*(?:;[^\r\n]*)?\r?$|[()[\]{}="]/gm;
    syntax.lastIndex = start + 1;
    for (let token = syntax.exec(text); token; token = syntax.exec(text)) {
      const s = token[0];
      if (s.startsWith(';') || (s.startsWith('"') && s.length > 1)) continue;
      if (s === '{' || s === '[' || s === '(') stack.push(s === '{' ? '}' : s === '[' ? ']' : ')');
      else if (s !== stack.pop()) return false;
      if (stack.length) continue;
      let valueEnd = syntax.lastIndex;
      if (wrapped) {
        if (text[valueEnd] !== '"') return false;
        valueEnd++;
      }
      const tail = /^[ \t]*(?:;[^\r\n]*)?(?:\r?\n|$)/.exec(text.slice(valueEnd));
      if (!tail) return false;
      return { entry: { lineStart, valueStart, valueEnd, lineEnd: valueEnd + tail[0].length } };
    }
    return false;
  }
  if (section === 'input' && inputEnd === null) inputEnd = text.length;
  // Keep existing blank separator lines after the new entry, not between it and its peers.
  while (inputEnd !== null && inputEnd > 0 && text[inputEnd - 1] === '\n') {
    const line = text.lastIndexOf('\n', inputEnd - 2) + 1;
    if (text.slice(line, inputEnd).trim() !== '') break;
    inputEnd = line;
  }
  return { insertAt: inputEnd };
}

/**
 * Upsert a `key=value` under `[section]` in an INI-style project.godot.
 * Creates the section at the end if it does not exist; replaces the key in
 * place if it does.
 */
function upsertIniKey(text: string, section: string, key: string, value: string): string {
  const lines = text.split('\n');
  const sectionHeader = `[${section}]`;
  let secStart = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]?.trim() === sectionHeader) {
      secStart = i;
      break;
    }
  }
  const line = `${key}=${value}`;
  if (secStart === -1) {
    const tail = text.endsWith('\n') ? '' : '\n';
    return `${text}${tail}\n${sectionHeader}\n\n${line}\n`;
  }
  // Find the section's extent (until the next header or EOF).
  let secEnd = lines.length;
  for (let i = secStart + 1; i < lines.length; i++) {
    if (/^\[[^\]]+\]\s*$/.test(lines[i] ?? '')) {
      secEnd = i;
      break;
    }
  }
  const keyRe = new RegExp(`^${escapeRe(key)}\\s*=`);
  for (let i = secStart + 1; i < secEnd; i++) {
    if (keyRe.test(lines[i] ?? '')) {
      lines[i] = line;
      return lines.join('\n');
    }
  }
  // Insert before the trailing blank line of the section, if any.
  let insertAt = secEnd;
  while (insertAt - 1 > secStart && (lines[insertAt - 1] ?? '').trim() === '') insertAt--;
  lines.splice(insertAt, 0, line);
  return lines.join('\n');
}
