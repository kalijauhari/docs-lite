/**
 * Presence colors are chosen by the SERVER from this fixed palette; a color is never
 * user-controlled, so there is no CSS-injection surface. Each is `#rrggbb`, readable as a
 * caret/label background with white text.
 */
export const PALETTE = [
  '#d6336c', '#1c7ed6', '#2f9e44', '#e8590c', '#7048e8',
  '#0c8599', '#c2255c', '#5c940d', '#f08c00', '#364fc7',
] as const;

/** Least-used palette color among `inUse`; ties go to the earliest palette entry. */
export function pickColor(inUse: Iterable<string>): string {
  const counts = new Map<string, number>(PALETTE.map((c) => [c, 0]));
  for (const c of inUse) if (counts.has(c)) counts.set(c, (counts.get(c) ?? 0) + 1);
  let best: string = PALETTE[0];
  let bestCount = Infinity;
  for (const c of PALETTE) {
    const n = counts.get(c) ?? 0;
    if (n < bestCount) {
      best = c;
      bestCount = n;
    }
  }
  return best;
}
