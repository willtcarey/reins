import { describe, expect, test } from "bun:test";
import { cancelInto, syncTopLayer } from "../../ui/top-layer.js";

/** A `<dialog>` as the browser shows it: `showModal` puts it on top of the top layer, which `layer` records. */
function testDialog(layer: string[], name: string) {
  return {
    open: false,
    showModal() {
      this.open = true;
      layer.push(name);
    },
    close() {
      this.open = false;
      layer.splice(layer.indexOf(name), 1);
    },
  };
}

function host(dialog: ReturnType<typeof testDialog> | null): ParentNode {
  // @ts-expect-error: only what syncTopLayer reads
  return { querySelector: () => dialog };
}

describe("an overlay in the top layer", () => {
  test("is shown above a modal shown before it, such as the modal container, and leaves it when closed", () => {
    const layer = ["workspace-modal"];
    const launcher = testDialog(layer, "launcher");

    syncTopLayer(host(launcher), true);
    syncTopLayer(host(launcher), true);
    expect(layer).toEqual(["workspace-modal", "launcher"]);

    syncTopLayer(host(launcher), false);
    expect(layer).toEqual(["workspace-modal"]);
  });

  test("does nothing before its dialog is drawn", () => {
    expect(() => syncTopLayer(host(null), true)).not.toThrow();
  });

  test("closes as the overlay would on Escape, not as the browser would", () => {
    let closed = 0;
    const escape = new Event("cancel", { cancelable: true });

    cancelInto(() => { closed += 1; })(escape);

    expect(escape.defaultPrevented).toBe(true);
    expect(closed).toBe(1);
  });
});
