// Deno 2.9.4 node:sqlite can omit errcode. Recognize only native
// lock errors there. A supplied SQLite result code takes precedence.
export function contention(error: unknown) {
  const e = error as { errcode?: number; code?: string } | null;
  if (e?.errcode !== undefined) return e.errcode === 5 || e.errcode === 6;
  return e?.code === "ERR_SQLITE_ERROR" && error instanceof Error &&
    (error.message === "database is locked" ||
      error.message === "database table is locked");
}
