import { getAudioContext } from '../ai/audioPipeline';
import { busInput } from '../ai/mixer';
import { clamp01, type MusicCue } from './cue';
import { MusicListener, type SceneReading } from './listener';
import type { PhrasePlan } from './composer';
import { describeRule, makeRule, type BandRule, type RuleDraft } from './bandRules';
import { DEFAULT_AMOUNTS, MusicPlayer, answerSeconds, lineAnswerSeconds, type MusicAmounts } from './player';
import { ScribeEar, type ScribeScore } from './scribeScore';
import { normalizeTone, type BandTone } from './tone';

/**
 * The village's musicians: the third storyteller beside the characters and the Scribe. While
 * the music is on they listen to the story (the village view reads them the scene about once
 * a second) and play to it. The Scribe's own model is their ear when one is loaded: now and
 * then it reads the latest moment and names its mood (`scribeScore.ts`); between its readings,
 * and when no model answers, word lists hear the lines. Anyone can give them a direction, a
 * person or an agent such as
 * Spinner: a mood, an intensity, a dance or a lead, held for a while or until released. What
 * a direction leaves out still follows the story, so "play it darker" keeps the story's pace.
 * They play through the mixer's music bus and step back while someone speaks.
 */

const PREF = 'seloai.music.on';
const TONE_PREF = 'seloai.music.tone';
const AMOUNTS_PREF = 'seloai.music.amounts';
const RULES_PREF = 'seloai.music.rules';
/** The music keeps its level under speech: the players thin out instead (see the player). */
const DUCK = 1;

export interface MusicDirection extends Partial<MusicCue> {
  /** Seconds the direction holds; left out, until it is released or replaced. */
  holdSeconds?: number;
}

export interface MusicStatus {
  on: boolean;
  /** The cue being played (the story's, with any direction over it). */
  cue: MusicCue;
  /** What the story alone asks for. */
  heard: MusicCue;
  /** Where the intensity actually is (it eases towards the cue). */
  intensity: number;
  /** What is being played right now. */
  playing: string | null;
  direction: (Partial<MusicCue> & { until: number | null }) | null;
  /** Who reads the story for them: the Scribe's model, or the word lists alone. */
  listening: 'scribe' | 'words';
  /** The Scribe's latest reading, while it is fresh. */
  scribe: ScribeScore | null;
  /** Whether a line is being said, so the band is holding back. */
  speaking: boolean;
  /** The part of the music being played: ambience, in-between or song. */
  part: 'ambience' | 'between' | 'song' | null;
}

/**
 * One phrase the band played, on the story's clock (ms), with every note it wrote: the score
 * the Loom draws as a piano roll. `cutAt` is when a line began and the players gave way.
 */
export interface MusicPhrase {
  /** For pointing at it (from the Loom, or Spinner): `phrase-<t0>`. */
  id: string;
  t0: number;
  t1: number;
  part: 'ambience' | 'between' | 'song';
  plan: PhrasePlan;
  /** What the band was asked to play then: the story's cue, with any direction over it. */
  cue: MusicCue;
  cutAt?: number;
}

/** An instruction the band was given, or a reading of the story it took up. */
export interface MusicEvent {
  t: number;
  kind: 'direction' | 'release' | 'reading' | 'amounts' | 'tone' | 'on' | 'off' | 'rule';
  text: string;
}

/** Asks a model what the latest lines feel like (the app wires in the Scribe's). */
/** One stretch of what the band played, on the story's clock (ms), for the Loom. */
export interface MusicSpan {
  t0: number;
  t1: number;
  part: 'ambience' | 'between' | 'song';
  label: string;
}

const TIMELINE_MAX = 3000;

export type MusicScorer = (lines: SceneReading['lines']) => Promise<ScribeScore | null>;

class VillageMusic {
  private player: MusicPlayer | null = null;
  private listener = new MusicListener();
  private heard: MusicCue = { mood: 'pastoral', intensity: 0.2, reason: 'nothing heard yet' };
  private dir: (Partial<MusicCue> & { until: number | null }) | null = null;
  private on = readPref();
  private listeners = new Set<() => void>();
  private version = 0;
  private ear = new ScribeEar();
  private scorer: MusicScorer | null = null;
  private useScribe = true;
  private lastReading: SceneReading | null = null;
  private toneNow: BandTone = normalizeTone(readJson(TONE_PREF));
  private amountsNow: MusicAmounts = readAmounts();

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  getVersion = () => this.version;
  private changed() {
    this.version++;
    for (const fn of this.listeners) fn();
  }

