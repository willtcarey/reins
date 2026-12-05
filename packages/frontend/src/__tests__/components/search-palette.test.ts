import { describe, expect, test } from "bun:test";
import { html } from "lit";
import { SearchPalette } from "../../components/search-palette.js";
import { collectTemplateEventListeners } from "../helpers/lit-template.js";

function enter(modifiers: { metaKey?: boolean; ctrlKey?: boolean } = {}): KeyboardEvent {
  const event = new Event("keydown", { cancelable: true });
  Object.defineProperties(event, {
    key: { value: "Enter" },
    metaKey: { value: modifiers.metaKey ?? false },
    ctrlKey: { value: modifiers.ctrlKey ?? false },
  });
  // @ts-expect-error The palette reads only the key and modifier fields defined above.
  return event;
}

function click(modifiers: { metaKey?: boolean; ctrlKey?: boolean }): Event {
  return Object.assign(new Event("click"), { metaKey: false, ctrlKey: false, ...modifiers });
}

describe("SearchPalette", () => {
  test("Enter confirms the selected item and ⌘/Ctrl+Enter asks for its other action", () => {
    const palette = new SearchPalette();
    palette.itemCount = 3;
    const confirmed: number[] = [];
    const alternate: number[] = [];
    palette.addEventListener("confirm", (event) => { if (event instanceof CustomEvent) confirmed.push(event.detail); });
    palette.addEventListener("palette-alternate-confirm", (event) => alternate.push(event.detail));
    const keydown = Reflect.get(palette, "handleKeydown");

    keydown.call(palette, enter());
    keydown.call(palette, enter({ metaKey: true }));
    keydown.call(palette, enter({ ctrlKey: true }));

    expect(confirmed).toEqual([0]);
    expect(alternate).toEqual([0, 0]);
  });

  test("a click confirms its item and a ⌘/Ctrl+click asks for its other action", () => {
    const palette = new SearchPalette();
    palette.itemCount = 2;
    palette.renderItem = (index) => html`Item ${index}`;
    const confirmed: number[] = [];
    const alternate: number[] = [];
    palette.addEventListener("confirm", (event) => { if (event instanceof CustomEvent) confirmed.push(event.detail); });
    palette.addEventListener("palette-alternate-confirm", (event) => alternate.push(event.detail));
    const [first, second] = collectTemplateEventListeners(Reflect.get(palette, "renderItems").call(palette), "click");

    first?.(click({}));
    second?.(click({ metaKey: true }));
    second?.(click({ ctrlKey: true }));

    expect(confirmed).toEqual([0]);
    expect(alternate).toEqual([1, 1]);
  });
});
