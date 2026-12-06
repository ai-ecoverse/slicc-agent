import type { SqliteDatabase, SqliteExecutor } from '@earendil-works/pi-durable/storage/sqlite';

const REPLACEMENT = '\uFFFD';
const PLAIN_SCHEMA = 3;
const NONE: IdentityRepair = { tasks: 0, submissions: 0, documents: 0 };

export interface IdentityRepair {
  tasks: number;
  submissions: number;
  documents: number;
}

type TaskRow = { id: number; kind: string };
type SubmissionRow = { id: number; conversation: number; request: string };
type DocumentRow = {
  id: number;
  kind: string;
  scope: string;
  owner: number;
  family: number;
  key: string;
};

export const wellFormedId = (value: string): boolean =>
  value.isWellFormed() && !value.includes('\0');

export function idRefusal(what: string, value: unknown): string | undefined {
  return typeof value === 'string' && !wellFormedId(value)
    ? `${what} can't contain a lone surrogate or NUL.`
    : undefined;
}

const cleanId = (value: string): string => value.toWellFormed().replaceAll('\0', REPLACEMENT);

const bad = (stored: string): boolean => !wellFormedId(JSON.parse(stored) as string);
const text = (value: string): string => JSON.stringify(value);

async function legacy(db: SqliteExecutor): Promise<boolean> {
  const table = await db.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'durable_schema'"
  );
  if (!table) return false;
  const row = await db.get<{ version: number }>(
    'SELECT version FROM durable_schema WHERE singleton = 1'
  );
  return row !== undefined && row.version >= 1 && row.version < PLAIN_SCHEMA;
}

const fixed = (stored: string): string => {
  const value = JSON.parse(stored) as string;
  return wellFormedId(value) ? value : cleanId(value);
};

const numbered = (base: string, n: number): string => (n === 1 ? base : `${base}~${n}`);

async function rewrite(
  db: SqliteExecutor,
  table: string,
  id: number,
  columns: Record<string, string>,
  fields: Record<string, string>
): Promise<void> {
  const row = await db.get<{ record: string }>(`SELECT record FROM ${table} WHERE id = ?`, id);
  const record = JSON.parse((row as { record: string }).record) as Record<string, unknown>;
  for (const [field, value] of Object.entries(fields)) if (field in record) record[field] = value;
  const names = Object.keys(columns);
  await db.run(
    `UPDATE ${table} SET ${names.map((name) => `${name} = ?`).join(', ')}, record = ? WHERE id = ?`,
    ...names.map((name) => text(columns[name] as string)),
    JSON.stringify(record),
    id
  );
}

async function repairTasks(db: SqliteExecutor): Promise<number> {
  const rows = (
    await db.all<TaskRow>("SELECT id, kind FROM tasks WHERE instr(kind, '\\u') > 0")
  ).filter((row) => bad(row.kind));
  for (const row of rows) {
    const kind = fixed(row.kind);
    await rewrite(db, 'tasks', row.id, { kind }, { kind });
  }
  return rows.length;
}

async function freeRequest(db: SqliteExecutor, conversation: number, base: string) {
  for (let n = 1; ; n++) {
    const request = numbered(base, n);
    const taken = await db.get(
      'SELECT id FROM submissions WHERE conversation_id = ? AND request_id = ?',
      conversation,
      text(request)
    );
    if (!taken) return request;
  }
}

async function repairSubmissions(db: SqliteExecutor): Promise<number> {
  const rows = (
    await db.all<SubmissionRow>(
      "SELECT id, conversation_id AS conversation, request_id AS request FROM submissions WHERE instr(request_id, '\\u') > 0"
    )
  ).filter((row) => bad(row.request));
  const chosen = new Map<string, string>();
  for (const row of rows) {
    const group = `${row.conversation}\n${row.request}`;
    const requestId =
      chosen.get(group) ?? (await freeRequest(db, row.conversation, fixed(row.request)));
    chosen.set(group, requestId);
    await rewrite(db, 'submissions', row.id, { request_id: requestId }, { requestId });
  }
  return rows.length;
}

async function freeAddress(db: SqliteExecutor, row: DocumentRow) {
  const kind = fixed(row.kind);
  const key = fixed(row.key);
  for (let n = 1; ; n++) {
    const next = row.family ? { kind, key: numbered(key, n) } : { kind: numbered(kind, n), key };
    const taken = await db.get(
      'SELECT id FROM documents WHERE kind = ? AND scope_kind = ? AND owner_id = ? AND family = ? AND key_value = ?',
      text(next.kind),
      row.scope,
      row.owner,
      row.family,
      text(next.key)
    );
    if (!taken) return next;
  }
}

async function repairDocuments(db: SqliteExecutor): Promise<number> {
  const rows = (
    await db.all<DocumentRow>(
      "SELECT id, kind, scope_kind AS scope, owner_id AS owner, family, key_value AS key FROM documents WHERE instr(kind, '\\u') > 0 OR instr(key_value, '\\u') > 0"
    )
  ).filter((row) => bad(row.kind) || bad(row.key));
  const chosen = new Map<string, { kind: string; key: string }>();
  for (const row of rows) {
    const group = JSON.stringify([row.kind, row.scope, row.owner, row.family, row.key]);
    const next = chosen.get(group) ?? (await freeAddress(db, row));
    chosen.set(group, next);
    await rewrite(
      db,
      'documents',
      row.id,
      { kind: next.kind, key_value: next.key },
      { kind: next.kind, key: next.key }
    );
  }
  return rows.length;
}

async function repaired(db: SqliteExecutor): Promise<IdentityRepair> {
  if (!(await legacy(db))) return NONE;
  return {
    tasks: await repairTasks(db),
    submissions: await repairSubmissions(db),
    documents: await repairDocuments(db),
  };
}

export function repairStoredIdentities(database: SqliteDatabase): Promise<IdentityRepair> {
  return database.transaction(repaired);
}