  get enabled() {
    return this.on;
  }

  /**
   * Turns the music on or off (remembered on this device, unless remember is false: a played
   * performance turns it on without changing the viewer's own choice). Call from a click, so
   * audio may start.
   */
  setEnabled(on: boolean, { remember = true }: { remember?: boolean } = {}) {
    if (on !== this.on) this.log(on ? 'on' : 'off', on ? 'the music is on' : 'the music is off');
    this.on = on;
    try {
      if (remember) localStorage.setItem(PREF, on ? '1' : '0');
    } catch {
      // private mode
    }
    if (on) this.ensurePlayer().start();
    else this.player?.stop();
    if (!on) this.player = null;
    this.changed();
  }

  /** Starts the music if it was left on, e.g. on the first click after the page loads. */
  resume() {
    if (this.on && !this.player?.playing) this.ensurePlayer().start();
  }

  private ensurePlayer() {
    if (!this.player) {
      const ctx = getAudioContext();
      this.player = new MusicPlayer({
        ctx,
        output: busInput(ctx, 'music'),
        seed: Math.floor(Math.random() * 1e6),
        tone: this.toneNow,
        amounts: this.amountsNow,
      });
      this.player.setCue(this.cue());
      this.player.setRules(this.rulesNow);
      this.player.setSpeaking(this.speakingNow);
      this.player.setMaxSong(this.maxSongS);
      const player = this.player;
      player.onPhrase((plan, at) => {
        // On the story's clock, so the Loom can lay it beside what was said.
        const t0 = Date.now() + (at - player.ctx.currentTime) * 1000;
        this.record({ t0, t1: t0 + plan.length * 1000, part: player.part, label: plan.label });
        this.phrases.push({ id: `phrase-${Math.round(t0)}`, t0, t1: t0 + plan.length * 1000, part: player.part, plan, cue: this.cue() });
        if (this.phrases.length > TIMELINE_MAX) this.phrases.splice(0, this.phrases.length - TIMELINE_MAX);
        this.changed();
      });
    }
    return this.player;
  }

  /** The cue being played: the story's, overridden by a direction while it holds. */
  cue(): MusicCue {
    if (this.dir && this.dir.until !== null && Date.now() > this.dir.until) this.dir = null;
    if (!this.dir) return this.heard;
    const { until: _until, ...over } = this.dir;
    void _until;
    return { ...this.heard, ...over, reason: over.reason ?? `directed${this.heard.reason ? `; the story: ${this.heard.reason}` : ''}` };
  }

  /** Gives the musicians a direction (see `MusicDirection`). */
  direct(d: MusicDirection) {
    const { holdSeconds, ...cue } = d;
    if (cue.intensity !== undefined) cue.intensity = clamp01(cue.intensity);
    this.dir = { ...cue, until: holdSeconds ? Date.now() + holdSeconds * 1000 : null };
    this.log('direction', describeCue(cue) + (holdSeconds ? `, for ${holdSeconds}s` : ', until released'));
    this.player?.setCue(this.cue());
    this.changed();
  }

  /** Lets the story lead again. */
  release() {
    if (this.dir) this.log('release', 'the story leads again');
    this.dir = null;
    this.player?.setCue(this.cue());
    this.changed();
  }

  /** The band's sound (see `tone.ts`). */
  get tone(): BandTone {
    return this.toneNow;
  }

  /** Changes the band's sound; parts left out stay as they are. Remembered on this device. */
  setTone(patch: Partial<{ [K in keyof BandTone]: Partial<BandTone[K]> }>) {
    const t = this.toneNow;
    this.toneNow = normalizeTone({
      gaida: { ...t.gaida, ...patch.gaida },
      drone: { ...t.drone, ...patch.drone },
      kaval: { ...t.kaval, ...patch.kaval },
      tapan: { ...t.tapan, ...patch.tapan },
      ambience: { ...t.ambience, ...patch.ambience },
    });
    this.player?.setTone(this.toneNow);
    save(TONE_PREF, JSON.stringify(this.toneNow));
    this.log('tone', `the band's sound: ${Object.keys(patch).join(', ')}`);
    this.changed();
  }

