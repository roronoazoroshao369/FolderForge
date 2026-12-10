import { readFileSync, lstatSync } from 'node:fs';
import { relative } from 'node:path';
import { glob as globFiles } from 'tinyglobby';
import { defineTool } from './registry.js';
import type { ToolDefinition } from '../core/types.js';

export function searchTools(): ToolDefinition[] {
  return [
    defineTool({
      name: 'search_files',
      description: 'Find files by name or glob pattern inside the workspace.',
      group: 'search',
      mutates: false,
      inputSchema: {
        type: 'object',
        properties: {
          glob: { type: 'string', description: 'Glob, e.g. src/**/*.ts' },
          limit: { type: 'number' },
        },
        required: ['glob'],
      },
      handler: async (args, ctx) => {
        const pattern = String(args.glob);
        const matches = await globFiles(pattern, {
          cwd: ctx.projectRoot,
          dot: false,
          ignore: ['**/node_modules/**', '**/.git/**'],
          onlyFiles: true,
          followSymbolicLinks: false,
          expandDirectories: false,
        });
        const safeMatches = matches.filter((match) => {
          try {
            const abs = ctx.container.policy.path.resolveSafe(match, ctx.projectRoot);
            const st = lstatSync(abs);
            return st.isFile() && !st.isSymbolicLink();
          } catch {
            return false;
          }
        });
        const limit = Number(args.limit ?? 200);
        return { ok: true, data: { matches: safeMatches.slice(0, limit), total: safeMatches.length } };
      },
    }),

    defineTool({
      name: 'search_text',
      description:
        'Search text/regex across files (ripgrep-style, native). Use `path` to ' +
        'scope the search to a subdirectory and `glob` to filter file names.',
      group: 'search',
      mutates: false,
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          glob: { type: 'string' },
          path: {
            type: 'string',
            description:
              'Restrict the search to this directory (relative to the workspace root).',
          },
          caseSensitive: { type: 'boolean' },
          limit: { type: 'number' },
        },
        required: ['query'],
      },
      handler: async (args, ctx) => {
        const glob = String(args.glob ?? '**/*');
        const limit = Number(args.limit ?? 200);
        const flags = args.caseSensitive ? 'g' : 'gi';
        let re: RegExp;
        try {
          re = new RegExp(String(args.query), flags);
        } catch {
          // Treat as literal if invalid regex.
          re = new RegExp(escapeRegExp(String(args.query)), flags);
        }
        // A caller passing `path` expects the search to be scoped to it. Silently
        // ignoring the argument returned matches from unrelated directories and
        // looked like a broken search rather than an unsupported option.
        let searchRoot = ctx.projectRoot;
        if (args.path !== undefined) {
          try {
            searchRoot = ctx.container.policy.path.resolveSafe(
              String(args.path),
              ctx.projectRoot
            );
          } catch (err) {
            return { ok: false, error: `Invalid path: ${(err as Error).message}` };
          }
          const st = lstatSync(searchRoot);
          if (!st.isDirectory()) {
            return { ok: false, error: `path must be a directory inside the workspace: ${String(args.path)}` };
          }
        }
        const files = await globFiles(glob, {
          cwd: searchRoot,
          ignore: ['**/node_modules/**', '**/.git/**', '**/dist/**'],
          onlyFiles: true,
          absolute: true,
          followSymbolicLinks: false,
          expandDirectories: false,
        });
        const results: Array<{ file: string; line: number; text: string }> = [];
        for (const file of files) {
          if (results.length >= limit) break;
          try {
            const safeFile = ctx.container.policy.path.resolveSafe(file, ctx.projectRoot);
            const st = lstatSync(safeFile);
            if (!st.isFile() || st.isSymbolicLink() || st.size > 2_000_000) continue;
            const content = readFileSync(safeFile, 'utf8');
            const lines = content.split('\n');
            for (let i = 0; i < lines.length; i++) {
              re.lastIndex = 0;
              if (re.test(lines[i]!)) {
                results.push({
                  file: relative(ctx.projectRoot, file),
                  line: i + 1,
                  text: ctx.container.policy.secret.redact(lines[i]!.slice(0, 300)),
                });
                if (results.length >= limit) break;
              }
            }
          } catch {
            // skip unreadable/binary
          }
        }
        return { ok: true, data: { matches: results, count: results.length } };
      },
    }),

    defineTool({
      name: 'search_ast',
      description:
        'Structural search for code declarations (functions, classes, methods, ' +
        'interfaces, types, consts) by name across the workspace. Lightweight, ' +
        'regex-backed structural matching - no language server required.',
      group: 'search',
      mutates: false,
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Symbol name or partial name to find.' },
          kind: {
            type: 'string',
            description: 'Restrict to one kind: function | class | method | interface | type | const',
            enum: ['function', 'class', 'method', 'interface', 'type', 'const'],
          },
          glob: { type: 'string', description: 'File glob to limit the search (default common source files).' },
          limit: { type: 'number' },
        },
        required: ['name'],
      },
      handler: async (args, ctx) => {
        const name = String(args.name);
        const kindFilter = args.kind === undefined ? null : String(args.kind);
        const glob = String(args.glob ?? '**/*.{ts,tsx,js,jsx,mjs,cjs,py,go,rs,java,rb,c,h,cpp,cs}');
        const limit = Number(args.limit ?? 200);
        // Match declaration identifiers, not the displayed line. Preserve the previous
        // literal exact-name route for dialect spellings outside ordinary identifiers.
        const identifier = String.raw`[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*`;
        const fragment = /^[$\u200C\u200D\p{ID_Continue}]+$/u.test(name);
        const symbol = fragment ? `(${identifier})` : `(${escapeRegExp(name)})`;
        const end = fragment ? String.raw`(?![$\u200C\u200D\p{ID_Continue}])` : String.raw`\b`;

        const patterns: Array<{ kind: string; re: RegExp }> = [
          { kind: 'function', re: new RegExp(`\\b(?:async\\s+)?function\\s+${symbol}${end}`, 'gu') },
          { kind: 'function', re: new RegExp(`\\b(?:export\\s+)?(?:const|let|var)\\s+${symbol}\\s*=\\s*(?:async\\s*)?\\(`, 'gu') },
          { kind: 'function', re: new RegExp(`\\bdef\\s+${symbol}\\s*\\(`, 'gu') }, // python
          { kind: 'function', re: new RegExp(`\\bfunc\\s+${symbol}\\s*\\(`, 'gu') }, // go
          { kind: 'class', re: new RegExp(`\\bclass\\s+${symbol}${end}`, 'gu') },
          { kind: 'interface', re: new RegExp(`\\binterface\\s+${symbol}${end}`, 'gu') },
          { kind: 'type', re: new RegExp(`\\btype\\s+${symbol}${end}`, 'gu') },
          { kind: 'const', re: new RegExp(`\\b(?:export\\s+)?(?:const|let|var)\\s+${symbol}${end}`, 'gu') },
          { kind: 'method', re: new RegExp(`^\\s*(?:public|private|protected|static|async|\\s)*\\b${symbol}\\s*\\(`, 'gu') },
        ].filter((p) => !kindFilter || p.kind === kindFilter);

        const files = await globFiles(glob, {
          cwd: ctx.projectRoot,
          ignore: ['**/node_modules/**', '**/.git/**', '**/dist/**', '**/build/**'],
          onlyFiles: true,
          absolute: true,
          followSymbolicLinks: false,
          expandDirectories: false,
        });

        const results: Array<{ file: string; line: number; kind: string; text: string }> = [];
        for (const file of files) {
          if (results.length >= limit) break;
          try {
            const safeFile = ctx.container.policy.path.resolveSafe(file, ctx.projectRoot);
            const st = lstatSync(safeFile);
            if (!st.isFile() || st.isSymbolicLink() || st.size > 2_000_000) continue;
            const lines = readFileSync(safeFile, 'utf8').split('\n');
            // A Rust attribute or JavaScript private field is not a line comment.
            // Shell is reached only via an explicit glob, not the default file set.
            const nonCode = /\.(?:py|rb|sh|bash|ksh|zsh)$/i.test(safeFile)
              ? NON_DECLARATION_TEXT_WITH_HASH : NON_DECLARATION_TEXT;
            for (let i = 0; i < lines.length; i++) {
              const line = lines[i]!;
              if (/^\s*\*/.test(line)) continue;
              const code = line.replace(nonCode, '\0');
              for (const { kind, re } of patterns) {
                if (hasDeclaredName(code, re, name)) {
                  results.push({
                    file: relative(ctx.projectRoot, file),
                    line: i + 1,
                    kind,
                    text: line.trim().slice(0, 300),
                  });
                  break; // one hit per line is enough
                }
              }
              if (results.length >= limit) break;
            }
          } catch {
            // skip unreadable/binary
          }
        }
        return { ok: true, data: { matches: results, count: results.length } };
      },
    }),
  ];
}

// Mask ordinary single-line comments and quoted literals for matching only. The
// non-whitespace sentinel cannot join tokens into a declaration. Display the original line.
const NON_DECLARATION_TEXT = /"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|`(?:\\.|[^`\\])*`?|\/\/.*|\/\*.*?(?:\*\/|$)/g;
const NON_DECLARATION_TEXT_WITH_HASH = new RegExp(`${NON_DECLARATION_TEXT.source}|(?:^|\\s)#.*`, 'g');

function hasDeclaredName(line: string, pattern: RegExp, name: string): boolean {
  // A line may declare several symbols; still return at most one result for the line.
  for (const match of line.matchAll(pattern)) {
    if (match[1]!.includes(name)) return true;
  }
  return false;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
