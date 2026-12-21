-- Incident Scribe local database.
--
-- Applied on every start with CREATE ... IF NOT EXISTS, so there is no
-- migration step for a sample app. Delete the database file to start over.
--
-- Times are ISO 8601 strings. JSON columns hold small arrays or objects that
-- are always read and written whole.

CREATE TABLE IF NOT EXISTS incidents (
    id                   TEXT PRIMARY KEY,
    title                TEXT NOT NULL,
    service              TEXT,
    severity             TEXT,
    meeting_url          TEXT,
    mode                 TEXT NOT NULL,              -- live | replay
    state                TEXT NOT NULL,              -- see IncidentStateSchema
    state_detail         TEXT,
    -- One bot per incident. UNIQUE so a bot's webhooks can never match two incidents.
    bot_id               TEXT UNIQUE,
    auto_catchup         INTEGER NOT NULL DEFAULT 1,
    analysis_mode        TEXT NOT NULL,              -- anthropic | mock | none
    created_at           TEXT NOT NULL,
    recording_started_at TEXT,
    ended_at             TEXT,
    -- updated_at of the last Recall bot status applied. Older statuses are ignored,
    -- because Recall does not guarantee webhook delivery order.
    recall_status_at     TEXT,
    -- Analysis progress (AnalysisStatus). last_seq is derived from utterances.
    analysis_cursor_seq  INTEGER NOT NULL DEFAULT 0,
    analysis_revision    INTEGER NOT NULL DEFAULT 0,
    analysis_error       TEXT
    -- Added later by addColumnIfMissing (db.ts), so databases from earlier
    -- versions keep working:
    --   post_to_slack, post_to_discord   per-incident opt-in for external outputs
);

-- Every verified webhook, stored before it is acknowledged.
--   pending    stored, not processed yet (resumed on startup)
--   processed  applied to an incident, or nothing to apply
--   unmatched  the bot ID does not belong to any incident (yet)
--   failed     processing threw on every attempt; see last_error
CREATE TABLE IF NOT EXISTS webhook_events (
    arrival      INTEGER PRIMARY KEY AUTOINCREMENT,  -- processing order
    webhook_id   TEXT NOT NULL UNIQUE,               -- Recall's dedupe key
    route        TEXT NOT NULL,                      -- realtime | status
    event_type   TEXT NOT NULL,
    bot_id       TEXT,
    body         TEXT NOT NULL,                      -- the raw verified body
    status       TEXT NOT NULL,
    attempts     INTEGER NOT NULL DEFAULT 0,
    last_error   TEXT,
    incident_id  TEXT,                               -- set once matched
    received_at  TEXT NOT NULL,
    processed_at TEXT
    -- body_expired_at TEXT is added by migrate() in db.ts: set when the body
    -- was replaced by {"expired":true}. The row itself is never deleted.
    -- state_change: added by a migration in db.ts. For a lifecycle webhook,
    -- the incident state change it applied ("joining -> waiting_room").
);
CREATE INDEX IF NOT EXISTS webhook_events_by_status ON webhook_events (status, arrival);
CREATE INDEX IF NOT EXISTS webhook_events_by_bot ON webhook_events (bot_id, status);

CREATE TABLE IF NOT EXISTS utterances (
    incident_id      TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    -- 1, 2, 3... per incident in arrival order. The public ID is "U" || seq.
    seq              INTEGER NOT NULL,
    -- The webhook-id (or replay fixture ID) it came from. A redelivered or
    -- reprocessed event therefore cannot add the same utterance twice.
    source_id        TEXT NOT NULL UNIQUE,
    participant_id   TEXT,
    speaker          TEXT NOT NULL,
    text             TEXT NOT NULL,
    started_at       TEXT NOT NULL,
    start_offset_sec REAL,
    end_offset_sec   REAL,
    PRIMARY KEY (incident_id, seq)
);

CREATE TABLE IF NOT EXISTS participants (
    incident_id TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    id          TEXT NOT NULL,                       -- platform participant ID
    stable_id   TEXT,                                -- Meet static_participant_id, if signed in
    name        TEXT NOT NULL,
    is_host     INTEGER NOT NULL,
    is_bot      INTEGER NOT NULL,
    joined_at   TEXT NOT NULL,
    left_at     TEXT,
    PRIMARY KEY (incident_id, id)
);

CREATE TABLE IF NOT EXISTS timeline_entries (
    incident_id       TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    id                TEXT NOT NULL,                 -- "T3"
    kind              TEXT NOT NULL,
    summary           TEXT NOT NULL,
    hypothesis_status TEXT,
    speaker           TEXT,
    occurred_at       TEXT NOT NULL,
    evidence          TEXT NOT NULL,                 -- JSON array of utterance IDs
    quote             TEXT,
    superseded_by     TEXT,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL,
    PRIMARY KEY (incident_id, id)
);

CREATE TABLE IF NOT EXISTS action_items (
    incident_id TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    id          TEXT NOT NULL,                       -- "A2"
    description TEXT NOT NULL,
    owner       TEXT,
    status      TEXT NOT NULL,
    evidence    TEXT NOT NULL,                       -- JSON array of utterance IDs
    quote       TEXT,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    PRIMARY KEY (incident_id, id)
);

