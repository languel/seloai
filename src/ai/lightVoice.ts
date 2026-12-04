/**
 * The light voice, for when the Omni voice+brain is not loaded: Phonon 31M (about 44 MB, varied
 * voices per character), or Kokoro-82M when Phonon cannot run here (a browser with neither WebGPU
 * nor WebAssembly SIMD). One switch for the welcome card, the guide and the app's start-up.
 */
import type { ModelProgress } from '../engine/types';
import { phononEngine } from './phononEngine';
import { kokoroEngine, KOKORO_CHOSEN_KEY } from './kokoroEngine';

/** Remembers that the light voice was chosen, so it loads again on later visits. */
export const LIGHT_VOICE_CHOSEN_KEY = 'seloai:light-voice-v2';

type Which = 'phonon' | 'kokoro';

let which: Which = 'phonon';
let loading: Promise<void> | null = null;
const listeners = new Set<(p: ModelProgress) => void>();

function current(): ModelProgress {
  return which === 'kokoro' ? kokoroEngine.getProgress() : phononEngine.getProgress();
}

function emit() {
  const p = current();
  for (const fn of listeners) fn(p);
}

phononEngine.subscribe(() => {
  if (which === 'phonon') emit();
});
kokoroEngine.subscribe(() => {
  if (which === 'kokoro') emit();
});

function remember(value: Which) {
  try {
    localStorage.setItem(LIGHT_VOICE_CHOSEN_KEY, value);
  } catch {
    // ignore
  }
}

export const lightVoice = {
  subscribe(fn: (p: ModelProgress) => void): () => void {
    listeners.add(fn);
    fn(current());
    return () => listeners.delete(fn);
  },
  getProgress: current,
  isReady(): boolean {
    return phononEngine.isReady() || kokoroEngine.isReady();
  },
  /** Which model speaks: Phonon, or Kokoro after Phonon failed to load here. */
  engine(): Which {
    return which;
  },
  load(): Promise<void> {
    if (lightVoice.isReady()) return Promise.resolve();
    if (loading) return loading;
    loading = (async () => {
      try {
        which = 'phonon';
        await phononEngine.load();
        remember('phonon');
      } catch {
        // Phonon cannot run here: the older, larger light voice still can.
        which = 'kokoro';
        emit();
        await kokoroEngine.load();
        remember('kokoro');
      } finally {
        loading = null;
      }
    })();
    return loading;
  },
};

/** Whether the light voice was chosen on an earlier visit (so it can load again quietly). */
export function lightVoiceWasChosen(): boolean {
  try {
    return Boolean(localStorage.getItem(LIGHT_VOICE_CHOSEN_KEY)) || localStorage.getItem(KOKORO_CHOSEN_KEY) === '1';
  } catch {
    return false;
  }
}
