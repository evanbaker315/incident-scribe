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
    migrate(db);
    return db;
}

/** Columns added after the first release, for databases created before them. Each runs once. */
function migrate(db: Db): void {
    // When a stored webhook body was replaced by {"expired":true} (payloadExpiry.ts).
    addColumnIfMissing(db, "webhook_events", "body_expired_at", "TEXT");
    // Diagnostics: the incident state change a lifecycle webhook applied.
    addColumnIfMissing(db, "webhook_events", "state_change", "TEXT");
    // Editable postmortem: who wrote each revision, and which one an edit started from.
    addColumnIfMissing(db, "postmortems", "source", "TEXT NOT NULL DEFAULT 'generated'");
    addColumnIfMissing(db, "postmortems", "based_on_revision", "INTEGER");
    addColumnIfMissing(db, "postmortems", "edited_at", "TEXT");
    // Per-incident opt-in for Slack and Discord posts (off for older incidents).
    addColumnIfMissing(db, "incidents", "post_to_slack", "INTEGER NOT NULL DEFAULT 0");
    addColumnIfMissing(db, "incidents", "post_to_discord", "INTEGER NOT NULL DEFAULT 0");
    // Recall-side retention chosen for the incident's bot. Incidents created
    // before this column existed used the 24-hour default.
    addColumnIfMissing(db, "incidents", "retention", "TEXT NOT NULL DEFAULT 'timed_24h'");
    // Transcript reconciliation: where an utterance came from ("live" or
    // "recovered" after the call), action items retired by a rebuild, and the
    // last reconciliation result (ReconciliationSummary JSON).
    addColumnIfMissing(db, "utterances", "source", "TEXT NOT NULL DEFAULT 'live'");
    addColumnIfMissing(db, "action_items", "superseded_by", "TEXT");
    addColumnIfMissing(db, "incidents", "reconciliation", "TEXT");
}

/**
 * Adds a column to an existing table if it is not there yet. Schema changes
 * in this app are additive only, so a database created by an earlier version
 * keeps working: CREATE TABLE IF NOT EXISTS covers new tables, and this
 * covers new columns. Always give new columns a default or allow NULL.
 */
export function addColumnIfMissing(
    db: Db,
    table: string,
    column: string,
    definition: string,
): void {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!columns.some((c) => c.name === column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
}
