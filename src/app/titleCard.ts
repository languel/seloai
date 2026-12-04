/**
 * The title card an exported performance opens with: shown while its world and the voices
 * load, then a Play button. The player (player.ts) drives it; TitleSequence draws it.
 */
export interface TitleCardText {
  /** The big word, sewn first (e.g. "seloai"). */
  title: string;
  /** Sewn in gold under it (e.g. the world's name). */
  subtitle?: string;
  /** A short line under that. */
  tagline?: string;
}

export interface TitleCardState {
  phase: 'hidden' | 'loading' | 'ready' | 'leaving';
  text: TitleCardText;
  /** How much of the voice has loaded, 0 to 1 (unknown: null). */
  progress: number | null;
  /** What is loading, in a few words. */
  status: string;
  onPlay?: () => void;
}

let state: TitleCardState = { phase: 'hidden', text: { title: '' }, progress: null, status: '' };
const listeners = new Set<() => void>();

export const titleCard = {
  get: () => state,
  subscribe(fn: () => void): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  set(patch: Partial<TitleCardState>): void {
    state = { ...state, ...patch };
    for (const fn of listeners) fn();
  },
};
