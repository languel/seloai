/**
 * A small mixer for everything the app says aloud, so a person or an agent can turn parts down,
 * mute them or fade them in: the characters' voices, the narrator (the Scribe), the guide
 * (a walkthrough's narration, in the Traveler's voice) and the music (`src/music/`), each with
 * its own level, under a master.
 * Levels are remembered on this device. Every playback connects to its bus instead of the speakers; a level change ramps smoothly on
 * every audio context in use. The browser's built-in voice cannot be routed, so it takes the
 * level when a line starts.
 */

export type Bus = 'voices' | 'narrator' | 'guide' | 'music';
export type MixerChannel = Bus | 'master';

const levels: Record<MixerChannel, number> = { voices: 0.75, narrator: 0.78, guide: 1, music: 0.59, master: 1 };
const STORE = 'seloai.mixer';

// Levels are remembered on this device.
try {
  const saved = JSON.parse(globalThis.localStorage?.getItem(STORE) ?? 'null') as Partial<Record<MixerChannel, number>> | null;
  for (const [k, v] of Object.entries(saved ?? {})) {
    if (k in levels && typeof v === 'number' && Number.isFinite(v)) levels[k as MixerChannel] = Math.max(0, Math.min(1, v));
  }
} catch {
  // nothing saved, or no storage
}

interface ContextNodes {
  master: GainNode;
  buses: Partial<Record<Bus, GainNode>>;
  /** After each bus's level: passing dips (see `setDip`), never remembered. */
  dips: Partial<Record<Bus, GainNode>>;
}

/** Passing dips per bus, by who asked (the guide speaking, a performance's fade), multiplied. */
const dips: Record<Bus, Map<string, number>> = { voices: new Map(), narrator: new Map(), guide: new Map(), music: new Map() };
const dipOf = (bus: Bus) => [...dips[bus].values()].reduce((a, b) => a * b, 1);
const contexts = new Map<AudioContext, ContextNodes>();

const listeners = new Set<() => void>();
let version = 0;
export const subscribeMixer = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
export const mixerVersion = () => version;

/** Which bus a speaker belongs on: the narrator, the Traveler (the guide), or a character. */
export function busFor(speaker: { id: string; role?: string }): Bus {
  if (speaker.id === 'narrator') return 'narrator';
  if (speaker.role === 'Traveler') return 'guide';
  return 'voices';
}

function nodesFor(ctx: AudioContext): ContextNodes {
  for (const [c] of contexts) if (c.state === 'closed') contexts.delete(c);
  let nodes = contexts.get(ctx);
  if (!nodes) {
    const master = ctx.createGain();
    master.gain.value = levels.master;
    master.connect(ctx.destination);
    nodes = { master, buses: {}, dips: {} };
    contexts.set(ctx, nodes);
  }
  return nodes;
}

/** Where a playback on `ctx` should connect for `bus` (in place of the speakers). */
export function busInput(ctx: AudioContext, bus: Bus): AudioNode {
  const nodes = nodesFor(ctx);
  let gain = nodes.buses[bus];
  if (!gain) {
    const dip = ctx.createGain();
    dip.gain.value = dipOf(bus);
    dip.connect(nodes.master);
    nodes.dips[bus] = dip;
    gain = ctx.createGain();
    gain.gain.value = levels[bus];
    gain.connect(dip);
    nodes.buses[bus] = gain;
  }
  return gain;
}

/**
 * A passing dip on a bus, on top of its level: `factor` 1 is as usual, 0 silent. Dips from
 * different sources multiply, so the music lowered under the guide and faded out by a
 * performance do not undo each other. Not remembered, and the levels are left as they are.
 */
export function setDip(bus: Bus, source: string, factor: number, fadeSeconds = 0): void {
  const f = Math.max(0, Math.min(1, factor));
  if (f >= 1) dips[bus].delete(source);
  else dips[bus].set(source, f);
  const value = dipOf(bus);
  for (const [ctx, nodes] of contexts) {
    if (ctx.state === 'closed') continue;
    const node = nodes.dips[bus];
    if (!node) continue;
    const now = ctx.currentTime;
    node.gain.cancelScheduledValues(now);
    node.gain.setValueAtTime(node.gain.value, now);
    if (fadeSeconds > 0) node.gain.linearRampToValueAtTime(value, now + fadeSeconds);
    else node.gain.setValueAtTime(value, now);
  }
}

/** The level a line on `bus` plays at, master included (for the browser's own voice). */
export function effectiveLevel(bus: Bus): number {
  return levels[bus] * dipOf(bus) * levels.master;
}

export function mixerLevels(): Record<MixerChannel, number> {
  return { ...levels };
}

/** Sets a channel's level (0 to 1), ramping over `fadeSeconds` (0: at once). */
export function setLevel(channel: MixerChannel, level: number, fadeSeconds = 0) {
  const value = Math.max(0, Math.min(1, level));
  levels[channel] = value;
  for (const [ctx, nodes] of contexts) {
    if (ctx.state === 'closed') continue;
    const node = channel === 'master' ? nodes.master : nodes.buses[channel];
    if (!node) continue;
    const now = ctx.currentTime;
    node.gain.cancelScheduledValues(now);
    node.gain.setValueAtTime(node.gain.value, now);
    if (fadeSeconds > 0) node.gain.linearRampToValueAtTime(value, now + fadeSeconds);
    else node.gain.setValueAtTime(value, now);
  }
  version++;
  try {
    globalThis.localStorage?.setItem(STORE, JSON.stringify(levels));
  } catch {
    // no storage
  }
  for (const fn of listeners) fn();
}
