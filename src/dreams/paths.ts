export function resolved(path: string, cwd: string, home: string): string {
  const absolute = path.startsWith('~/')
    ? `${home}/${path.slice(2)}`
    : path === '~'
      ? home
      : path.startsWith('/')
        ? path
        : `${cwd}/${path}`;
  const parts: string[] = [];
  for (const part of absolute.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return `/${parts.join('/')}`;
}

export function within(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir}/`);
}
