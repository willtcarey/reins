import { describe, expect, test } from "bun:test";
import type { LocationDialogOptions } from "../../../../components/location-dialog.js";
import { TaskSourceChoice, type TaskSourceValue } from "../../../../extensions/sidebar/projects/task-source-choice.js";
import { clickButton, templateToString } from "../../../helpers/lit-template.js";

describe("TaskSourceChoice", () => {
  test("offers the project's paths on each node, gives the directory chosen, and resets to the project's checkout", async () => {
    const choice = new TaskSourceChoice();
    const chosen: TaskSourceValue[] = [];
    const offered: unknown[] = [];
    choice.projectId = 7;
    choice.projects = { list: () => [], locations: async () => [{ nodeId: "laptop", name: "Laptop", connected: true, paths: ["/src/reins", "/src/reins-worktree"] }] };
    choice.choose = (value) => { chosen.push(value); };
    Object.defineProperty(choice, "locationDialog", {
      value: {
        async open(options: LocationDialogOptions) {
          offered.push(await options.loadTargets());
          await options.choose("laptop", "/src/reins-worktree");
        },
      },
    });
    expect(templateToString(choice.render())).toContain("the project's checkout");

    clickButton(choice.render(), "Another directory…");
    await Bun.sleep(1);
    choice.value = chosen[0]!;

    expect(offered).toEqual([[{ nodeId: "laptop", name: "Laptop", connected: true, paths: ["/src/reins", "/src/reins-worktree"] }]]);
    expect(chosen).toEqual([{ nodeId: "laptop", path: "/src/reins-worktree" }]);
    expect(templateToString(choice.render())).toContain("/src/reins-worktree · Laptop");
    clickButton(choice.render(), "Reset");
    expect(chosen).toEqual([{ nodeId: "laptop", path: "/src/reins-worktree" }, null]);
  });
});
