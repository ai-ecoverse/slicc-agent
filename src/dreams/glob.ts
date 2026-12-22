type Token = { kind: 'dirs' | 'any' | 'name' | 'one' } | { kind: 'char'; char: string };

function tokensOf(pattern: string): Token[] {
  const tokens: Token[] = [];
  for (let at = 0; at < pattern.length; at++) {
    const char = pattern[at] as string;
    if (pattern.startsWith('**/', at)) {
      tokens.push({ kind: 'dirs' });
      at += 2;
    } else if (pattern.startsWith('**', at)) {
      tokens.push({ kind: 'any' });
      at += 1;
    } else if (char === '*') tokens.push({ kind: 'name' });
    else if (char === '?') tokens.push({ kind: 'one' });
    else tokens.push({ kind: 'char', char });
  }
  return tokens;
}

export function globbed(glob: string, path: string): boolean {
  const pattern = glob.replace(/^(\.?\/)+/, '');
  const tokens = tokensOf(pattern);
  const text = pattern.includes('/') ? path : path.slice(path.lastIndexOf('/') + 1);
  const open = (states: Set<number>, start: boolean) => {
    for (const at of states) {
      const kind = tokens[at]?.kind;
      if (kind === 'any' || kind === 'name' || (kind === 'dirs' && start)) states.add(at + 1);
    }
    return states;
  };
  let states = open(new Set([0]), true);
  for (const char of text) {
    const next = new Set<number>();
    for (const at of states) {
      const token = tokens[at];
      if (!token) continue;
      if (token.kind === 'any' || token.kind === 'dirs') next.add(at);
      else if (token.kind === 'name' && char !== '/') next.add(at);
      else if (token.kind === 'one' ? char !== '/' : token.kind === 'char' && token.char === char)
        next.add(at + 1);
    }
    states = open(next, char === '/');
  }
  return states.has(tokens.length);
}
