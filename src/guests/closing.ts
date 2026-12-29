import { quote } from '../kernel/env.ts';

const PASSES = 20;

export const LEFT_OPEN =
  "SLICC couldn't close this guest's folder to other programs yet, so it doesn't open it. It tries again.";

const TOP =
  'top() { [ -d "$1" ] && [ ! -L "$1" ] || return 0; chown -h -- root:root "$1" && chmod 700 -- "$1"; }';

const WHOLE = [
  TOP,
  'whole() {',
  '  local tries modes owners',
  '  top "$1" || return',
  '  [ -d "$1" ] && [ ! -L "$1" ] || return 0',
  `  for ((tries = 0; tries < ${PASSES}; tries++)); do`,
  '    modes=$(chmod -Rc go= -- "$1" 2>&1) && owners=$(chown -hRc -- root:root "$1" 2>&1) || continue',
  '    [ -n "$modes$owners" ] || return 0',
  '  done',
  '  return 1',
  '}',
].join('\n');

export const topScript = (homes: readonly string[]): string =>
  [TOP, 'open=0', ...homes.map((home) => `top ${quote(home)} || open=1`)].join('\n');

export const closeScript = (home: string, note: string): string =>
  [
    WHOLE,
    `home=${quote(home)} note=${quote(note)}`,
    '[ "$(cat -- "$note" 2>/dev/null)" != "$home" ] || exit 0',
    'whole "$home" || exit 1',
    `umask 077; mkdir -p -- "\${note%/*}" && printf '%s\\n' "$home" > "$note"`,
  ].join('\n');

export const takeScript = (from: string, to: string): string =>
  [
    WHOLE,
    `from=${quote(from)} to=${quote(to)}`,
    `umask 077; mkdir -p -- "\${to%/*}" && chmod 700 -- "\${to%/*}" || exit 1`,
    'if [ ! -e "$to" ] && [ ! -L "$to" ] && [ -d "$from" ] && [ ! -L "$from" ]; then mv -T -- "$from" "$to" || exit 1; fi',
    'whole "$to"',
  ].join('\n');
