import { describe, expect, test } from "bun:test";
import { FrameResize, fitRect, loadRect, saveRect, type Rect } from "../../ui/resizable-frame.js";

const BOUNDS = { width: 1000, height: 800 };
const MIN = { width: 200, height: 100 };
const START: Rect = { left: 100, top: 100, width: 600, height: 400 };

function drag(edge: ConstructorParameters<typeof FrameResize>[0], dx: number, dy: number, fromCenter = false): Rect {
  const resize = new FrameResize(edge, START, { x: 0, y: 0 }, MIN);
  return resize.move({ x: dx, y: dy }, fromCenter, BOUNDS);
}

describe("FrameResize", () => {
  test("an edge moves alone, as a window's does; a corner moves its two edges", () => {
    expect(drag("e", 50, 30)).toEqual({ left: 100, top: 100, width: 650, height: 400 });
    expect(drag("w", 50, 30)).toEqual({ left: 150, top: 100, width: 550, height: 400 });
    expect(drag("n", 50, -30)).toEqual({ left: 100, top: 70, width: 600, height: 430 });
    expect(drag("s", 50, 30)).toEqual({ left: 100, top: 100, width: 600, height: 430 });
    expect(drag("nw", -20, -30)).toEqual({ left: 80, top: 70, width: 620, height: 430 });
  });

  test("with Option (Alt) held it grows or shrinks from its centre, as on macOS", () => {
    expect(drag("e", 50, 0, true)).toEqual({ left: 50, top: 100, width: 700, height: 400 });
    expect(drag("w", 50, 0, true)).toEqual({ left: 150, top: 100, width: 500, height: 400 });
    expect(drag("se", 20, 30, true)).toEqual({ left: 80, top: 70, width: 640, height: 460 });
  });

  test("Option counts at each move: pressing it mid-drag switches to the centre from the start of the drag", () => {
    const resize = new FrameResize("e", START, { x: 0, y: 0 }, MIN);
    resize.move({ x: 50, y: 0 }, false, BOUNDS);
    expect(resize.move({ x: 50, y: 0 }, true, BOUNDS)).toEqual({ left: 50, top: 100, width: 700, height: 400 });
  });

  test("stays in the window and no smaller than its minimum", () => {
    expect(drag("e", 1000, 0)).toEqual({ left: 100, top: 100, width: 900, height: 400 });
    expect(drag("w", -500, 0)).toEqual({ left: 0, top: 100, width: 700, height: 400 });
    expect(drag("e", -1000, 0)).toEqual({ left: 100, top: 100, width: 200, height: 400 });
    expect(drag("n", 0, 1000)).toEqual({ left: 100, top: 400, width: 600, height: 100 });
    // From the centre, as far as its nearer side lets it.
    expect(drag("e", 1000, 0, true)).toEqual({ left: 0, top: 100, width: 800, height: 400 });
    expect(drag("e", -1000, 0, true)).toEqual({ left: 300, top: 100, width: 200, height: 400 });
  });
});

describe("fitRect", () => {
  test("fits a remembered frame into a smaller window: smaller first, then moved in", () => {
    expect(fitRect({ left: 500, top: 600, width: 600, height: 400 }, BOUNDS)).toEqual({ left: 400, top: 400, width: 600, height: 400 });
    expect(fitRect({ left: 0, top: 0, width: 1200, height: 900 }, BOUNDS)).toEqual({ left: 0, top: 0, width: 1000, height: 800 });
    expect(fitRect(START, BOUNDS)).toEqual(START);
  });
});

describe("the remembered frame", () => {
  test("is kept in storage under its key, and anything else there is no frame", () => {
    const values = new Map<string, string>();
    const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };

    expect(loadRect(storage, "frame")).toBeNull();
    saveRect(storage, "frame", START);
    expect(loadRect(storage, "frame")).toEqual(START);
    values.set("frame", "{\"left\":1}");
    expect(loadRect(storage, "frame")).toBeNull();
    values.set("frame", "not json");
    expect(loadRect(storage, "frame")).toBeNull();
    expect(loadRect(null, "frame")).toBeNull();
  });
});
