/**
 * The backup file (`database.sql`) written by `pnpm run backup` and read by `pnpm run restore`.
 *
 * The file is plain SQL (`DELETE FROM` every table, then one `INSERT OR REPLACE` per row, binary
 * values as `X'..'` hex) so it is readable and loads into any SQLite. The restore does NOT run it
 * as SQL: a row holding a file chunk is megabytes long, far over the Durable Object's 100 KB
 * statement limit. It parses the file into rows (rejecting anything it doesn't understand before
 * the target is touched) and sends them to /api/admin/restore, which binds them as parameters.
 */

/**
 * Not backed up, cleared by a restore (in this order, for foreign keys): Better Auth sessions and
 * verification values, and connected MCP apps.
 */
export const RESTORE_CLEARED_TABLES = [
  "oauth_access_token",
  "oauth_refresh_token",
  "oauth_consent",
  "oauth_client_resource",
  "oauth_client",
  "auth_session",
  "auth_verification",
];

export type Cell = string | number | null | { $hex: string };
export type Row = Record<string, Cell>;

export type BackupTable = { name: string; columns: string[]; rows: Row[] };
export type ParsedBackup = { tables: BackupTable[]; rowCount: number };

/**
 * Restore order for the tables other tables reference: source_exports before source_records, and
 * Better Auth's auth_user before auth_account and auth_two_factor.
 */
const FIRST_TABLES = ["source_exports", "auth_user"];

export function sortTablesForRestore<T extends { name: string }>(tables: T[]): T[] {
  return [...tables].sort((a, b) => {
    const ai = FIRST_TABLES.indexOf(a.name);
    const bi = FIRST_TABLES.indexOf(b.name);
    return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi) || a.name.localeCompare(b.name);
  });
}

export function sqlLiteral(value: Cell | boolean | undefined): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "object" && typeof value.$hex === "string")
    return `X'${value.$hex.replaceAll(/[^0-9a-f]/gi, "")}'`;
  return `'${String(value).replaceAll("'", "''")}'`;
}

export const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;

type ExportApi = {
  list(): Promise<{ exportedAt: string; tables: Array<{ name: string; rows: number }> }>;
  page(table: string, afterRowid: number): Promise<{ rows: Row[]; nextAfterRowid: number | null }>;
};

/**
 * Pages through every table with the export endpoint and returns the backup file's text, plus the
 * storage keys of files that live in R2 (files stored in the database are inside the backup).
 */
export async function buildBackupSql(
  api: ExportApi,
  options: { source: string; onProgress?: (rows: number) => void },
) {
  const listing = await api.list();
  const tables = sortTablesForRestore(listing.tables);
  const lines: string[] = [
    `-- Freshbos backup of ${options.source} at ${listing.exportedAt}`,
    "-- Restore with: pnpm run restore --file <this file>",
  ];
  // Clear every table first (children before parents), then insert.
  for (const t of [...tables].reverse()) lines.push(`DELETE FROM ${ident(t.name)};`);
  // Sessions and one-time links aren't backed up; a restore signs everyone out.
  lines.push(`DELETE FROM "auth_sessions";`, `DELETE FROM "auth_tokens";`);
  // Connected MCP apps (OAuth) aren't backed up either; they connect again.
  for (const table of RESTORE_CLEARED_TABLES) lines.push(`DELETE FROM "${table}";`);
  const fileKeys: string[] = [];
  const databaseFileKeys = new Set<string>();
  let total = 0;
  for (const t of tables) {
    let after = 0;
    for (;;) {
      const page = await api.page(t.name, after);
      for (const row of page.rows) {
        const cols = Object.keys(row);
        lines.push(
          `INSERT OR REPLACE INTO ${ident(t.name)} (${cols.map(ident).join(", ")}) VALUES (${cols.map((c) => sqlLiteral(row[c])).join(", ")});`,
        );
        if (t.name === "files" && typeof row.local_path === "string" && row.local_path)
          fileKeys.push(row.local_path);
        if (t.name === "file_blobs" && typeof row.key === "string") databaseFileKeys.add(row.key);
        total++;
      }
      if (page.nextAfterRowid === null) break;
      after = page.nextAfterRowid;
    }
    options.onProgress?.(total);
  }
  return {
    sql: `${lines.join("\n")}\n`,
    exportedAt: listing.exportedAt,
    tables: listing.tables,
    rows: total,
    /** Files to download from R2 (not stored in the database). */
    r2FileKeys: fileKeys.filter((key) => !databaseFileKeys.has(key)),
    databaseFiles: databaseFileKeys.size,
  };
}

