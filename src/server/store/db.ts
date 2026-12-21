import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

export type Db = Database.Database;

const SCHEMA_SQL = fs.readFileSync(new URL("./schema.sql", import.meta.url), "utf8");

/**
 * Opens (or creates) the SQLite database and makes sure every table exists.
 *
 * Pass ":memory:" for a throwaway database in tests.
 */
export function openDatabase(filename: string): Db {
    if (filename !== ":memory:") {
        fs.mkdirSync(path.dirname(path.resolve(filename)), { recursive: true });
    }
    const db = new Database(filename);
    // WAL lets the dashboard read while a webhook is being written.
    db.pragma("journal_mode = WAL");
    // SQLite leaves foreign keys off by default; deleting an incident relies on
    // ON DELETE CASCADE to remove its transcript and derived records.
    db.pragma("foreign_keys = ON");
    db.exec(SCHEMA_SQL);
    return db;
}
