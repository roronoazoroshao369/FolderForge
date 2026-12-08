import { readSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

// openai/tunnel-client pkg/runtimeconfig at 91e5137: file keys use Go
// strings.TrimSpace; explicitly configured environment values are used verbatim.
const invalidKeyCharacter = /[^0-9A-Za-z_-]/;
const unicodeSpace = /^\p{White_Space}$/u;

export function normalizeOpenAiRuntimeFileKey(value: string): string {
  return value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
}

export function assertOpenAiRuntimeKey(value: string): void {
  if (!value) throw new Error('OPENAI_RUNTIME_KEY_MISSING: Provide a runtime API key.');
  if (invalidKeyCharacter.test(value)) throw malformedKey();
}

function malformedKey(): Error {
  return new Error('OPENAI_RUNTIME_KEY_MALFORMED: Check the configured runtime API key.');
}

/** Validate a file without allocating in proportion to its size or retaining its key. */
export function assertOpenAiRuntimeKeyFile(fd: number): void {
  const decoder = new StringDecoder('utf8');
  const buffer = Buffer.alloc(8192);
  let hasKey = false;
  let trailingSpace = false;
  const consume = (chunk: string) => {
    for (const character of chunk) {
      if (unicodeSpace.test(character)) {
        trailingSpace = hasKey;
      } else {
        if (trailingSpace || invalidKeyCharacter.test(character)) throw malformedKey();
        hasKey = true;
      }
    }
  };
  let count: number;
  while ((count = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
    consume(decoder.write(buffer.subarray(0, count)));
  }
  consume(decoder.end());
  if (!hasKey) assertOpenAiRuntimeKey('');
}
