import type { Row } from './rows.ts';

export type Content = { path: string; sha: string };

export interface Moving {
  rows: readonly Row[];
  deleted: readonly Content[];
  added: readonly Content[];
  arrived(file: Content): Promise<boolean>;
}

export async function pairMoves({ rows, deleted, added, arrived }: Moving): Promise<void> {
  const listed = new Map(rows.map((row) => [row.raw, row]));
  const candidates = Map.groupBy(added, ({ sha }) => sha);
  for (const [sha, lost] of Map.groupBy(deleted, (file) => file.sha)) {
    const [to, ...others] = candidates.get(sha) ?? [];
    const from = listed.get((lost[0] as Content).path);
    if (!to || others.length || lost.length > 1 || !from || from.blocked) continue;
    const row = listed.get(to.path);
    if (row ? row.blocked || row.status !== 'added' : !(await arrived(to))) continue;
    from.movedTo = to.path;
    if (row) row.movedFrom = from.raw;
    else from.arrived = true;
  }
}