export class BackupFormatError extends Error {
  override name = "BackupFormatError";
}

/**
 * Parses a backup file into tables and rows. Accepts exactly what `buildBackupSql` writes:
 * `--` comments, `DELETE FROM <table>;` and `INSERT [OR REPLACE] INTO <table> (<columns>) VALUES
 * (<literals>);` with NULL, numbers, 'strings' and X'hex' values. Throws BackupFormatError (with
 * the line) on anything else, so a damaged or foreign file is rejected before the restore starts.
 */
export function parseBackupSql(text: string): ParsedBackup {
  let pos = 0;
  const len = text.length;
  const tables = new Map<string, { columns: Set<string>; rows: Row[] }>();
  const deleted: string[] = [];
  let rowCount = 0;

  const fail = (message: string): never => {
    const line = text.slice(0, pos).split("\n").length;
    throw new BackupFormatError(`Line ${line}: ${message}`);
  };
  const skipSpace = () => {
    for (;;) {
      while (pos < len && /\s/.test(text[pos]!)) pos++;
      if (text.startsWith("--", pos)) {
        const nl = text.indexOf("\n", pos);
        pos = nl < 0 ? len : nl + 1;
      } else return;
    }
  };
  const keyword = (word: string, optional = false): boolean => {
    skipSpace();
    const next = text.slice(pos, pos + word.length);
    if (next.toUpperCase() === word && !/[A-Za-z0-9_]/.test(text[pos + word.length] ?? "")) {
      pos += word.length;
      return true;
    }
    if (!optional) fail(`expected ${word}`);
    return false;
  };
  const punct = (ch: string) => {
    skipSpace();
    if (text[pos] !== ch) fail(`expected '${ch}'`);
    pos++;
  };
  const identifier = (): string => {
    skipSpace();
    if (text[pos] === '"') {
      let out = "";
      pos++;
      for (;;) {
        const end = text.indexOf('"', pos);
        if (end < 0) fail("unterminated identifier");
        out += text.slice(pos, end);
        pos = end + 1;
        if (text[pos] === '"') {
          out += '"';
          pos++;
        } else return out;
      }
    }
    const m = /[A-Za-z_][A-Za-z0-9_]*/y;
    m.lastIndex = pos;
    const found = m.exec(text);
    if (!found) fail("expected a table or column name");
    pos = m.lastIndex;
    return found![0];
  };
  const quoted = (): string => {
    // At the opening quote.
    let out = "";
    pos++;
    for (;;) {
      const end = text.indexOf("'", pos);
      if (end < 0) fail("unterminated string");
      out += text.slice(pos, end);
      pos = end + 1;
      if (text[pos] === "'") {
        out += "'";
        pos++;
      } else return out;
    }
  };
  const literal = (): Cell => {
    skipSpace();
    const ch = text[pos];
    if (ch === "'") return quoted();
    if ((ch === "X" || ch === "x") && text[pos + 1] === "'") {
      pos++;
      const hex = quoted();
      if (!/^(?:[0-9a-fA-F]{2})*$/.test(hex)) fail("invalid hex value");
      return { $hex: hex.toLowerCase() };
    }
    if (keyword("NULL", true)) return null;
    const m = /-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
    m.lastIndex = pos;
    const found = m.exec(text);
    if (!found) fail("expected a value (NULL, a number, 'text' or X'hex')");
    pos = m.lastIndex;
    return Number(found![0]);
  };
  const list = <T>(item: () => T): T[] => {
    punct("(");
    const out: T[] = [item()];
    for (;;) {
      skipSpace();
      if (text[pos] === ",") {
        pos++;
        out.push(item());
      } else break;
    }
    punct(")");
    return out;
  };

  for (;;) {
    skipSpace();
    if (pos >= len) break;
    if (keyword("DELETE", true)) {
      keyword("FROM");
      deleted.push(identifier());
      punct(";");
      continue;
    }
    keyword("INSERT");
    if (keyword("OR", true)) keyword("REPLACE");
    keyword("INTO");
    const table = identifier();
    const columns = list(identifier);
    keyword("VALUES");
    const values = list(literal);
    punct(";");
    if (columns.length !== values.length)
      fail(`${columns.length} columns but ${values.length} values`);
    if (new Set(columns).size !== columns.length) fail("a column is listed twice");
    let entry = tables.get(table);
    if (!entry) tables.set(table, (entry = { columns: new Set(), rows: [] }));
    const row: Row = {};
    columns.forEach((c, i) => {
      entry!.columns.add(c);
      row[c] = values[i]!;
    });
    entry.rows.push(row);
    rowCount++;
  }

  // The backup's tables: every table it clears (in restore order) and every table it fills.
  const names = [...new Set([...[...deleted].reverse(), ...tables.keys()])];
  if (!names.length)
    throw new BackupFormatError("The file has no tables: is it a Freshbos backup?");
  return {
    tables: sortTablesForRestore(
      names.map((name) => {
        const entry = tables.get(name);
        return { name, columns: entry ? [...entry.columns] : [], rows: entry?.rows ?? [] };
      }),
    ),
    rowCount,
  };
}