  /**
   * How much of each part of the music there is, 0 to 1: the ambience always underneath, the
   * in-between motifs around the lines, the songs while no one speaks. 0 turns a part off.
   */
  get amounts(): MusicAmounts {
    return this.amountsNow;
  }

  private maxSongS = Infinity;
  /** The longest a song (the overture too) may run, seconds: the quiet the story allows between scenes. */
  setMaxSong(seconds: number) {
    if (seconds === this.maxSongS) return;
    this.maxSongS = seconds;
    this.player?.setMaxSong(seconds);
  }

  setAmounts(patch: Partial<MusicAmounts>) {
    const next = { ...this.amountsNow };
    for (const k of ['ambience', 'between', 'song'] as const) if (typeof patch[k] === 'number' && Number.isFinite(patch[k])) next[k] = clamp01(patch[k]!);
    this.amountsNow = next;
    this.log('amounts', `ambience ${pct(next.ambience)}, in-between ${pct(next.between)}, song ${pct(next.song)}`);
    this.player?.setAmounts(next);
    save(AMOUNTS_PREF, JSON.stringify(next));
    this.changed();
  }

  /** Gives the musicians an ear that reads meaning (the Scribe's model); null for words alone. */
  setScorer(scorer: MusicScorer | null) {
    this.scorer = scorer;
  }

  /** Whether the Scribe's model reads the story for them (when one is loaded), or words alone. */
  listenWith(who: 'scribe' | 'words') {
    this.useScribe = who === 'scribe';
    if (!this.useScribe) this.ear.reset();
    this.changed();
  }

  /** The scene as it is now; the village view calls this about once a second. */
  hear(reading: SceneReading) {
    this.lastReading = reading;
    this.update(reading);
    const scorer = this.scorer;
    if (this.on && this.useScribe && scorer && this.ear.shouldAsk(reading.lines, reading.now)) {
      const lines = reading.lines;
      void this.ear.ask(reading.now, () => scorer(lines)).then((score) => {
        if (!score) return;
        this.listener.adopt(score.mood, this.lastReading?.now ?? reading.now);
        this.log('reading', `the Scribe hears ${score.mood}, intensity ${score.intensity.toFixed(2)}${score.reason ? `: ${score.reason}` : ''}`);
        if (this.lastReading) this.update(this.lastReading, true);
        this.changed();
      });
    }
    if (!this.player) return;
    this.player.duck((reading.speaking ?? 0) > 0 ? DUCK : 1, 0.8);
  }

  private update(reading: SceneReading, again = false) {
    // Read once a second; a fresh answer from the Scribe re-blends without reading twice.
    const words = again ? this.words : this.listener.read(reading);
    this.words = words;
    this.heard = this.useScribe ? this.ear.blend(words, reading.now) : words;
    this.player?.setCue(this.cue());
  }
  private words: MusicCue = this.heard;

  /**
   * Someone has begun or stopped saying a line: the band holds back under it and fills the
   * gap after it (see `MusicPlayer.setSpeaking`). The village view calls this as it happens.
   */
  setSpeaking(speaking: boolean, opts: { answer?: boolean } = {}) {
    if (speaking !== this.speakingNow) {
      const now = Date.now();
      if (speaking) {
        this.speech.push({ t0: now, t1: now });
        // Whatever the band was playing gives way here.
        const last = this.spans[this.spans.length - 1];
        if (last && last.part !== 'ambience' && last.t1 > now) last.t1 = now;
        for (let i = this.phrases.length - 1; i >= 0 && this.phrases[i].t1 > now; i--) {
          const p = this.phrases[i];
          if (p.part !== 'ambience' && p.t0 < now) p.cutAt = now;
        }
      } else {
        const open = this.speech[this.speech.length - 1];
        if (open) open.t1 = now;
      }
      if (this.speech.length > TIMELINE_MAX) this.speech.splice(0, this.speech.length - TIMELINE_MAX);
    }
    this.speakingNow = speaking;
    this.player?.setSpeaking(speaking, opts);
  }

