import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { logger } from "../logger.js";

/**
 * Migration 070: the automations extension keeps where its sessions work as a location (`{ nodeId, path }`), as
 * scripts now name one, not a source's ID. Its database (`<data dir>/extensions/automations/db.sqlite`, ADR-032)
 * cannot read the main one's sources, so this turns the IDs it kept into their locations here, the one other
 * time core code reaches an extension's database (after 060). An automation whose source is gone is cancelled.
 * Best effort: a failure is logged, and those automations then fail at their next delivery.
 */
export function automationSourcesAsLocations(db: Database): void {
  if (!db.filename || db.filename === ":memory:") return;
  const path = join(dirname(db.filename), "extensions", "automations", "db.sqlite");
  if (!existsSync(path)) return;
  try {
    db.query("ATTACH DATABASE ? AS automations_extension").run(path);
  } catch (error) {
    logger.warn("Opening the automations extension's database failed; its source IDs are left as they are:", error);
    return;
  }
  try {
    const hasTable = db.query("SELECT 1 FROM automations_extension.sqlite_master WHERE type = 'table' AND name = 'automations'").get() !== null;
    if (!hasTable) return;
    db.transaction(() => {
      const located = db.query(`UPDATE automations_extension.automations
        SET source_json = (SELECT json_object('nodeId', node_id, 'path', path) FROM main.sources WHERE id = CAST(source_json AS INTEGER))
        WHERE json_type(source_json) = 'integer' AND CAST(source_json AS INTEGER) IN (SELECT id FROM main.sources)`).run().changes;
      const cancelled = db.query(`UPDATE automations_extension.automations
        SET cancelled_at = COALESCE(cancelled_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
            cancel_reason = COALESCE(cancel_reason, 'Its source, ' || source_json || ', is no longer known')
        WHERE json_type(source_json) = 'integer'`).run().changes;
      if (located + cancelled > 0) logger.info(`  Automations: ${located} source ID(s) made locations, ${cancelled} automation(s) with a source that is gone cancelled`);
    })();
  } catch (error) {
    logger.warn("Turning the automations' source IDs into locations failed:", error);
  } finally {
    db.exec("DETACH DATABASE automations_extension");
  }
}
