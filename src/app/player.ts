/**
 * The app's side of an exported performance (see `export_performance`): in player mode it tells
 * the page around it that it is up, takes the performance (a world and a script) from that page
 * only, and loads the world at once behind a title card that is sewn while the voices load
 * (TitleSequence). Play on the card runs the script; the app reports how it is going, so the
 * page can offer to play it again. Nothing is saved (see playerMode.ts).
 *
 * A page made before the title card sends its performance only when its own Play is pressed
 * (SELOAI_PLAY); that still plays at once, as it did.
 */
import { seloToolHost } from '../api/seloToolRegistry';
import { PLAYER_MODE } from './playerMode';
import { loadGuideVoice } from '../api/uiTools';
import { lightVoice } from '../ai/lightVoice';
import { villageMusic } from '../music/villageMusic';
import { titleCard, type TitleCardText } from './titleCard';

export interface PerformancePayload {
  format: 'seloai-performance';
  version: 1;
  name: string;
  /** A line under the title on the Play screen: what this is. */
  about?: string;
  /** The title card sewn while the performance loads (default: its name). */
  titleCard?: TitleCardText;
  /** A whole project export (seloai-project-v1), without secrets or conversations. */
  project: string;
  steps: unknown[];
  world?: 'paused' | 'running';
}

export function startPlayerBridge(): () => void {
  if (!PLAYER_MODE || typeof window === 'undefined' || window.parent === window) return () => {};
  const parent = window.parent;
  const post = (msg: Record<string, unknown>) => parent.postMessage(msg, '*');
  let polling: ReturnType<typeof setInterval> | null = null;

  const loadWorld = async (payload: PerformancePayload) => {
    await seloToolHost.callTool('import_bundle', { json: payload.project });
    await seloToolHost.callTool('start_story', { paused: true });
  };

  const run = async (payload: PerformancePayload) => {
    // A performance plays with its music, whatever this browser chose for itself (which is
    // left as it was). The click that started it lets the sound begin.
    villageMusic.setEnabled(true, { remember: false });
    await seloToolHost.callTool('perform', { name: payload.name, steps: payload.steps, world: payload.world ?? 'paused' });
    post({ type: 'SELOAI_PLAYER_STATE', state: 'running' });
    if (polling) clearInterval(polling);
    polling = setInterval(async () => {
      const status = (await seloToolHost.callTool('performance_status', {})) as { state: string; step?: number; of?: number };
      post({ type: 'SELOAI_PLAYER_STATE', state: status.state, step: status.step, of: status.of });
      if (status.state !== 'running' && polling) {
        clearInterval(polling);
        polling = null;
        // The world goes on living after the performance.
        await seloToolHost.callTool('ui_action', { action: 'play' }).catch(() => undefined);
      }
    }, 1000);
  };

  const fail = (err: unknown) => {
    titleCard.set({ phase: 'hidden' });
    post({ type: 'SELOAI_PLAYER_STATE', state: 'failed', error: err instanceof Error ? err.message : String(err) });
  };

  /** The title card: the world loads behind it, the voices load while it is sewn, then Play. */
  const present = async (payload: PerformancePayload) => {
    const shownAt = performance.now();
    titleCard.set({
      phase: 'loading',
      text: payload.titleCard ?? { title: payload.name },
      progress: 0,
      status: 'Threading the needle…',
    });
    post({ type: 'SELOAI_PLAYER_STATE', state: 'title' });
    const off = lightVoice.subscribe((p) => {
      if (p.status === 'loading') titleCard.set({ progress: p.fraction ?? 0, status: `Loading the voices · ${Math.round((p.fraction ?? 0) * 100)}%` });
    });
    try {
      await loadWorld(payload);
      await loadGuideVoice();
    } catch (err) {
      off();
      fail(err);
      return;
    } finally {
      off();
    }
    // Play appears once the title has been sewn, however quickly the voices came.
    await new Promise((r) => setTimeout(r, Math.max(1200, 8500 - (performance.now() - shownAt))));
    titleCard.set({
      phase: 'ready',
      progress: 1,
      status: '',
      onPlay: () => {
        titleCard.set({ phase: 'leaving', onPlay: undefined });
        setTimeout(() => titleCard.set({ phase: 'hidden' }), 1300);
        run(payload).catch(fail);
      },
    });
  };

  /** Played again (or by a page made before the title card): the world afresh, then the script. */
  const playNow = async (payload: PerformancePayload) => {
    try {
      await loadWorld(payload);
      await run(payload);
    } catch (err) {
      fail(err);
    }
  };

  const onMessage = (event: MessageEvent) => {
    // Only the page this player is embedded in may hand it a performance.
    if (event.source !== parent) return;
    const data = event.data as { type?: string; payload?: PerformancePayload };
    if (data?.payload?.format !== 'seloai-performance') return;
    if (data.type === 'SELOAI_LOAD') void present(data.payload);
    if (data.type === 'SELOAI_PLAY') void playNow(data.payload);
  };
  window.addEventListener('message', onMessage);
  post({ type: 'SELOAI_PLAYER_READY', titleCard: true });
  return () => {
    window.removeEventListener('message', onMessage);
    if (polling) clearInterval(polling);
    titleCard.set({ phase: 'hidden' });
  };
}
