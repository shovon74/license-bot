import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

// In-memory SQLite with the real migrations, behind the parts of the D1 API the Worker uses.
export function createTestDb() {
  const db = new DatabaseSync(":memory:");
  const dir = new URL("../migrations/", import.meta.url);
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".sql")).sort()) {
    db.exec(readFileSync(new URL(file, dir), "utf8"));
  }
  return {
    prepare: (sql) => ({
      bind: (...values) => ({
        first: async () => db.prepare(sql).get(...values) ?? null,
        all: async () => ({ results: db.prepare(sql).all(...values) }),
        run: async () => db.prepare(sql).run(...values),
      }),
    }),
  };
}
