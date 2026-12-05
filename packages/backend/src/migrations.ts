import type { Database } from "bun:sqlite";
import { logger } from "./logger.js";
import { canonicalizeMessageContentMigration } from "./migrations/canonicalize-message-content.js";
import { automationSourcesAsLocations } from "./migrations/automation-sources-as-locations.js";
import { moveMcpServersToExtension } from "./migrations/move-mcp-servers.js";
import { sourcesWithoutProjects } from "./migrations/sources-without-projects.js";

export type Migration = [name: string, migration: string | ((db: Database) => void)];

export const MIGRATIONS: Migration[] = [
  [
    "001_create_projects",
    `CREATE TABLE IF NOT EXISTS projects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_opened_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
  ],
  [
    "002_add_base_branch",
    "ALTER TABLE projects ADD COLUMN base_branch TEXT NOT NULL DEFAULT 'main'",
  ],
  [
    "003_create_sessions",
    `CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      model_provider TEXT,
      model_id TEXT,
      thinking_level TEXT DEFAULT 'off'
    )`,
  ],
  [
    "004_create_session_messages",
    `CREATE TABLE session_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL,
      message_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(session_id, seq)
    )`,
  ],
  [
    "005_session_indexes",
    `CREATE INDEX idx_session_messages_session ON session_messages(session_id, seq);
     CREATE INDEX idx_sessions_project ON sessions(project_id, updated_at DESC)`,
  ],
  [
    "006_create_tasks",
    `CREATE TABLE tasks (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
       title TEXT NOT NULL,
       description TEXT,
       branch_name TEXT NOT NULL,
       created_at TEXT NOT NULL DEFAULT (datetime('now')),
       updated_at TEXT NOT NULL DEFAULT (datetime('now'))
     );
     CREATE INDEX idx_tasks_project ON tasks(project_id, updated_at DESC)`,
  ],
  [
    "007_add_session_task_id",
    `ALTER TABLE sessions ADD COLUMN task_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE`,
  ],
  [
    "008_add_task_status",
    `ALTER TABLE tasks ADD COLUMN status TEXT NOT NULL DEFAULT 'open'`,
  ],
  [
    "009_timestamps_utc_suffix",
    `UPDATE projects SET created_at = created_at || 'Z' WHERE created_at NOT LIKE '%Z';
     UPDATE projects SET last_opened_at = last_opened_at || 'Z' WHERE last_opened_at NOT LIKE '%Z';
     UPDATE sessions SET created_at = created_at || 'Z' WHERE created_at NOT LIKE '%Z';
     UPDATE sessions SET updated_at = updated_at || 'Z' WHERE updated_at NOT LIKE '%Z';
     UPDATE session_messages SET created_at = created_at || 'Z' WHERE created_at NOT LIKE '%Z';
     UPDATE tasks SET created_at = created_at || 'Z' WHERE created_at NOT LIKE '%Z';
     UPDATE tasks SET updated_at = updated_at || 'Z' WHERE updated_at NOT LIKE '%Z'`,
  ],
  [
    "010_rename_task_status_merged_to_closed",
    `UPDATE tasks SET status = 'closed' WHERE status = 'merged'`,
  ],
  [
    "011_add_task_base_commit",
    `ALTER TABLE tasks ADD COLUMN base_commit TEXT`,
  ],
  [
    "012_add_parent_session_id",
    `ALTER TABLE sessions ADD COLUMN parent_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL`,
  ],
  [
    "013_remove_duplicate_compaction_markers",
    `DELETE FROM session_messages WHERE role = 'compaction_summary'`,
  ],
  [
    "014_create_settings",
    `CREATE TABLE settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
  ],
  [
    "015_create_auth_credentials",
    `CREATE TABLE auth_credentials (
       provider TEXT NOT NULL,
       type TEXT NOT NULL CHECK(type IN ('api_key', 'oauth')),
       value TEXT NOT NULL,
       updated_at TEXT NOT NULL DEFAULT (datetime('now')),
       PRIMARY KEY (provider, type)
     );
     INSERT INTO auth_credentials (provider, type, value, updated_at)
     SELECT substr(key, 9), 'api_key', value, updated_at
     FROM settings
     WHERE key LIKE 'api_key_%'
     ON CONFLICT(provider, type) DO NOTHING;
     INSERT INTO auth_credentials (provider, type, value, updated_at)
     SELECT substr(key, 7), 'oauth', value, updated_at
     FROM settings
     WHERE key LIKE 'oauth_%'
     ON CONFLICT(provider, type) DO NOTHING;
     DELETE FROM settings WHERE key LIKE 'api_key_%' OR key LIKE 'oauth_%'`,
  ],
  [
    "016_add_session_agent_runtime_type",
    `ALTER TABLE sessions ADD COLUMN agent_runtime_type TEXT NOT NULL DEFAULT 'pi';
     UPDATE sessions
     SET agent_runtime_type = 'pi'
     WHERE agent_runtime_type IS NULL OR agent_runtime_type = ''`,
  ],
  [
    "017_rename_thinking_signature",
    `UPDATE session_messages
     SET message_json = REPLACE(message_json, '"signature":', '"thinkingSignature":')
     WHERE role = 'assistant'
       AND message_json LIKE '%"signature":%'
       AND message_json NOT LIKE '%"thinkingSignature":%'`,
  ],
  [
    "018_create_session_attachments",
    `CREATE TABLE session_attachments (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      filename TEXT,
      byte_size INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      data BLOB,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      pruned_at TEXT,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
      UNIQUE (session_id, sha256, mime_type)
    );
    CREATE INDEX idx_session_attachments_session ON session_attachments(session_id, created_at DESC)`,
  ],
  [
    "019_add_session_attachment_dimensions",
    `ALTER TABLE session_attachments ADD COLUMN width INTEGER;
     ALTER TABLE session_attachments ADD COLUMN height INTEGER`,
  ],
  [
    "020_canonicalize_message_content",
    canonicalizeMessageContentMigration,
  ],
  [
    "021_add_session_activity_state",
    `ALTER TABLE sessions ADD COLUMN activity_state TEXT CHECK(activity_state IN ('running', 'finished'))`,
  ],
  [
    "022_create_code_reviews",
    `CREATE TABLE code_reviews (
      id TEXT PRIMARY KEY,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'submitted', 'abandoned')),
      annotations_json TEXT NOT NULL CHECK(json_valid(annotations_json)),
      revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE INDEX idx_code_reviews_scope
      ON code_reviews(project_id, task_id, status, updated_at DESC)`,
  ],
  [
    "023_unique_open_code_review_scope",
    `CREATE UNIQUE INDEX idx_code_reviews_open_task_scope
       ON code_reviews(project_id, task_id)
       WHERE status = 'open' AND task_id IS NOT NULL;
     CREATE UNIQUE INDEX idx_code_reviews_open_project_scope
       ON code_reviews(project_id)
       WHERE status = 'open' AND task_id IS NULL`,
  ],
  [
    "024_add_code_review_submission_receipt",
    `ALTER TABLE code_reviews ADD COLUMN submitted_session_id TEXT;
     ALTER TABLE code_reviews ADD COLUMN submitted_message_id INTEGER;
     CREATE UNIQUE INDEX idx_code_reviews_submitted_message
       ON code_reviews(submitted_message_id)
       WHERE submitted_message_id IS NOT NULL`,
  ],
  [
    "025_make_code_reviews_pending_only",
    `PRAGMA foreign_keys = OFF;
     DROP INDEX idx_code_reviews_scope;
     DROP INDEX idx_code_reviews_open_task_scope;
     DROP INDEX idx_code_reviews_open_project_scope;
     DROP INDEX idx_code_reviews_submitted_message;
     ALTER TABLE code_reviews RENAME TO code_review_history;
     CREATE TABLE code_reviews (
       id TEXT PRIMARY KEY,
       project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
       task_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
       annotations_json TEXT NOT NULL CHECK(json_valid(annotations_json)),
       revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0),
       created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
       updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
     );
     INSERT INTO code_reviews
       (id, project_id, task_id, annotations_json, revision, created_at, updated_at)
       SELECT id, project_id, task_id, annotations_json, revision, created_at, updated_at
       FROM code_review_history
       WHERE status = 'open';
     DROP TABLE code_review_history;
     CREATE INDEX idx_code_reviews_scope
       ON code_reviews(project_id, task_id, updated_at DESC);
     CREATE UNIQUE INDEX idx_code_reviews_pending_task_scope
       ON code_reviews(project_id, task_id)
       WHERE task_id IS NOT NULL;
     CREATE UNIQUE INDEX idx_code_reviews_pending_project_scope
       ON code_reviews(project_id)
       WHERE task_id IS NULL;
     PRAGMA foreign_keys = ON`,
  ],
  [
    "026_add_session_message_ancestry",
    `ALTER TABLE session_messages
       ADD COLUMN parent_id INTEGER REFERENCES session_messages(id) ON DELETE SET NULL;
     ALTER TABLE session_messages ADD COLUMN harness_id TEXT;
     UPDATE session_messages AS child
     SET parent_id = (
       SELECT parent.id
       FROM session_messages AS parent
       WHERE parent.session_id = child.session_id
         AND parent.seq < child.seq
       ORDER BY parent.seq DESC
       LIMIT 1
     );
     CREATE UNIQUE INDEX idx_session_messages_session_harness_id
       ON session_messages(session_id, harness_id)
       WHERE harness_id IS NOT NULL`,
  ],
  [
    "027_add_agent_harness_storage",
    `ALTER TABLE sessions ADD COLUMN harness_next_seq INTEGER NOT NULL DEFAULT 1;
     CREATE TABLE pi_values (
       session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
       namespace TEXT NOT NULL,
       key TEXT NOT NULL,
       seq INTEGER NOT NULL,
       value_json TEXT NOT NULL CHECK(json_valid(value_json)),
       PRIMARY KEY(session_id, namespace, key)
     );
     CREATE TABLE pi_lists (
       session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
       namespace TEXT NOT NULL,
       key TEXT NOT NULL,
       seq INTEGER NOT NULL,
       value_json TEXT NOT NULL CHECK(json_valid(value_json)),
       PRIMARY KEY(session_id, namespace, key, seq)
     );
     CREATE TABLE pi_usage (
       session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
       id TEXT NOT NULL,
       seq INTEGER NOT NULL,
       entry_id TEXT,
       adjustment INTEGER NOT NULL,
       usage_json TEXT NOT NULL CHECK(json_valid(usage_json)),
       details_json TEXT CHECK(details_json IS NULL OR json_valid(details_json)),
       PRIMARY KEY(session_id, id),
       UNIQUE(session_id, seq)
     )`,
  ],
  [
    "028_add_session_organization_timestamps",
    `ALTER TABLE sessions ADD COLUMN pinned_at TEXT;
     ALTER TABLE sessions ADD COLUMN archived_at TEXT`,
  ],
  [
    "029_internal_nodes_and_sources",
    `CREATE TABLE nodes (id TEXT PRIMARY KEY, name TEXT NOT NULL);
     INSERT INTO nodes VALUES ('internal', 'Internal');
     CREATE TABLE sources (
       id INTEGER PRIMARY KEY,
       project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
       node_id TEXT NOT NULL REFERENCES nodes(id),
       path TEXT NOT NULL,
       UNIQUE(project_id, node_id, path)
     );
     INSERT INTO sources (project_id, node_id, path) SELECT id, 'internal', path FROM projects;
     ALTER TABLE sessions ADD COLUMN source_id INTEGER REFERENCES sources(id);
     UPDATE sessions SET source_id = (SELECT id FROM sources WHERE sources.project_id = sessions.project_id);
     CREATE INDEX idx_sessions_source ON sessions(source_id);
     CREATE TRIGGER session_source_insert BEFORE INSERT ON sessions
       WHEN NEW.source_id IS NULL OR NOT EXISTS (SELECT 1 FROM sources WHERE id = NEW.source_id AND project_id = NEW.project_id)
       BEGIN SELECT RAISE(ABORT, 'session source/project mismatch'); END;
     CREATE TRIGGER session_source_update BEFORE UPDATE OF source_id, project_id ON sessions
       WHEN NEW.source_id IS NULL OR NOT EXISTS (SELECT 1 FROM sources WHERE id = NEW.source_id AND project_id = NEW.project_id)
       BEGIN SELECT RAISE(ABORT, 'session source/project mismatch'); END;
     CREATE TRIGGER internal_project_source_insert AFTER INSERT ON projects
       BEGIN INSERT INTO sources (project_id, node_id, path) VALUES (NEW.id, 'internal', NEW.path); END;
     CREATE TRIGGER internal_project_source_update AFTER UPDATE OF path ON projects
       BEGIN UPDATE sources SET path = NEW.path WHERE project_id = NEW.id AND node_id = 'internal' AND path = OLD.path; END;`,
  ],
  [
    "030_node_command_outbox",
    `CREATE TABLE node_command_outbox (
       id TEXT PRIMARY KEY,
       session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
       command_json TEXT NOT NULL CHECK(json_valid(command_json)),
       state TEXT NOT NULL CHECK(state IN ('queued', 'dispatching', 'admitted', 'failed', 'unknown')),
       result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
       created_at TEXT NOT NULL DEFAULT (datetime('now'))
     );
     CREATE INDEX idx_node_command_outbox_state ON node_command_outbox(state, created_at);
     CREATE UNIQUE INDEX idx_node_command_outbox_session_provision ON node_command_outbox(session_id) WHERE json_extract(command_json, '$.op') = 'session.provision';`,
  ],
  [
    "031_node_input_outbox",
    `CREATE UNIQUE INDEX idx_node_command_client_id ON node_command_outbox(session_id, json_extract(command_json, '$.clientId'))
       WHERE json_extract(command_json, '$.clientId') IS NOT NULL;`,
  ],
  [
    "032_node_replica_receipts",
    `ALTER TABLE sessions ADD COLUMN storage_owner TEXT NOT NULL DEFAULT 'server'
       CHECK(storage_owner IN ('server', 'internal-node'));
     CREATE TABLE node_replica_receipts (
       session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
       start_seq INTEGER NOT NULL, writes_json TEXT NOT NULL,
       PRIMARY KEY(session_id, start_seq)
     );`,
  ],
  [
    "033_node_lifecycle_receipts",
    `CREATE TABLE node_lifecycle_receipts (
       session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
       run_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('started', 'settled')),
       payload_json TEXT NOT NULL,
       PRIMARY KEY(session_id, run_id, kind)
     );`,
  ],
  [
    // Node-created images arrive under node-assigned IDs, and a transcript reference must resolve to
    // exactly its ID, so one session may hold identical bytes under several IDs: the per-session
    // (sha256, mime_type) uniqueness becomes a lookup index. SQLite cannot drop a table constraint,
    // so the table is rebuilt with every row.
    "034_session_attachment_node_ids",
    (db: Database) => db.transaction(() => db.exec(`
      CREATE TABLE session_attachments_034 (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        filename TEXT,
        byte_size INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        data BLOB,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        pruned_at TEXT,
        width INTEGER,
        height INTEGER,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
      INSERT INTO session_attachments_034 (id, session_id, kind, mime_type, filename, byte_size, sha256, data, created_at, pruned_at, width, height)
        SELECT id, session_id, kind, mime_type, filename, byte_size, sha256, data, created_at, pruned_at, width, height FROM session_attachments;
      DROP TABLE session_attachments;
      ALTER TABLE session_attachments_034 RENAME TO session_attachments;
      CREATE INDEX idx_session_attachments_session ON session_attachments(session_id, created_at DESC);
      CREATE INDEX idx_session_attachments_content ON session_attachments(session_id, sha256, mime_type);
    `))(),
  ],
  [
    // Replay detection moves from append-only receipts to per-session watermarks: a committed batch is
    // already applied when it starts below `sessions.harness_next_seq` (the last batch's start and hash
    // detect a divergent replay of it), and a lifecycle report when it is the last one applied (its
    // run, kind and payload hash). `settlement_count`/`settlement_json` order and describe the latest
    // settlement for waits. No backfill: existing sessions start without a last batch or report.
    "035_node_session_watermarks",
    (db: Database) => db.transaction(() => db.exec(`CREATE TABLE node_session_watermarks (
       session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
       commit_start_seq INTEGER, commit_sha256 TEXT,
       report_run_id TEXT, report_kind TEXT CHECK(report_kind IN ('started', 'settled')), report_sha256 TEXT,
       settlement_count INTEGER NOT NULL DEFAULT 0,
       settlement_json TEXT CHECK(settlement_json IS NULL OR json_valid(settlement_json))
     );
     DROP TABLE node_replica_receipts;
     DROP TABLE node_lifecycle_receipts;`))(),
  ],
  [
    // A session's placement becomes a column written with the outbox change that causes it, and the
    // outbox becomes a queue: settled commands are deleted, so they can no longer be read as the
    // session's open state. Existing rows: at rest on the server, else provisioned on its node; a
    // session whose latest provision/move is still pending is provisioning/moving (a move re-points
    // the session at its target source), one whose latest recorded provision/move failed or was
    // interrupted is provision_failed/move_failed. Every settled command is then deleted.
    // `settlement_next_seq` is the replica's `harness_next_seq` when the latest settlement was applied,
    // so a wait can tell whether an admitted input (by its replica seq) is covered by it; existing
    // settlements are taken to cover the whole replica.
    "036_session_placement_status",
    (db: Database) => db.transaction(() => db.exec(`
      ALTER TABLE sessions ADD COLUMN placement_status TEXT NOT NULL DEFAULT 'server'
        CHECK(placement_status IN ('server', 'provisioning', 'provisioned', 'provision_failed', 'moving', 'move_failed'));
      ALTER TABLE sessions ADD COLUMN status_error TEXT;
      UPDATE sessions SET placement_status = CASE storage_owner WHEN 'server' THEN 'server' ELSE 'provisioned' END;
      UPDATE sessions SET
        placement_status = CASE latest.op WHEN 'session.provision' THEN 'provision_failed' ELSE 'move_failed' END,
        status_error = CASE latest.state WHEN 'unknown' THEN 'Interrupted by a server restart'
          ELSE coalesce(json_extract(latest.result_json, '$.error.message'), 'unknown error') END
      FROM (SELECT session_id, json_extract(command_json, '$.op') AS op, state, result_json, MAX(rowid)
            FROM node_command_outbox WHERE json_extract(command_json, '$.op') IN ('session.provision', 'session.hydrate')
            GROUP BY session_id) AS latest
      WHERE latest.session_id = sessions.id AND latest.state IN ('failed', 'unknown');
      UPDATE sessions SET placement_status = 'provisioning', status_error = NULL WHERE id IN (
        SELECT session_id FROM node_command_outbox WHERE state IN ('queued', 'dispatching')
          AND json_extract(command_json, '$.op') = 'session.provision');
      UPDATE sessions SET placement_status = 'moving', status_error = NULL, source_id = pending.target
      FROM (SELECT session_id, json_extract(command_json, '$.targetSourceId') AS target, MIN(rowid)
            FROM node_command_outbox WHERE state IN ('queued', 'dispatching')
              AND json_extract(command_json, '$.op') = 'session.hydrate' GROUP BY session_id) AS pending
      WHERE pending.session_id = sessions.id;
      DELETE FROM node_command_outbox WHERE state NOT IN ('queued', 'dispatching');
      ALTER TABLE node_session_watermarks ADD COLUMN settlement_next_seq INTEGER;
      UPDATE node_session_watermarks SET settlement_next_seq =
        (SELECT harness_next_seq FROM sessions WHERE sessions.id = node_session_watermarks.session_id)
        WHERE settlement_json IS NOT NULL;
    `))(),
  ],
  [
    // The server no longer executes sessions, so `placement_status` alone says where a session lives and
    // `storage_owner` goes. A failed move now returns the session to its resting state (`server` for one
    // at rest, `provisioned` for a node-owned one) keeping its reason in `status_error`, so `move_failed`
    // is mapped by the owner it had and leaves the CHECK. A pending move records the state it reverts to
    // (`revertTo`) on its hydrate command; for existing moves the previous source is unknown, so it
    // reverts to its current (target) source, whose node answers `not_found` and re-hydrates it. SQLite
    // cannot change a CHECK in place: the column is re-added under a temporary name, copied, the old one
    // dropped and the new one renamed; DROP COLUMN keeps the table, its rows, indexes, triggers and FKs.
    "037_drop_session_storage_owner",
    (db: Database) => db.transaction(() => db.exec(`
      UPDATE sessions SET placement_status = CASE storage_owner WHEN 'server' THEN 'server' ELSE 'provisioned' END
        WHERE placement_status = 'move_failed';
      UPDATE node_command_outbox SET command_json = json_set(command_json, '$.revertTo',
          json_object('status', CASE s.storage_owner WHEN 'server' THEN 'server' ELSE 'provisioned' END, 'sourceId', s.source_id))
        FROM sessions s
        WHERE s.id = node_command_outbox.session_id AND node_command_outbox.state IN ('queued', 'dispatching')
          AND json_extract(node_command_outbox.command_json, '$.op') = 'session.hydrate';
      ALTER TABLE sessions ADD COLUMN placement_status_037 TEXT NOT NULL DEFAULT 'server'
        CHECK(placement_status_037 IN ('server', 'provisioning', 'provisioned', 'provision_failed', 'moving'));
      UPDATE sessions SET placement_status_037 = placement_status;
      ALTER TABLE sessions DROP COLUMN placement_status;
      ALTER TABLE sessions RENAME COLUMN placement_status_037 TO placement_status;
      ALTER TABLE sessions DROP COLUMN storage_owner;
    `))(),
  ],
  [
    // A session at rest on the server runs nowhere; a `running` it kept from when the server still ran
    // sessions is stale. It reads as finished (as the activity snapshot used to repair it on read), so
    // activity is read from the column alone.
    "038_clear_stale_server_running",
    `UPDATE sessions SET activity_state = 'finished' WHERE placement_status = 'server' AND activity_state = 'running';`,
  ],
  [
    // The outbox is a queue (036): only `queued`, `dispatching` and (until notified) `failed` rows
    // exist, so `admitted` and `unknown` leave the CHECK. SQLite cannot change a CHECK in place: the
    // table is rebuilt with every row under its rowid (delivery order) and its indexes recreated.
    "039_outbox_queue_states",
    (db: Database) => db.transaction(() => db.exec(`
      CREATE TABLE node_command_outbox_039 (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        command_json TEXT NOT NULL CHECK(json_valid(command_json)),
        state TEXT NOT NULL CHECK(state IN ('queued', 'dispatching', 'failed')),
        result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO node_command_outbox_039 (rowid, id, session_id, command_json, state, result_json, created_at)
        SELECT rowid, id, session_id, command_json, state, result_json, created_at FROM node_command_outbox;
      DROP TABLE node_command_outbox;
      ALTER TABLE node_command_outbox_039 RENAME TO node_command_outbox;
      CREATE INDEX idx_node_command_outbox_state ON node_command_outbox(state, created_at);
      CREATE UNIQUE INDEX idx_node_command_outbox_session_provision ON node_command_outbox(session_id) WHERE json_extract(command_json, '$.op') = 'session.provision';
      CREATE UNIQUE INDEX idx_node_command_client_id ON node_command_outbox(session_id, json_extract(command_json, '$.clientId'))
        WHERE json_extract(command_json, '$.clientId') IS NOT NULL;
    `))(),
  ],
  [
    // Node data of deleted sessions: a session row deleted in any way (directly, with its task or its
    // project) leaves one row per node, deleted once that node acknowledged `session.delete`. Previous
    // owners are not recorded, so every node is told (a node holding nothing just acknowledges).
    "040_node_session_deletions",
    `CREATE TABLE node_session_deletions (
       session_id TEXT NOT NULL,
       node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
       PRIMARY KEY (session_id, node_id)
     );
     CREATE TRIGGER sessions_node_deletions AFTER DELETE ON sessions BEGIN
       INSERT OR IGNORE INTO node_session_deletions (session_id, node_id) SELECT OLD.id, id FROM nodes;
     END`,
  ],
  [
    // The node holds nothing durable (ADR-015): nothing provisions or hydrates a session, and a deleted
    // session's node is told `session.close` at deletion, best effort. Provision and hydrate commands
    // still queued from before the cutover are dropped, with the index that kept one provision per session,
    // and so are the deletion records and their trigger.
    "041_drop_replica_commands_and_node_deletions",
    `DELETE FROM node_command_outbox WHERE json_extract(command_json, '$.op') IN ('session.provision', 'session.hydrate');
     DROP INDEX idx_node_command_outbox_session_provision;
     DROP TRIGGER sessions_node_deletions;
     DROP TABLE node_session_deletions;`,
  ],
  [
    // The server's storage is the only copy (ADR-015): there is no replica to reconcile, so replica
    // watermarks go, and what node lifecycle reports leave behind moves onto the session row: the run a
    // `session.started` began and no settlement has ended (`run_id`: a repeated start of it applies
    // nothing, and crash recovery settles it under that ID), and the latest settlement for waits. Placement
    // is the session's source, so `placement_status` and `status_error` go too.
    "042_session_runs_on_sessions",
    (db: Database) => db.transaction(() => db.exec(`
      ALTER TABLE sessions ADD COLUMN run_id TEXT;
      ALTER TABLE sessions ADD COLUMN settlement_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE sessions ADD COLUMN settlement_json TEXT CHECK(settlement_json IS NULL OR json_valid(settlement_json));
      ALTER TABLE sessions ADD COLUMN settlement_next_seq INTEGER;
      UPDATE sessions SET run_id = CASE w.report_kind WHEN 'started' THEN w.report_run_id END,
        settlement_count = w.settlement_count, settlement_json = w.settlement_json, settlement_next_seq = w.settlement_next_seq
        FROM node_session_watermarks w WHERE w.session_id = sessions.id;
      DROP TABLE node_session_watermarks;
      ALTER TABLE sessions DROP COLUMN placement_status;
      ALTER TABLE sessions DROP COLUMN status_error;
    `))(),
  ],
  [
    // A project's first source is created with it, on the node its creator chose (`createProject`), and
    // a path edit moves that source: no trigger places it on the seeded node.
    "043_explicit_project_sources",
    `DROP TRIGGER internal_project_source_insert;
     DROP TRIGGER internal_project_source_update;`,
  ],
  [
    // A checkout's path belongs to its source alone: `projects.path` goes, and the rule it enforced (one
    // project per checkout) becomes a unique (node, path) on sources. SQLite cannot drop a UNIQUE column,
    // so the table is rebuilt with every row under its ID, with foreign keys off so dropping the old table
    // cascades nowhere; they are checked before the rebuild commits.
    "044_paths_belong_to_sources",
    (db: Database) => {
      db.exec("PRAGMA foreign_keys = OFF");
      try {
        db.transaction(() => {
          db.exec(`
            CREATE TABLE projects_044 (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              name TEXT NOT NULL,
              base_branch TEXT NOT NULL DEFAULT 'main',
              created_at TEXT NOT NULL DEFAULT (datetime('now')),
              last_opened_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            INSERT INTO projects_044 (id, name, base_branch, created_at, last_opened_at)
              SELECT id, name, base_branch, created_at, last_opened_at FROM projects;
            DROP TABLE projects;
            ALTER TABLE projects_044 RENAME TO projects;
            CREATE UNIQUE INDEX idx_sources_checkout ON sources(node_id, path);
          `);
          const violations = db.query("PRAGMA foreign_key_check").all();
          if (violations.length > 0) throw new Error(`Foreign key violations after rebuilding projects: ${JSON.stringify(violations)}`);
        })();
      } finally {
        db.exec("PRAGMA foreign_keys = ON");
      }
    },
  ],
  [
    // A background session is a real session that the browser never shows: session lists, the palette,
    // task session counts and activity snapshots leave it out, and the browser's session cache does not
    // list or badge it. Extensions and server features run their ad hoc sessions this way.
    "045_background_sessions",
    "ALTER TABLE sessions ADD COLUMN background INTEGER NOT NULL DEFAULT 0 CHECK(background IN (0, 1))",
  ],
  [
    // A session's kind defines how it runs: its system prompt, its tools and whether the node appends its
    // environment (sessions/session-kinds.ts). Every existing session is a Reins agent. Kinds are
    // validated in code, not here, so a new kind needs no migration.
    "046_session_kinds",
    "ALTER TABLE sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'agent'",
  ],
  [
    // A node resends a commit or a settlement whose reply it lost, under the ID it first sent it with. A
    // session's commits and its reports each go one at a time, so only the last applied one can come
    // again: the session row keeps that commit's ID and result, and that settlement's ID, written in the
    // transaction that applied them.
    "047_node_replay_ids",
    `ALTER TABLE sessions ADD COLUMN last_commit_id TEXT;
     ALTER TABLE sessions ADD COLUMN last_commit_json TEXT CHECK(last_commit_json IS NULL OR json_valid(last_commit_json));
     ALTER TABLE sessions ADD COLUMN last_settlement_id TEXT;`,
  ],
  [
    // Closing a task quiets its sessions: a run in flight when the task closed settles without unread
    // activity, while a session resumed after the close notifies as usual. Comparing a run's start with
    // its task's close needs both times. Unread activity already on closed tasks predates this rule, so it
    // is cleared now that the activity snapshot no longer leaves closed tasks out.
    "048_task_closed_at_and_run_started_at",
    `ALTER TABLE tasks ADD COLUMN closed_at TEXT;
     UPDATE tasks SET closed_at = updated_at WHERE status = 'closed';
     ALTER TABLE sessions ADD COLUMN run_started_at TEXT;
     UPDATE sessions SET activity_state = NULL
       WHERE activity_state = 'finished' AND task_id IN (SELECT id FROM tasks WHERE status = 'closed');`,
  ],
  [
    // A task is closed exactly while it has a closed_at, so its status is derived from that
    // (task-store.ts) rather than stored twice.
    "049_task_status_from_closed_at",
    "ALTER TABLE tasks DROP COLUMN status",
  ],
  [
    // A remote node pairs by redeeming a single-use code from the settings page with its Ed25519 public
    // key (base64url of the raw 32 bytes), which then authenticates its connections until it is revoked.
    // The seeded local node was never paired: no key (its socket's file permissions authorize it). A grant
    // stores only the SHA-256 of its code, and the node it paired once consumed. Times are ISO UTC strings
    // computed in JS (models/node-pairing.ts), so the defaults are never relied on.
    "050_node_pairing",
    `ALTER TABLE nodes ADD COLUMN public_key TEXT;
     ALTER TABLE nodes ADD COLUMN hostname TEXT;
     ALTER TABLE nodes ADD COLUMN paired_at TEXT;
     ALTER TABLE nodes ADD COLUMN revoked_at TEXT;
     CREATE UNIQUE INDEX idx_nodes_public_key ON nodes(public_key) WHERE public_key IS NOT NULL;
     CREATE TABLE node_pairing_grants (
       id INTEGER PRIMARY KEY,
       code_sha256 TEXT NOT NULL UNIQUE,
       name TEXT,
       created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
       expires_at TEXT NOT NULL,
       consumed_at TEXT,
       node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL
     );`,
  ],
  [
    // Removing a node abandons it rather than deleting its row: sessions hang off its sources, and stay
    // readable and movable. A removed node keeps its key and is refused at every hello; it is no longer
    // listed, offered or used as a project's default source. ISO UTC, computed in JS (models/node.ts).
    "051_node_removed_at",
    "ALTER TABLE nodes ADD COLUMN removed_at TEXT",
  ],
  [
    // Sessions run on the server (ADR-029): submitted work goes straight to the session's runtime, whose
    // durable admission is the record of it, so the command outbox goes. Commands still queued are
    // dropped. A session's automatic resumes at process start (`takeAutoResume`) are counted on its row:
    // the times (ms since the epoch, as JSON) within the window.
    "052_drop_node_command_outbox",
    `DROP TABLE node_command_outbox;
     ALTER TABLE sessions ADD COLUMN auto_resumes TEXT;`,
  ],
  [
    // Pi reads every assistant message's usage unguarded (its providers estimate the context from the last
    // one), and assistant messages stored before Pi recorded usage have none, so their sessions failed
    // every prompt. They get a zero usage (Pi 0.85.1's `Usage`): message entries, and the assistant
    // messages a compaction keeps in its retained tail, which go back into the context. Only the rows that
    // lack one change, and only by the added field.
    "053_zero_usage_on_legacy_assistant_messages",
    (db) => {
      const zero = JSON.stringify({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
      db.transaction(() => {
        db.query(
          `UPDATE session_messages SET message_json = json_set(message_json, '$.message.usage', json(?1))
           WHERE role = 'assistant' AND json_type(message_json, '$.message.usage') IS NULL`,
        ).run(zero);
        // One retained assistant message per row and pass, until none is left without a usage.
        const tails = db.query(
          `UPDATE session_messages SET message_json = json_set(message_json, (
             SELECT '$.retainedTail[' || tail.key || '].usage' FROM json_each(message_json, '$.retainedTail') tail
             WHERE json_extract(tail.value, '$.role') = 'assistant' AND json_type(tail.value, '$.usage') IS NULL
             ORDER BY tail.key LIMIT 1
           ), json(?1))
           WHERE role = 'compaction' AND EXISTS (
             SELECT 1 FROM json_each(message_json, '$.retainedTail') tail
             WHERE json_extract(tail.value, '$.role') = 'assistant' AND json_type(tail.value, '$.usage') IS NULL
           )`,
        );
        while (tails.run(zero).changes > 0);
      })();
    },
  ],
  [
    // Sessions run on the server (ADR-029): no node commits a session's storage over a link, so no commit
    // is resent under its ID (047's `last_commit_id`/`last_commit_json`).
    "054_drop_node_commit_replay",
    `ALTER TABLE sessions DROP COLUMN last_commit_id;
     ALTER TABLE sessions DROP COLUMN last_commit_json;`,
  ],
  [
    // Sessions run on the server (ADR-029): a settlement is created in-process and applied once, never
    // resent, so there is no repeat for 047's `last_settlement_id` to recognise.
    "055_drop_settlement_replay",
    "ALTER TABLE sessions DROP COLUMN last_settlement_id",
  ],
  [
    // Pending runs come from Pi's lane state (pi/run-state.ts), not the row's `'running'`, and a session's
    // last recorded run end names Pi's operation and who ended it (`{operationId, source}`). Existing
    // records get them from the lane: a failed end of a session not running whose lane still has an
    // operation in progress was Reins giving that operation up (`reins`); any other is Pi's last operation
    // (`pi`). Records written meanwhile by runtimes on older code lack them, which readers allow. The
    // partial index holds only lanes with work, for recovery's scan at process start.
    "056_settlement_operation_ids",
    `UPDATE sessions SET settlement_json = json_set(settlement_json, '$.operationId', backfill.operation_id, '$.source', backfill.source)
     FROM (
       SELECT id, CASE WHEN given_up THEN current_id ELSE last_id END AS operation_id, CASE WHEN given_up THEN 'reins' ELSE 'pi' END AS source
       FROM (
         SELECT sessions.id, lane.current_id, lane.last_id,
           lane.current_id IS NOT NULL AND sessions.activity_state IS NOT 'running' AND json_extract(sessions.settlement_json, '$.status') = 'failed' AS given_up
         FROM sessions JOIN (
           SELECT session_id, json_extract(value_json, '$.currentOperationId') AS current_id, json_extract(value_json, '$.lastOperationId') AS last_id
           FROM pi_values WHERE namespace = 'pi.lane.state' AND key = 'main'
         ) lane ON lane.session_id = sessions.id
         WHERE sessions.settlement_json IS NOT NULL AND json_type(sessions.settlement_json, '$.operationId') IS NULL
       )
     ) backfill
     WHERE backfill.id = sessions.id AND backfill.operation_id IS NOT NULL;
     CREATE INDEX idx_pi_lane_pending ON pi_values(session_id)
       WHERE namespace = 'pi.lane.state' AND key = 'main'
         AND (json_extract(value_json, '$.currentOperationId') IS NOT NULL OR json_array_length(value_json, '$.inbox') > 0);`,
  ],
  [
    // ADR-029: running is the process's live state and Pi's storage says how runs ended, so the row's copy
    // of the run goes: the run in progress and when it started (`run_id`, `run_started_at`), the count of
    // settlements applied and the storage's seq at the last one (`settlement_count`, `settlement_next_seq`).
    // `activity_state` keeps only the unread flag: a stored `running` is a leftover. Runtimes built before
    // this write those columns, so it is applied with a restart.
    "057_drop_session_run_copy",
    (db: Database) => db.transaction(() => db.exec(`
      UPDATE sessions SET activity_state = NULL WHERE activity_state = 'running';
      ALTER TABLE sessions DROP COLUMN run_id;
      ALTER TABLE sessions DROP COLUMN run_started_at;
      ALTER TABLE sessions DROP COLUMN settlement_count;
      ALTER TABLE sessions DROP COLUMN settlement_next_seq;`))(),
  ],
  [
    // Remote MCP servers (docs/dev/mcp-servers.md). `name` is the identifier a server's tools will be
    // namespaced under. `transport` is 'http' (streamable HTTP) or 'sse' (legacy HTTP+SSE);
    // it and a secret's `kind` have no CHECK, so a new one needs no table rebuild.
    // `oauth_redirect_url` is the callback the signed-in client was registered for. A sign-in in progress is
    // the row's `sign_in_*` (its state, hashed, for the callback to find it, and its own callback) with its
    // PKCE verifier and any client it registered among the secrets, so it outlives a reload and replaces
    // the signed-in client only once it completes. Secrets are encrypted (crypto.ts).
    "058_mcp_servers",
    `CREATE TABLE mcp_servers (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       name TEXT NOT NULL UNIQUE,
       description TEXT NOT NULL DEFAULT '',
       url TEXT NOT NULL,
       transport TEXT NOT NULL DEFAULT 'http',
       auth_kind TEXT NOT NULL CHECK (auth_kind IN ('oauth', 'header', 'none')),
       header_name TEXT,
       oauth_client_id TEXT,
       oauth_scope TEXT,
       enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
       oauth_redirect_url TEXT,
       sign_in_state_hash TEXT UNIQUE,
       sign_in_started_at TEXT,
       sign_in_redirect_url TEXT,
       created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
       updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
     );
     CREATE TABLE mcp_server_secrets (
       server_id INTEGER NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
       kind TEXT NOT NULL,
       value TEXT NOT NULL,
       updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
       PRIMARY KEY (server_id, kind)
     );`,
  ],
  [
    // A server's text is the instructions agents are given in their system prompt, not only a description.
    "059_mcp_server_instructions",
    "ALTER TABLE mcp_servers RENAME COLUMN description TO instructions;",
  ],
  [
    // The MCP extension keeps its servers in its own database now (ADR-032): they are copied there first.
    "060_drop_mcp_servers",
    moveMcpServersToExtension,
  ],
  [
    // Each backend extension's secrets (`ServerSdk.secrets`), by key, encrypted with the server's key (ADR-033).
    "061_extension_secrets",
    `CREATE TABLE extension_secrets (
       extension TEXT NOT NULL,
       key TEXT NOT NULL,
       value TEXT NOT NULL,
       updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
       PRIMARY KEY (extension, key)
     );`,
  ],
  [
    // A source is a location any session uses, belonging to no project; a project has a home source and a
    // session optionally a project (ADR-034).
    "062_sources_without_projects",
    sourcesWithoutProjects,
  ],
  [
    // The backend extension that started a session (`reins.sessions.start`): where it came from, and whose
    // settlement listeners hear of its runs.
    "063_session_source_extension",
    "ALTER TABLE sessions ADD COLUMN source_extension TEXT",
  ],
  [
    // Where a project's new sessions work unless they inherit better: a default, not a limit.
    "064_project_default_source",
    "ALTER TABLE projects RENAME COLUMN home_source_id TO default_source_id",
  ],
  [
    // Every extension (docs/dev/extension-loading.md): the built-in ones, recorded the first time an app knows
    // them, and those added from a directory (`path`), under the name their manifest gave. `enabled` is the
    // user's switch: a disabled one is not loaded. `generation` counts explicit reloads, so browsers import an
    // added one's frontend part again. A git source would be another `source_kind`.
    "065_extensions",
    `CREATE TABLE extensions (
      name TEXT PRIMARY KEY,
      source_kind TEXT NOT NULL CHECK (source_kind IN ('built-in', 'path')),
      path TEXT UNIQUE,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      generation INTEGER NOT NULL DEFAULT 0,
      build_id TEXT,
      added_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      CHECK ((source_kind = 'path') = (path IS NOT NULL))
    )`,
  ],
  [
    "066_processes",
    `CREATE TABLE processes (
      owner TEXT NOT NULL,
      node_id TEXT NOT NULL,
      key TEXT NOT NULL,
      process_id TEXT NOT NULL,
      pid INTEGER NOT NULL,
      command_hash TEXT NOT NULL,
      output_offset INTEGER NOT NULL DEFAULT 0,
      ended_json TEXT,
      started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      PRIMARY KEY (owner, node_id, key)
    )`,
  ],
  [
    // A task has a branch of its own only when its creator asks for one,
    // so `branch_name` may be null; and a task records the branch its first run started on (its commit is
    // `base_commit`). Existing tasks keep their branch. SQLite cannot drop NOT NULL, so the table is rebuilt
    // under the same IDs, with foreign keys off so dropping the old one cascades nowhere.
    "067_tasks_without_branches",
    (db: Database) => {
      db.exec("PRAGMA foreign_keys = OFF");
      try {
        db.transaction(() => {
          db.exec(`
            CREATE TABLE tasks_067 (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
              title TEXT NOT NULL,
              description TEXT,
              branch_name TEXT,
              start_branch TEXT,
              base_commit TEXT,
              created_at TEXT NOT NULL DEFAULT (datetime('now')),
              updated_at TEXT NOT NULL DEFAULT (datetime('now')),
              closed_at TEXT
            );
            INSERT INTO tasks_067 (id, project_id, title, description, branch_name, base_commit, created_at, updated_at, closed_at)
              SELECT id, project_id, title, description, branch_name, base_commit, created_at, updated_at, closed_at FROM tasks;
            DROP TABLE tasks;
            ALTER TABLE tasks_067 RENAME TO tasks;
            CREATE INDEX idx_tasks_project ON tasks(project_id, updated_at DESC);
          `);
          const violations = db.query("PRAGMA foreign_key_check").all();
          if (violations.length > 0) throw new Error(`Foreign key violations after rebuilding tasks: ${JSON.stringify(violations)}`);
        })();
      } finally {
        db.exec("PRAGMA foreign_keys = ON");
      }
    },
  ],
  [
    // Notifications (docs/dev/notifications.md): the browsers and apps that turned them on, the notifications
    // each was sent (by tag; `cleared` once its session was read, until the device is told), and the server's
    // VAPID key pair, its private key encrypted with the server's key. A Web Push device whose push service
    // said its subscription is gone keeps its row with no subscription, until it turns notifications on again.
    "068_notifications",
    `CREATE TABLE notification_devices (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('webpush', 'tauri')),
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      endpoint TEXT,
      p256dh TEXT,
      auth TEXT,
      origin TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      CHECK ((endpoint IS NULL) = (p256dh IS NULL) AND (endpoint IS NULL) = (auth IS NULL)),
      CHECK (kind = 'webpush' OR endpoint IS NULL)
    );
    CREATE TABLE notification_outbox (
      device_id TEXT NOT NULL REFERENCES notification_devices(id) ON DELETE CASCADE,
      tag TEXT NOT NULL,
      url TEXT NOT NULL,
      message TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'delivered', 'cleared')),
      queued_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      PRIMARY KEY (device_id, tag)
    );
    CREATE INDEX idx_notification_outbox_tag ON notification_outbox(tag);
    CREATE TABLE notification_vapid_keys (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      public_key TEXT NOT NULL,
      private_key TEXT NOT NULL
    );`,
  ],
  [
    // A task may name where its sessions work (a worktree, say): its first session starts there, and a later
    // one with no other place inherits it (`inheritedSource`). Null: its project's default source.
    "069_task_sources",
    "ALTER TABLE tasks ADD COLUMN source_id INTEGER REFERENCES sources(id);",
  ],
  [
    // Scripts name a session's place as a node and a path, not a source's ID: the automations extension's
    // stored IDs become the locations they are.
    "070_automation_sources_as_locations",
    automationSourcesAsLocations,
  ],
  [
    // The memory limit of each command and process run on the node, in bytes (node-contract.md *Memory
    // limit*). Null: the node's default, half its machine's memory.
    "071_node_memory_limit",
    "ALTER TABLE nodes ADD COLUMN memory_limit_bytes INTEGER;",
  ],
];

/** Applies those of `migrations` (all of them by default; a test may stop earlier) not applied yet, in order. */
export function runMigrations(db: Database, migrations: readonly Migration[] = MIGRATIONS): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  const applied = new Set(
    db.query<{ name: string }, []>("SELECT name FROM migrations").all()
      .map((row) => row.name),
  );

  for (const [name, migration] of migrations) {
    if (applied.has(name)) continue;
    if (typeof migration === "string") {
      db.exec(migration);
    } else {
      migration(db);
    }
    db.query("INSERT INTO migrations (name) VALUES (?)").run(name);
    logger.info(`  Migration applied: ${name}`);
  }
}
