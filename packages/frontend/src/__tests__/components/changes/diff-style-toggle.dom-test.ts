import { afterEach, describe, expect, test } from "bun:test";
import { DiffStyleToggle } from "../../../components/changes/diff-style-toggle.js";
import type { ServerSetting } from "../../../models/server-setting.js";
import { diffStyleSetting } from "../../helpers/server-settings.js";

async function mount(setting: ServerSetting<"diff_style">): Promise<DiffStyleToggle> {
  const toggle = new DiffStyleToggle();
  toggle.setting = setting;
  document.body.append(toggle);
  await toggle.updateComplete;
  return toggle;
}

function buttons(toggle: DiffStyleToggle): HTMLButtonElement[] {
  return [...toggle.querySelectorAll("button")];
}

function state(toggle: DiffStyleToggle) {
  return buttons(toggle).map((button) => [button.getAttribute("aria-label"), button.getAttribute("aria-pressed")]);
}

afterEach(() => document.body.replaceChildren());

describe("diff-style-toggle", () => {
  test("is a labelled group of two icon buttons, named in the app's tooltip, the chosen one pressed", async () => {
    const toggle = await mount(diffStyleSetting());

    expect(toggle.querySelector("[role=group]")?.getAttribute("aria-label")).toBe("Diff layout");
    expect(buttons(toggle).map((button) => [button.textContent?.trim(), Boolean(button.querySelector("svg"))])).toEqual([["", true], ["", true]]);
    expect(state(toggle)).toEqual([["Unified", "true"], ["Split", "false"]]);

    buttons(toggle)[1]!.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    await toggle.updateComplete;
    expect(toggle.querySelector("[role=tooltip]")?.textContent?.trim()).toBe("Split");
  });

  test("chooses the style that is clicked", async () => {
    const setting = diffStyleSetting();
    const toggle = await mount(setting);

    buttons(toggle)[1]!.click();
    await toggle.updateComplete;

    expect(setting.value).toBe("split");
    expect(state(toggle)).toEqual([["Unified", "false"], ["Split", "true"]]);
  });
});
