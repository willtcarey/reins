import { describe, expect, test } from "bun:test";
import type { ReactiveController } from "lit";
import { cancelInto, TopLayerController } from "../../ui/top-layer.js";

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

/** An overlay element as the controller sees it: its dialog, whether it is open, and its update cycle. */
function overlay(dialog: ReturnType<typeof testDialog> | null) {
  let controller: ReactiveController | null = null;
  const host = {
    open: false,
    querySelector: () => dialog,
    addController: (added: ReactiveController) => { controller = added; },
    /** Lit's order: `hostUpdate` before the render (which removes a closed dialog), `hostUpdated` after it. */
    update(render = () => {}) {
      controller?.hostUpdate?.();
      render();
      controller?.hostUpdated?.();
    },
  };
  // @ts-expect-error: only what the controller uses of its host
  new TopLayerController(host, () => host.open);
  return host;
}

describe("an overlay in the top layer", () => {
  test("is shown above a modal shown before it, such as the modal container, and leaves it when closed", () => {
    const layer = ["workspace-modal"];
    const launcher = overlay(testDialog(layer, "launcher"));

    launcher.open = true;
    launcher.update();
    launcher.update();
    expect(layer).toEqual(["workspace-modal", "launcher"]);

    launcher.open = false;
    launcher.update();
    expect(layer).toEqual(["workspace-modal"]);
  });

  test("closes its dialog before the render that removes it, so focus goes back", () => {
    const dialog = testDialog([], "lightbox");
    const lightbox = overlay(dialog);
    lightbox.open = true;
    lightbox.update();

    let openAtRender = true;
    lightbox.open = false;
    lightbox.update(() => { openAtRender = dialog.open; });

    expect(openAtRender).toBe(false);
  });

  test("does nothing before its dialog is drawn", () => {
    const empty = overlay(null);
    empty.open = true;
    expect(() => empty.update()).not.toThrow();
  });

  test("closes as the overlay would on Escape, not as the browser would", () => {
    let closed = 0;
    const escape = new Event("cancel", { cancelable: true });

    cancelInto(() => { closed += 1; })(escape);

    expect(escape.defaultPrevented).toBe(true);
    expect(closed).toBe(1);
  });
});