  private spans: MusicSpan[] = [];
  private speech: Array<{ t0: number; t1: number }> = [];
  private phrases: MusicPhrase[] = [];
  private events: MusicEvent[] = [];

  private log(kind: MusicEvent['kind'], text: string) {
    this.events.push({ t: Date.now(), kind, text });
    if (this.events.length > TIMELINE_MAX) this.events.splice(0, this.events.length - TIMELINE_MAX);
  }

  private rulesNow: BandRule[] = readRules();

  /** The band's standing rules: what to keep doing and what to leave out (see `bandRules.ts`). */
  get rules(): readonly BandRule[] {
    return this.rulesNow;
  }

  /** Adds a rule (or replaces one with the same id). Remembered on this device. */
  addRule(draft: RuleDraft): BandRule {
    const rule = makeRule(draft);
    this.rulesNow = [...this.rulesNow.filter((r) => r.id !== rule.id), rule];
    this.log('rule', `new rule: ${describeRule(rule)}${rule.reason ? ` (${rule.reason})` : ''}`);
    this.rulesChanged();
    return rule;
  }

  removeRule(id: string): boolean {
    const rule = this.rulesNow.find((r) => r.id === id);
    if (!rule) return false;
    this.rulesNow = this.rulesNow.filter((r) => r.id !== id);
    this.log('rule', `rule dropped: ${describeRule(rule)}`);
    this.rulesChanged();
    return true;
  }

  clearRules() {
    if (!this.rulesNow.length) return;
    this.rulesNow = [];
    this.log('rule', 'all rules dropped');
    this.rulesChanged();
  }

  private rulesChanged() {
    this.player?.setRules(this.rulesNow);
    save(RULES_PREF, JSON.stringify(this.rulesNow));
    this.changed();
  }

  findPhrase(id: string): MusicPhrase | undefined {
    return this.phrases.find((p) => p.id === id);
  }

  /**
   * A rule to keep the figure of a phrase heard on the Loom: the notes it played (up to where a
   * line cut it), on its melodic instrument, in moments like it (its mood and part, unless told).
   */
  keepFigure(phraseId: string, opts: { instrument?: 'kaval' | 'gaida'; name?: string; mood?: MusicPhrase['plan']['mood'] | 'any'; part?: MusicPhrase['part'] | 'any'; weight?: number; reason?: string } = {}): BandRule {
    const p = this.findPhrase(phraseId);
    if (!p) throw new Error(`No phrase "${phraseId}" in the record: take its id from the Loom (or the probe).`);
    const end = ((p.cutAt ?? p.t1) - p.t0) / 1000;
    const pickFrom = opts.instrument ?? (p.plan.kaval.length || !p.plan.gaida.length ? 'kaval' : 'gaida');
    const notes = p.plan[pickFrom].filter((n) => n.t < end).map((n) => ({ ...n }));
    if (!notes.length) throw new Error(`That phrase has no ${pickFrom} notes to keep.`);
    const t0 = notes[0].t;
    for (const n of notes) n.t -= t0;
    return this.addRule({
      kind: 'keep-figure',
      name: opts.name?.trim() || `${pickFrom} figure, ${p.plan.mood} ${p.plan.mode}`,
      instrument: pickFrom,
      notes,
      mode: p.plan.mode,
      unit: p.plan.unit,
      weight: opts.weight ?? 0.5,
      when: {
        mood: opts.mood === 'any' ? undefined : opts.mood ?? p.plan.mood,
        part: opts.part === 'any' ? undefined : opts.part ?? (p.part === 'ambience' ? undefined : p.part),
      },
      reason: opts.reason,
    });
  }

  /** Every phrase played and every instruction given, for the Loom's music lane and the probe. */
  score(): { phrases: readonly MusicPhrase[]; events: readonly MusicEvent[] } {
    return { phrases: this.phrases, events: this.events };
  }

