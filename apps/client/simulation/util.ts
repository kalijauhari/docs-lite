import type { CursorState } from '@docs-lite/protocol';

/** Structural equality of two wire cursors (null = no cursor). */
export function sameCursorState(a: CursorState | null | undefined, b: CursorState | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  const eq = (x: { site: string; counter: number }, y: { site: string; counter: number }): boolean => x.site === y.site && x.counter === y.counter;
  return eq(a.head, b.head) && eq(a.anchor, b.anchor);
}
