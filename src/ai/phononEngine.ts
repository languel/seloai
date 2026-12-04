/**
 * The light voice: Phonon 31M by Gradium (Apache-2.0), run on WebGPU by blixt/phonon, or on the
 * CPU in WebAssembly where there is no WebGPU. About 44 MB, downloaded once and kept in the
 * browser's cache. English only, 24 kHz, streamed as it is made.
 *
 * Characters speak in voice recipes (phononVoiceRecipe.ts): a catalog voice, optionally mixed
 * with a second and moved along the weight direction. A recipe's latents are made here from its
 * voices' latents and kept by the runtime under the recipe's key.
 * The library is imported only when the voice is first loaded, so it costs nothing until then.
 */
import type { ModelProgress } from '../engine/types';
import { isPlainRecipe, recipeLatents, recipeVoiceKey, type PhononVoiceRecipe } from './phononVoiceRecipe';

type PhononModule = typeof import('phonon-webgpu');
type Phonon = Awaited<ReturnType<PhononModule['Phonon']['load']>>;

export const PHONON_SAMPLE_RATE = 24000;

class PhononEngine {
  private tts: Phonon | null = null;
  private loading: Promise<void> | null = null;
  private progress: ModelProgress = { status: 'unloaded', fraction: 0, message: 'Light voice not loaded' };
  private listeners = new Set<(p: ModelProgress) => void>();
  /** One line at a time: the runtime speaks one text at once. */
  private queue: Promise<unknown> = Promise.resolve();
  /** Recipe keys whose latents the runtime already holds. */
  private known = new Set<string>();

  subscribe(fn: (p: ModelProgress) => void): () => void {
    this.listeners.add(fn);
    fn(this.progress);
    return () => this.listeners.delete(fn);
  }

  getProgress(): ModelProgress {
    return this.progress;
  }

  isReady(): boolean {
    return this.tts !== null;
  }

  /** Where it runs: "WebGPU", or "CPU (n threads)". */
  backendLabel(): string {
    const b = this.tts?.backend;
    if (!b) return '';
    return b.name === 'webgpu' ? 'WebGPU' : `CPU, ${b.threads} thread${b.threads === 1 ? '' : 's'}`;
  }

  private emit(p: ModelProgress) {
    this.progress = p;
    for (const fn of this.listeners) fn(p);
  }

  load(): Promise<void> {
    if (this.tts) return Promise.resolve();
    if (this.loading) return this.loading;
    this.emit({ status: 'loading', fraction: 0, message: 'Fetching the light voice (Phonon 31M)…' });
    this.loading = (async () => {
      try {
        const { Phonon } = await import('phonon-webgpu');
        const tts = await Phonon.load({
          progress: (percent: number) => {
            const fraction = Math.min(0.99, Math.max(0, percent / 100));
            this.emit({ status: 'loading', fraction, message: `Fetching the light voice… ${Math.round(fraction * 100)}%` });
          },
        });
        this.tts = tts;
        this.known.clear();
        // A lost GPU device (a reset) ends the model: say so, so the next line falls back.
        tts.lost.then(() => {
          if (this.tts !== tts) return;
          this.tts = null;
          this.emit({ status: 'unloaded', fraction: 0, message: 'Light voice stopped (the GPU was reset); load it again' });
        });
        this.emit({ status: 'ready', fraction: 1, message: `Light voice ready (Phonon 31M, ${this.backendLabel()})` });
      } catch (err: any) {
        this.emit({ status: 'error', fraction: 0, message: `Light voice failed: ${err?.message || String(err)}` });
        throw err;
      } finally {
        this.loading = null;
      }
    })();
    return this.loading;
  }

  /**
   * Speaks a line in a recipe's voice. Each chunk of samples goes to `onAudio` as it is made;
   * the whole line is returned at the end.
   */
  speak(
    text: string,
    recipe: PhononVoiceRecipe,
    options: { speed?: number; onAudio?: (pcm: Float32Array) => void; signal?: AbortSignal } = {},
  ): Promise<{ audio: Float32Array; sampleRate: number }> {
    const run = this.queue.then(async () => {
      const tts = this.tts;
      if (!tts) throw new Error('The light voice is not loaded.');
      const speed = Math.max(0.77, Math.min(1.3, options.speed ?? 1));
      const common = { speed, seed: recipe.seed ?? 1, onAudio: options.onAudio, signal: options.signal };
      let out;
      if (isPlainRecipe(recipe)) {
        out = await tts.speak(text, { ...common, voice: recipe.voice });
      } else {
        const key = recipeVoiceKey(recipe);
        let latents: Float32Array | undefined;
        if (!this.known.has(key)) {
          const base = await tts.voiceLatents(recipe.voice);
          const other = recipe.blend && recipe.blend.amount > 0 ? await tts.voiceLatents(recipe.blend.voice) : undefined;
          latents = recipeLatents(recipe, base, other);
        }
        // The runtime keeps a voice's latents by key, so a known key needs none.
        out = await tts.speak(text, { ...common, voice: key, latents: latents ?? new Float32Array(0) });
        this.known.add(key);
      }
      return { audio: out.audio, sampleRate: out.sampleRate };
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
}

export const phononEngine = new PhononEngine();
