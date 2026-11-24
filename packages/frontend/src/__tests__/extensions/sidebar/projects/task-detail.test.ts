import { describe, expect, test } from "bun:test";
import { TaskDetail } from "../../../../extensions/sidebar/projects/task-detail.js";
import type { SaveTaskDetail } from "../../../../components/events.js";
import { collectTemplateProperties, submitDialog } from "../../../helpers/lit-template.js";
import { makeTaskSummary } from "../../../helpers/fixtures.js";

/** Opens the dialog on `task` and records what it asks to save. */
function open(task = makeTaskSummary({ source: { nodeId: "laptop", path: "/src/reins-worktree" } })) {
  const detail = new TaskDetail();
  const saved: SaveTaskDetail[] = [];
  detail.addEventListener("save-task", (event) => { if (event instanceof CustomEvent) saved.push(event.detail); });
  detail.projects = { list: () => [], locations: async () => [] };
  detail.open(task);
  return { detail, saved };
}

const chooseSource = (detail: TaskDetail, value: { nodeId: string; path: string } | null) => {
  const [choose] = collectTemplateProperties(detail.render(), "choose");
  if (typeof choose !== "function") throw new Error("No source choice");
  choose(value);
};

describe("TaskDetail", () => {
  test("saves a task's source when it is changed or reset, and leaves it out otherwise", () => {
    const moved = open();
    chooseSource(moved.detail, { nodeId: "laptop", path: "/src/other" });
    submitDialog(moved.detail.render());
    expect(moved.saved).toEqual([{ taskId: 1, title: "Task", description: null, source: { nodeId: "laptop", path: "/src/other" } }]);

    const reset = open();
    chooseSource(reset.detail, null);
    submitDialog(reset.detail.render());
    expect(reset.saved).toEqual([{ taskId: 1, title: "Task", description: null, source: null }]);

    const same = open();
    chooseSource(same.detail, { nodeId: "laptop", path: "/src/reins-worktree" });
    submitDialog(same.detail.render());
    expect(same.saved).toEqual([]);
  });
});
