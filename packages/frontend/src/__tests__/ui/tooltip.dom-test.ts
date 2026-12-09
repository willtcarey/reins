import { afterEach, describe, expect, test } from "bun:test";
import { LitElement, html } from "lit";
import { TooltipController, tooltip, type TooltipOptions } from "../../ui/tooltip.js";

class TooltipHost extends LitElement {
  override createRenderRoot() {
    return this;
  }

  options: TooltipOptions = {};
  controller: TooltipController | null = null;

  override connectedCallback() {
    this.controller ??= new TooltipController(this, this.options);
    super.connectedCallback();
  }

  override render() {
    const controller = this.controller!;
    return html`
      <button data-name="a" ${tooltip(controller, "First")}>a</button>
      <button data-name="b" ${tooltip(controller, "Second")}>b</button>
      ${controller.render()}
    `;
  }
}
customElements.define("tooltip-test-host", TooltipHost);

async function mount(options: TooltipOptions = {}) {
  const host = new TooltipHost();
  host.options = options;
  document.body.append(host);
  await host.updateComplete;
  const button = (name: string) => host.querySelector<HTMLButtonElement>(`[data-name=${name}]`)!;
  const label = () => {
    const tip = host.querySelector<HTMLElement>("[role=tooltip]")!;
    return tip.dataset.visible === "true" ? tip.textContent?.trim() : null;
  };
  const settle = () => host.updateComplete;
  return { host, button, label, settle };
}

const pointer = (type: string, pointerType: string) => new PointerEvent(type, { pointerType });

afterEach(() => document.body.replaceChildren());

describe("tooltip", () => {
  test("names the control the mouse is on, and goes when the mouse leaves", async () => {
    const { button, label, settle } = await mount();
    expect(label()).toBeNull();

    button("b").dispatchEvent(pointer("pointerenter", "mouse"));
    await settle();
    expect(label()).toBe("Second");

    button("b").dispatchEvent(pointer("pointerleave", "mouse"));
    await settle();
    expect(label()).toBeNull();
  });

  test("shows for the focused control, not for a touch, and goes on a click", async () => {
    const { button, label, settle } = await mount();

    button("a").dispatchEvent(pointer("pointerenter", "touch"));
    await settle();
    expect(label()).toBeNull();

    button("a").focus();
    await settle();
    expect(label()).toBe("First");

    button("a").click();
    await settle();
    expect(label()).toBeNull();
  });

  test("with pinOnClick, a click keeps it open until the next click, a press elsewhere or a scroll", async () => {
    const { button, label, settle } = await mount({ pinOnClick: true });

    button("a").click();
    button("a").dispatchEvent(pointer("pointerleave", "mouse"));
    await settle();
    expect(label()).toBe("First");

    button("a").click();
    await settle();
    expect(label()).toBeNull();

    button("a").click();
    document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    await settle();
    expect(label()).toBeNull();

    button("a").click();
    document.dispatchEvent(new Event("scroll"));
    await settle();
    expect(label()).toBeNull();
  });
});