  private record(span: MusicSpan) {
    const last = this.spans[this.spans.length - 1];
    // Bars of the same part run together into one stretch.
    if (last && last.part === span.part && span.t0 <= last.t1 + 400) last.t1 = Math.max(last.t1, span.t1);
    else this.spans.push(span);
    if (this.spans.length > TIMELINE_MAX) this.spans.splice(0, this.spans.length - TIMELINE_MAX);
  }

  /** What the band played and when lines were being said, on the story's clock, for the Loom. */
  timeline(): { spans: readonly MusicSpan[]; speech: ReadonlyArray<{ t0: number; t1: number }>; now: number } {
    const now = Date.now();
    const speech = this.speech.map((s, i) => (i === this.speech.length - 1 && this.speakingNow ? { t0: s.t0, t1: now } : s));
    return { spans: this.spans, speech, now };
  }

  /**
   * How long, in milliseconds, the story should pause after a passage of the teller (the
   * Scribe) or an ordinary line so the band can answer it: the pause of a sung story before
   * the instruments' turn. Nothing when the music is off or there is no in-between.
   */
  answerPauseMs(after: 'line' | 'passage' | 'overture' = 'passage'): number {
    if (!this.on || !this.player?.playing) return 0;
    if (after === 'overture') {
      // The opening: a song while everyone finds their purpose (none if there are no songs).
      const song = this.amountsNow.song;
      if (song <= 0) return 0;
      const seconds = Math.min(12 + 10 * song, this.maxSongS);
      this.player.playOverture(seconds);
      return Math.round(seconds * 1000);
    }
    const between = this.amountsNow.between;
    return Math.round((after === 'passage' ? answerSeconds(between) * 0.85 : lineAnswerSeconds(between)) * 1000);
  }
  private speakingNow = false;

  /** Forget the story so far (a new story). */
  resetStory() {
    this.listener.reset();
    this.ear.reset();
    this.heard = { mood: 'pastoral', intensity: 0.2, reason: 'a new story' };
    this.player?.setCue(this.cue());
  }

  status(): MusicStatus {
    const cue = this.cue();
    return {
      on: this.on,
      cue,
      heard: this.heard,
      intensity: this.player?.intensity ?? cue.intensity,
      playing: this.player?.playing ? this.player.activity || 'starting' : null,
      direction: this.dir,
      listening: this.useScribe && this.scorer ? 'scribe' : 'words',
      scribe: this.useScribe ? this.ear.current(Date.now() / 1000) : null,
      speaking: this.speakingNow,
      part: this.player?.playing ? this.player.part : null,
    };
  }
}

function pct(n: number) {
  return `${Math.round(n * 100)}%`;
}

/** A direction in words: "mood dread, intensity 0.80, dance free, urgent (why)". */
export function describeCue(cue: Partial<MusicCue>): string {
  const parts: string[] = [];
  if (cue.mood) parts.push(`mood ${cue.mood}`);
  if (cue.intensity !== undefined) parts.push(`intensity ${cue.intensity.toFixed(2)}`);
  if (cue.dance) parts.push(`dance ${cue.dance}`);
  if (cue.lead) parts.push(`lead ${cue.lead}`);
  if (cue.urgent) parts.push('urgent');
  const what = parts.join(', ') || 'as the story goes';
  return cue.reason ? `${what} (${cue.reason})` : what;
}

function readJson(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function readRules(): BandRule[] {
  const raw = readJson(RULES_PREF);
  if (!Array.isArray(raw)) return [];
  const out: BandRule[] = [];
  for (const r of raw) {
    try {
      out.push(makeRule(r as RuleDraft, (r as BandRule).at));
    } catch {
      // a rule from an older version: left out
    }
  }
  return out;
}

function readAmounts(): MusicAmounts {
  const raw = readJson(AMOUNTS_PREF) as Partial<MusicAmounts> | null;
  const out = { ...DEFAULT_AMOUNTS };
  for (const k of ['ambience', 'between', 'song'] as const) if (typeof raw?.[k] === 'number' && Number.isFinite(raw[k])) out[k] = clamp01(raw[k]!);
  return out;
}

function save(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // private mode
  }
}

function readPref(): boolean {
  try {
    // On unless turned off; it starts on the first click, as browsers ask.
    return localStorage.getItem(PREF) !== '0';
  } catch {
    return false;
  }
}

export const villageMusic = new VillageMusic();
