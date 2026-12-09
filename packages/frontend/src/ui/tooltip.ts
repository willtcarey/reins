/**
 * The app's tooltip: a small label beside a control, fixed-positioned (`position.ts`) so an ancestor's
 * overflow does not clip it. A host owns one `TooltipController`, marks each control with
 * `tooltip(controller, text)`, and renders `controller.render()` once.
 *
 * It shows while the mouse is on the control or the control has the focus (not on a touch, which has no
 * hover), and goes when the control is clicked. With `pinOnClick` a click keeps it open instead, until the
 * next click, a press elsewhere or a scroll: for a label the user may need to read on a phone.
 */

import { html, nothing, type ReactiveController, type ReactiveControllerHost, type TemplateResult } from "lit";
import { Directive, directive, PartType, type ElementPart, type PartInfo } from "lit/directive.js";
import { createRef, ref } from "lit/directives/ref.js";
import { computePosition, type Placement } from "./position.js";

export interface TooltipOptions {
  /** Where it goes, read each time it shows (default `bottom`). */
  placement?: Placement | (() => Placement);
  /** A click keeps the tooltip open instead of closing it. */
  pinOnClick?: boolean;
  /** Classes added to the label, such as how it wraps. */
  class?: string;
  /** Minimum distance from the viewport's edge. */
  viewportPad?: number;
}

export class TooltipController implements ReactiveController {
  /** The label shown, or null while none is. */
  text: string | null = null;
  private anchor: HTMLElement | null = null;
  private pinned = false;
  private readonly tip = createRef<HTMLElement>();

  constructor(private readonly host: ReactiveControllerHost, private readonly options: TooltipOptions = {}) {
    host.addController(this);
  }

  show(anchor: HTMLElement, text: string): void {
    if (!this.text) {
      document.addEventListener("pointerdown", this.onDocumentPointerDown, true);
      document.addEventListener("scroll", this.close, true);
    }
    this.anchor = anchor;
    this.text = text;
    this.host.requestUpdate();
  }

  /** Hides it unless it is pinned. */
  hide(anchor: HTMLElement): void {
    if (this.pinned || anchor !== this.anchor) return;
    this.close();
  }

  click(anchor: HTMLElement, text: string): void {
    if (!this.options.pinOnClick) {
      this.pinned = false;
      this.hide(anchor);
      return;
    }
    if (this.pinned && anchor === this.anchor) {
      this.close();
      return;
    }
    this.pinned = true;
    this.show(anchor, text);
  }

  readonly close = (): void => {
    if (!this.text) return;
    document.removeEventListener("pointerdown", this.onDocumentPointerDown, true);
    document.removeEventListener("scroll", this.close, true);
    this.pinned = false;
    this.text = null;
    this.host.requestUpdate();
  };

  hostUpdated(): void {
    const tip = this.tip.value;
    if (!tip || !this.anchor || !this.text) return;
    const position = computePosition({
      anchor: this.anchor.getBoundingClientRect(),
      width: tip.offsetWidth,
      height: tip.offsetHeight,
      placement: typeof this.options.placement === "function" ? this.options.placement() : this.options.placement ?? "bottom",
      gap: 6,
      ...(this.options.viewportPad === undefined ? {} : { viewportPad: this.options.viewportPad }),
    });
    tip.style.top = `${position.top}px`;
    tip.style.left = `${position.left}px`;
  }

  hostDisconnected(): void {
    this.close();
  }

  render(): TemplateResult {
    const shown = this.text !== null;
    return html`<div
      ${ref(this.tip)}
      role="tooltip"
      data-visible=${shown ? "true" : "false"}
      aria-hidden=${shown ? nothing : "true"}
      class="fixed z-[var(--layer-overlay)] rounded bg-zinc-700 px-2 py-1 text-xs font-medium text-zinc-200 shadow-lg pointer-events-none transition-[opacity,transform] duration-150 ${this.options.class ?? "whitespace-nowrap"} ${shown ? "opacity-100 scale-100" : "opacity-0 scale-95"}"
    >${this.text ?? ""}</div>`;
  }

  private readonly onDocumentPointerDown = (event: PointerEvent): void => {
    if (event.target instanceof Node && this.anchor?.contains(event.target)) return;
    this.close();
  };
}

class TooltipDirective extends Directive {
  private element: HTMLElement | null = null;
  private controller: TooltipController | null = null;
  private text = "";

  constructor(part: PartInfo) {
    super(part);
    if (part.type !== PartType.ELEMENT) throw new Error("tooltip() marks an element");
  }

  render(_controller: TooltipController, _text: string) {
    return nothing;
  }

  override update(part: ElementPart, [controller, text]: [TooltipController, string]) {
    this.controller = controller;
    this.text = text;
    if (this.element !== part.element && part.element instanceof HTMLElement) {
      this.element = part.element;
      const element = part.element;
      element.addEventListener("pointerenter", (event) => {
        if (event.pointerType === "mouse") this.controller?.show(element, this.text);
      });
      element.addEventListener("pointerleave", () => this.controller?.hide(element));
      element.addEventListener("focus", () => this.controller?.show(element, this.text));
      element.addEventListener("blur", () => this.controller?.hide(element));
      element.addEventListener("click", () => this.controller?.click(element, this.text));
    }
    return nothing;
  }
}

/** Shows `controller`'s tooltip with `text` for the element it marks. */
export const tooltip = directive(TooltipDirective);