-- The current situation only; each analysis commit replaces it.
CREATE TABLE IF NOT EXISTS situations (
    incident_id       TEXT PRIMARY KEY REFERENCES incidents (id) ON DELETE CASCADE,
    briefing          TEXT NOT NULL,
    impact            TEXT,
    mitigation_status TEXT,
    open_questions    TEXT NOT NULL,                 -- JSON array of strings
    root_cause        TEXT NOT NULL,                 -- JSON RootCause
    updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_messages (
    id          TEXT PRIMARY KEY,
    incident_id TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    -- Inbound messages only: the webhook-id they came from, for idempotency.
    source_id   TEXT UNIQUE,
    direction   TEXT NOT NULL,
    kind        TEXT NOT NULL,
    sender      TEXT,
    recipients  TEXT,
    text        TEXT NOT NULL,
    status      TEXT NOT NULL,
    error       TEXT,
    created_at  TEXT NOT NULL
);

-- Reports are revisions; the latest is the highest revision number.
-- source ('generated' or 'edited'), based_on_revision and edited_at are added
-- by migrate() in db.ts, so databases from before editing existed gain them too.
CREATE TABLE IF NOT EXISTS postmortems (
    incident_id        TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    revision           INTEGER NOT NULL,
    markdown           TEXT NOT NULL,
    covers_through_seq INTEGER NOT NULL,
    analysis_revision  INTEGER NOT NULL,
    complete           INTEGER NOT NULL,
    incomplete_reason  TEXT,
    stale              INTEGER NOT NULL DEFAULT 0,
    model              TEXT NOT NULL,
    generated_at       TEXT NOT NULL,
    PRIMARY KEY (incident_id, revision)
);

-- A plain log of notable events and integration errors for the dashboard.
-- incident_id is null for events that belong to no incident, such as a
-- webhook that failed signature verification.
CREATE TABLE IF NOT EXISTS activity (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    incident_id TEXT REFERENCES incidents (id) ON DELETE CASCADE,
    level       TEXT NOT NULL,
    source      TEXT NOT NULL,
    message     TEXT NOT NULL,
    created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS activity_by_incident ON activity (incident_id, id);

-- ---------------------------------------------------------------------------
-- Developer diagnostics (src/server/diagnostics). Nothing here holds prompt,
-- transcript or chat text.
-- ---------------------------------------------------------------------------

-- One row per model call. incident_id is null for calls that belong to no incident.
CREATE TABLE IF NOT EXISTS model_calls (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    incident_id   TEXT REFERENCES incidents (id) ON DELETE CASCADE,
    purpose       TEXT NOT NULL,                     -- analyze | narrative | answer | check
    model         TEXT NOT NULL,
    started_at    TEXT NOT NULL,
    duration_ms   REAL NOT NULL,
    input_tokens  INTEGER,
    output_tokens INTEGER,
    outcome       TEXT NOT NULL,                     -- ok | error | refusal
    error_class   TEXT                               -- e.g. rate_limited, timeout
);
CREATE INDEX IF NOT EXISTS model_calls_by_incident ON model_calls (incident_id, id);

-- Each committed analysis batch: exactly which utterances it covered and the
-- analysis revision it produced. "rebuild" batches come from re-analyzing the
-- whole transcript after the call; "live" ones ran during it.
CREATE TABLE IF NOT EXISTS analysis_batches (
    incident_id       TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    batch             INTEGER NOT NULL,              -- 1, 2, 3... per incident
    kind              TEXT NOT NULL,                 -- live | rebuild
    analysis_revision INTEGER NOT NULL,
    utterance_ids     TEXT NOT NULL,                 -- JSON array, e.g. ["U4","U5"]
    model_call_id     INTEGER,                       -- model_calls.id of the call that produced it
    created_at        TEXT NOT NULL,
    PRIMARY KEY (incident_id, batch)
);

-- Webhooks refused because the signature did not verify. Only a count: the
-- request itself is never stored.
CREATE TABLE IF NOT EXISTS signature_rejections (
    route       TEXT PRIMARY KEY,                    -- realtime | status
    count       INTEGER NOT NULL DEFAULT 0,
    last_at     TEXT
);
-- External posts (Slack, Discord). One row per message the app decided to send.
-- delivery_key is {incidentId}:{target}:{event}:{sourceId}, so a repeated app
-- event (a retried webhook, a regenerated postmortem) can never queue a second
-- send. That deduplicates the app's own decisions only: delivery itself is
-- best-effort, never exactly-once.
--   pending    being sent, or waiting to retry after a 429 or 5xx
--   delivered  the destination answered 2xx
--   failed     the destination refused it, or retries ran out
--   ambiguous  the request went out but no answer came back, so it may or may
--              not have been posted. Never retried automatically.
CREATE TABLE IF NOT EXISTS output_deliveries (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    incident_id  TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    target       TEXT NOT NULL,                      -- slack | discord
    event        TEXT NOT NULL,                      -- recording_started | catchup | postmortem
    delivery_key TEXT NOT NULL UNIQUE,
    payload      TEXT NOT NULL,                      -- the rendered request body (JSON), resent as is
    status       TEXT NOT NULL,
    attempts     INTEGER NOT NULL DEFAULT 0,
    last_error   TEXT,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS output_deliveries_by_incident ON output_deliveries (incident_id, id);
