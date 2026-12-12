/** Return complete raw TSCN connection tags, without interpreting their signal or bound values. */
export function listSceneConnections(text: string): string[] {
  return listSceneTags(text, 'connection');
}

/** Return real top-level declarations, not bracketed examples in comments or strings. */
export function listSceneTags(text: string, kind: 'node' | 'ext_resource' | 'connection'): string[] {
  const tags: string[] = [];
  const prefix = '[' + kind;
  // A comment can immediately follow the tag name. Keep bare-tag matching limited to the connection reader.
  const delimiter = kind === 'connection' ? /[\s;\]]/ : /[\s;]/;
  let depth = 0;
  let quoted = false;
  let start: number | undefined;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '\\') i++; // A quoted escape consumes the next character.
      else if (char === '"') quoted = false;
    } else if (char === '"') {
      quoted = true;
    } else if (char === ';') {
      while (i + 1 < text.length && text[i + 1] !== '\r' && text[i + 1] !== '\n') i++;
    } else if (char === '[') {
      if (depth === 0 && text.startsWith(prefix, i) && delimiter.test(text.charAt(i + prefix.length))) start = i;
      depth++;
    } else if (char === ']' && depth > 0) {
      depth--;
      if (depth === 0 && start !== undefined) {
        tags.push(text.slice(start, i + 1));
        start = undefined;
      }
    }
  }
  return tags;
}
