import { describe, expect, mock, test } from "bun:test";
import { html } from "lit";
import { InfoCard } from "../../ui/info-card.js";
import { LongPressDirective } from "../../directives/long-press.js";
import { collectTemplateEventListeners, collectTemplateValues, isTemplateResult, templateToString } from "../helpers/lit-template.js";

describe("InfoCard", () => {
  test("keeps nested popover hover from highlighting its containing card", () => {
    const card = new InfoCard();
    card.title = "Parent session";
    card.trailing = html`<div popover="manual"><button>Child session</button></div>`;

    const output = templateToString(card.render());

    expect(output).toContain('data-role="info-card-row"');
    expect(output).toContain('data-role="info-card-primary"');
    expect(output).not.toContain("group-hover/info-card");
    expect(output).not.toContain("hover:bg-zinc-800/70");
  });

  test("renders linked information with template-valued leading and trailing content", () => {
    const card = new InfoCard();
    card.title = "Investigate a very long-running child session";
    card.subtitle = "Running";
    card.href = "#/session/child";
    card.primaryLabel = "Open child session";
    card.leading = html`<span data-leading>●</span>`;
    card.trailing = html`<button data-action>Delegate actions</button>`;

    const output = templateToString(card.render());

    expect(output).toContain('href=#/session/child');
    expect(output).toContain('aria-label=Open child session');
    expect(output).toContain("truncate");
    expect(output).toContain("Investigate a very long-running child session");
    expect(output).toContain("Running");
    expect(output).toContain("data-leading");
    expect(output).toContain("</a>");
    expect(output.indexOf("</a>")).toBeLessThan(output.indexOf("data-action"));
  });

  test("renders a title prefix immediately before the title and above the subtitle", () => {
    const card = new InfoCard();
    card.title = "Session";
    card.subtitle = "2 messages";
    card.titlePrefix = html`<span aria-label="Pinned">◆</span>`;

    const output = templateToString(card.render());

    expect(output).toContain('aria-label="Pinned"');
    expect(output.indexOf('aria-label="Pinned"')).toBeLessThan(output.indexOf("Session"));
    expect(output.indexOf("Session")).toBeLessThan(output.indexOf("2 messages"));
  });

  test("omits empty leading and trailing layout when Lit assigns undefined", () => {
    const card = new InfoCard();
    card.title = "Session";
    Reflect.set(card, "leading", undefined);
    Reflect.set(card, "trailing", undefined);

    const output = templateToString(card.render());

    expect(output).not.toContain('<span class="flex shrink-0 items-center">');
    expect(output).not.toContain('<span class="flex shrink-0 items-center pr-2.5">');
  });

  test("opens the touch menu from the long-pressed card", () => {
    const card = new InfoCard();
    card.title = "Session";
    card.actions = [{ label: "Archive", run: () => undefined }];
    const openTouch = mock(async () => {});
    Object.defineProperty(card, "actionMenuPresenter", {
      configurable: true,
      value: { openTouch, close() {} },
    });

    const directives = collectTemplateValues(card.render()).filter((value) => (
      typeof value === "object"
      && value !== null
      && Reflect.get(value, "_$litDirective$") === LongPressDirective
    ));
    expect(directives).toHaveLength(1);

    const [directive] = directives;
    const options: unknown = typeof directive === "object" && directive !== null
      ? Reflect.get(directive, "values")?.[0]
      : undefined;
    const onComplete: unknown = typeof options === "object" && options !== null
      ? Reflect.get(options, "onComplete")
      : undefined;
    if (typeof onComplete !== "function") throw new Error("Expected long-press completion handler");
    const press = { rect: { left: 0, top: 10, width: 200, height: 40, right: 200, bottom: 50 }, x: 20, y: 30 };
    onComplete(press);

    expect(openTouch).toHaveBeenCalledWith(press);
  });

  test("renders touch-sized actions in the touch menu", () => {
    const card = new InfoCard();
    card.title = "Session";
    card.actions = [{ label: "Mark as unread", run: () => undefined }];
    const presenter = collectTemplateValues(card.render()).find((value) => (
      isTemplateResult(value)
      && value.strings.some((part) => part.includes("<action-menu-presenter"))
    ));
    if (!isTemplateResult(presenter)) throw new Error("Expected action menu presenter template");
    const contentIndex = presenter.strings.findIndex((part) => part.includes(".content="));
    const content = presenter.values[contentIndex];
    if (typeof content !== "function") throw new Error("Expected action menu content renderer");

    const touch = Reflect.apply(content, card, ["touch"]);

    expect(templateToString(touch)).toContain("min-h-12");
    expect(templateToString(touch)).toContain("text-sm");
    expect(templateToString(touch)).toContain("Mark as unread");
  });

  test("renders an action's detail line and does not run a disabled action", () => {
    const card = new InfoCard();
    card.title = "Session";
    const run = mock(() => undefined);
    card.actions = [{ label: "Move to node…", detail: "Session is running", disabled: true, run }];
    const presenter = collectTemplateValues(card.render()).find((value) => (
      isTemplateResult(value)
      && value.strings.some((part) => part.includes("<action-menu-presenter"))
    ));
    if (!isTemplateResult(presenter)) throw new Error("Expected action menu presenter template");
    const content = presenter.values[presenter.strings.findIndex((part) => part.includes(".content="))];
    if (typeof content !== "function") throw new Error("Expected action menu content renderer");

    const menu = Reflect.apply(content, card, ["context"]);
    const output = templateToString(menu);
    expect(output).toContain("Move to node…");
    expect(output).toContain("Session is running");
    expect(output).toContain("?disabled=true");
    collectTemplateEventListeners(menu, "click")[0]?.(new Event("click"));
    expect(run).not.toHaveBeenCalled();
  });

  test("provides generic actions through the shared context-menu presenter", () => {
    const card = new InfoCard();
    card.title = "Session";
    card.actions = [{ label: "Archive", run: () => undefined }];
    const openContext = mock((_x: number, _y: number) => {});
    Object.defineProperty(card, "actionMenuPresenter", {
      configurable: true,
      value: { openContext, close() {} },
    });
    const preventDefault = mock(() => {});
    const contextMenuEvent = new Event("contextmenu");
    Object.defineProperties(contextMenuEvent, {
      clientX: { value: 40 },
      clientY: { value: 50 },
      preventDefault: { value: preventDefault },
    });

    const template = card.render();
    const [openContextMenu] = collectTemplateEventListeners(template, "contextmenu");
    openContextMenu?.call(card, contextMenuEvent);

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(openContext).toHaveBeenCalledWith(40, 50);
    expect(templateToString(template)).toContain(".ariaLabel=Card actions");
    expect(templateToString(template)).toContain("<action-menu-presenter");
  });

  test("renders a button and emits a primary activation event", () => {
    const card = new InfoCard();
    card.title = "Session";
    const activations: unknown[] = [];
    card.addEventListener("info-card-activate", (event) => { activations.push(event.detail); });

    const template = card.render();
    const [click] = collectTemplateEventListeners(template, "click");
    click?.call(card, Object.assign(new Event("click"), { altKey: false }));
    // Option (Alt) held: the owner may open it elsewhere (a session in the modal).
    click?.call(card, Object.assign(new Event("click"), { altKey: true }));

    expect(templateToString(template)).toContain("<button");
    expect(activations).toEqual([{ altKey: false }, { altKey: true }]);
  });
});
