/**
 * How long the village may stay quiet between scenes: no one speaking, no conversation under
 * way. Short for a demo, where the story should keep moving; long for an installation, where the
 * band may play a whole song while people go about their day. Past it, two people are brought
 * together to talk, and the band's songs are never longer than it.
 */
export const INTERLUDE_MIN_S = 10;
export const INTERLUDE_MAX_S = 300;
export const INTERLUDE_DEFAULT_S = 40;

/** The quiet allowed between scenes, seconds, from the settings (the default when unset). */
export function interludeSeconds(settings: { interludeSeconds?: number }): number {
  const v = settings.interludeSeconds;
  if (typeof v !== 'number' || !Number.isFinite(v)) return INTERLUDE_DEFAULT_S;
  return Math.max(INTERLUDE_MIN_S, Math.min(INTERLUDE_MAX_S, v));
}

/** A slider position, 0 to 1, for a length (even steps for short and long lengths alike). */
export function interludeToSlider(seconds: number): number {
  return Math.log(seconds / INTERLUDE_MIN_S) / Math.log(INTERLUDE_MAX_S / INTERLUDE_MIN_S);
}

/** The length, seconds, at a slider position: 10 s to 5 min, rounded to a readable step. */
export function sliderToInterlude(v: number): number {
  const s = INTERLUDE_MIN_S * (INTERLUDE_MAX_S / INTERLUDE_MIN_S) ** Math.max(0, Math.min(1, v));
  return s < 60 ? Math.round(s / 5) * 5 : Math.round(s / 15) * 15;
}

/** "40 s", "1 min 30 s", "5 min". */
export function formatInterlude(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds - m * 60);
  return s ? `${m} min ${s} s` : `${m} min`;
}