/** Rows per /api/admin/restore request: stays well under the 25 MB body limit. */
const BATCH_BYTES = 8 * 1024 * 1024;
const BATCH_ROWS = 1000;

function rowBytes(row: Row): number {
  let n = 16;
  for (const [k, v] of Object.entries(row)) {
    n += k.length + 8;
    if (typeof v === "string") n += v.length * 2;
    else if (v && typeof v === "object") n += v.$hex.length;
    else n += 24;
  }
  return n;
}

/**
 * Loads a parsed backup through /api/admin/restore: start (the target checks every table and
 * column), the rows in batches, then commit, which swaps the data in one transaction. Any failure
 * before commit aborts the restore and leaves the target unchanged.
 */
export async function restoreBackup(
  backup: ParsedBackup,
  post: (body: unknown) => Promise<any>,
  onProgress?: (rows: number, total: number) => void,
): Promise<{ rows: number; tables: number }> {
  const start = await post({
    step: "start",
    tables: backup.tables.map((t) => ({ name: t.name, columns: t.columns, rows: t.rows.length })),
  });
  const restoreId = start.restoreId as string;
  let sent = 0;
  try {
    for (const t of backup.tables) {
      let batch: Row[] = [];
      let size = 0;
      const flush = async () => {
        if (!batch.length) return;
        await post({ step: "rows", restoreId, table: t.name, rows: batch });
        sent += batch.length;
        onProgress?.(sent, backup.rowCount);
        batch = [];
        size = 0;
      };
      for (const row of t.rows) {
        const bytes = rowBytes(row);
        if (batch.length && (batch.length >= BATCH_ROWS || size + bytes > BATCH_BYTES))
          await flush();
        batch.push(row);
        size += bytes;
      }
      await flush();
    }
    await post({ step: "commit", restoreId });
  } catch (err) {
    await post({ step: "abort" }).catch(() => {});
    throw err;
  }
  return { rows: sent, tables: backup.tables.length };
}
