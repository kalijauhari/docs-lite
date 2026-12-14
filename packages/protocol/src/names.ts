/**
 * Display-name hygiene. Names are user-controlled strings that every peer renders, so the
 * server sanitizes them (clients render them as plain text only, never as HTML).
 */
import { LIMITS } from './messages.js';

/**
 * Stripped outright:
 *   - \p{Cc}  C0/C1 control characters (incl. NUL, CR, LF, TAB, ESC)
 *   - \p{Cs}  lone surrogates (JSON.parse can produce them; they break encoders)
 *   - U+2028/2029 line and paragraph separators
 *   - bidi embedding/override/isolate controls (U+200E/F, U+202A-E, U+2066-9): they let a
 *     name visually reorder surrounding UI text ("spoofing"). U+200D (ZWJ) is kept so emoji
 *     sequences survive.
 */
const STRIP = /[\p{Cc}\p{Cs}\u2028\u2029\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

const ANIMALS = [
  'Otter', 'Falcon', 'Badger', 'Heron', 'Lynx', 'Marmot', 'Newt', 'Ocelot',
  'Panda', 'Quokka', 'Raven', 'Stoat', 'Tapir', 'Urchin', 'Vole', 'Walrus',
] as const;

/** Stable "Anonymous <animal>" derived from a seed (the site id), so a peer keeps its name. */
export function anonymousName(seed: string): string {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (Math.imul(h, 31) + seed.charCodeAt(i)) >>> 0;
  return `Anonymous ${ANIMALS[h % ANIMALS.length]}`;
}

/**
 * Strip control/bidi/surrogate characters, trim, cap at LIMITS.maxNameLength CODE POINTS,
 * and fall back to a generated name when nothing is left (or the input isn't a string).
 */
export function sanitizeName(raw: unknown, fallbackSeed: string): string {
  if (typeof raw !== 'string') return anonymousName(fallbackSeed);
  const cleaned = raw.replace(STRIP, '').trim();
  const cps = Array.from(cleaned);
  const capped = (cps.length > LIMITS.maxNameLength ? cps.slice(0, LIMITS.maxNameLength).join('') : cleaned).trim();
  return capped === '' ? anonymousName(fallbackSeed) : capped;
}
