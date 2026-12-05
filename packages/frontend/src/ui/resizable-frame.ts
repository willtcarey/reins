/**
 * Resizing a dialog's frame by its edges and corners, as a desktop window's: an edge moves alone, or with Option (Alt)
 * held, the frame grows from its centre (macOS). DOM-free; `app-dialog` wires the pointer to it.
 */

export interface Rect { left: number; top: number; width: number; height: number }
export interface Size { width: number; height: number }
export interface Point { x: number; y: number }
export type FrameEdge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));

/** One axis: `side` is the edge dragged, -1 the start (left, top), 1 the end, 0 neither. */
function resizeAxis(start: number, size: number, delta: number, side: -1 | 0 | 1, fromCenter: boolean, min: number, bound: number): [number, number] {
  if (side === 0) return [start, size];
  if (fromCenter) {
    const center = start + size / 2;
    const half = Math.max(min / 2, Math.min(size / 2 + side * delta, center, bound - center));
    return [center - half, half * 2];
  }
  const end = start + size;
  if (side === 1) return [start, clamp(end + delta, start + min, bound) - start];
  const newStart = clamp(start + delta, 0, end - min);
  return [newStart, end - newStart];
}

/** A drag of one edge or corner, from the frame and pointer it started at. */
export class FrameResize {
  constructor(private edge: FrameEdge, private start: Rect, private pointer: Point, private min: Size) {}

  /** The frame for the pointer at `point`, in a window of `bounds`. Option counts at each move, as on macOS. */
  move(point: Point, fromCenter: boolean, bounds: Size): Rect {
    const horizontal = this.edge.includes("e") ? 1 : this.edge.includes("w") ? -1 : 0;
    const vertical = this.edge.includes("s") ? 1 : this.edge.includes("n") ? -1 : 0;
    const [left, width] = resizeAxis(this.start.left, this.start.width, point.x - this.pointer.x, horizontal, fromCenter, this.min.width, bounds.width);
    const [top, height] = resizeAxis(this.start.top, this.start.height, point.y - this.pointer.y, vertical, fromCenter, this.min.height, bounds.height);
    return { left, top, width, height };
  }
}

/** A remembered frame in a window that may have shrunk since: no larger than it, then moved into it. */
export function fitRect(rect: Rect, bounds: Size): Rect {
  const width = Math.min(rect.width, bounds.width);
  const height = Math.min(rect.height, bounds.height);
  return { left: clamp(rect.left, 0, bounds.width - width), top: clamp(rect.top, 0, bounds.height - height), width, height };
}

type RectStorage = Pick<Storage, "getItem" | "setItem">;

export function loadRect(storage: RectStorage | null, key: string): Rect | null {
  try {
    const value: unknown = JSON.parse(storage?.getItem(key) ?? "null");
    if (typeof value !== "object" || value === null) return null;
    const { left, top, width, height }: Partial<Record<keyof Rect, unknown>> = value;
    if (typeof left !== "number" || typeof top !== "number" || typeof width !== "number" || typeof height !== "number") return null;
    return { left, top, width, height };
  } catch {
    return null;
  }
}

export function saveRect(storage: RectStorage | null, key: string, rect: Rect) {
  storage?.setItem(key, JSON.stringify(rect));
}
