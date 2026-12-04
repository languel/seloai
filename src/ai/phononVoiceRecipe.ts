/**
 * Voice recipes for the light voice (Phonon 31M): which of Gradium's English voices a character
 * speaks with, and how it is changed to tell characters apart.
 *
 * A Phonon voice is a block of speaker latents, 125 frames of 512 numbers. A recipe starts from a
 * catalog voice, can mix in a second one, and can move it along the "weight" direction: the main
 * way the catalog's voices differ, from light and young to heavy, old and gruff. Speed, pitch and
 * warmth stay in the voice profile, as for every other engine.
 *
 * Tested by ear-free measurement (a speaker-recognition model and Whisper, 2026-12-04): every mix
 * stays clear, a male-female mix near half and half is a new voice, and a same-gender mix or a
 * weight move differs about as much as two neighbouring catalog voices do. Past the parents
 * (an amount below 0 or above 1) nothing changes, so amounts are kept in 0..1.
 */
import type { VillagerConfig, VillagerVoiceProfile } from '../engine/types';
import data from './phononVoices.json';

export interface PhononVoiceRecipe {
  /** A catalog voice, by name ("Delia"). */
  voice: string;
  /** A second catalog voice mixed in, and how much of it (0..1). */
  blend?: { voice: string; amount: number };
  /** Along the weight direction, in standard deviations of the catalog: below 0 lighter, above 0 heavier (-2..2). */
  weight?: number;
  /** The take: the same seed and text give the same reading. */
  seed?: number;
}

export interface PhononCatalogVoice {
  name: string;
  id: string;
  locale: string;
  gender: string | null;
  age: string | null;
  character: boolean;
  /** Where the voice sits on the weight direction, in standard deviations. */
  weight: number;
  description: string;
}

export const PHONON_VOICES: readonly PhononCatalogVoice[] = data.voices;
export const PHONON_FRAMES = 125;
export const PHONON_CHANNELS = 512;
const WEIGHT_SD: number = data.weightSd;
const WEIGHT_DIRECTION: readonly number[] = data.weightDirection;

export function phononVoice(name: string): PhononCatalogVoice | undefined {
  return PHONON_VOICES.find((v) => v.name === name || v.id === name);
}

/** The everyday voices of a gender, American then British. */
function everyday(gender: VillagerVoiceProfile['gender']): PhononCatalogVoice[] {
  return PHONON_VOICES.filter((v) => !v.character && v.gender === gender);
}

/**
 * Character voices a name, role or voice description asks for, by plain words. A wizard or elder gets
 * an old voice, a child the child's voice, a monster a monster's. Only these words pick one: the
 * character voices are strong, and an ordinary villager keeps an everyday voice.
 */
const CHARACTER_HINTS: { words: RegExp; male?: string[]; female?: string[]; any?: string[] }[] = [
  { words: /\b(dragon|zmey|zmei|serpent|lamia)\b/i, male: ['Vyrmathrax the Ancient'], female: ['Morwenna of the Deep'] },
  { words: /\b(demon|devil|ogre|troll|giant|monster|beast|creature)\b/i, any: ['Grub the Ogre', 'The Thing Under the Stairs', 'Azgorath'] },
  { words: /\b(child|boy|girl|kid|young elf|youngster)\b/i, any: ['Fennick the Young Elf'] },
  { words: /\b(witch|sorceress|siren|rusalka|mermaid|nymph|vila|samodiva)\b/i, female: ['Morwenna of the Deep', 'The Snow Queen'] },
  { words: /\b(queen|empress|tsaritsa|lady of)\b/i, female: ['The Snow Queen'] },
  { words: /\b(grandmother|granny|baba|babka|crone|old woman|godmother|midwife|herbalist|herb|healer|znaharka|baba yaga)\b/i, female: ['Fairy Godmother'] },
  { words: /\b(wizard|sage|elder|priest|monk|hermit|old man|grandfather|dyado|gravedigger|sexton)\b/i, male: ['Master Aldric', 'Old Mortlake'] },
  { words: /\b(knight|captain|voivode|warlord|chieftain|haiduk)\b/i, male: ['Sir Bramwell', 'Captain Silas Blackwater'] },
];

type RosterEntry = Pick<VillagerConfig, 'id' | 'role' | 'voiceStyle' | 'voice'> & { name?: string };

function hintedVoices(v: RosterEntry, gender: VillagerVoiceProfile['gender']): string[] {
  const words = `${v.name ?? ''} ${v.role ?? ''} ${v.voiceStyle ?? ''}`;
  for (const hint of CHARACTER_HINTS) {
    if (!hint.words.test(words)) continue;
    const names = [...(hint.any ?? []), ...((gender === 'male' ? hint.male : hint.female) ?? [])];
    if (names.length) return names;
  }
  return [];
}

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** The Scribe's voice when none is set: Hugh, soft and close, with some of Vyrmathrax's age in it. */
export const NARRATOR_PHONON_VOICE = 'Hugh';
export const NARRATOR_PHONON_RECIPE: PhononVoiceRecipe = {
  voice: NARRATOR_PHONON_VOICE,
  blend: { voice: 'Vyrmathrax the Ancient', amount: 0.4 },
};


/**
 * A recipe for every character without one of their own, so the village sounds varied: each
 * takes a voice nobody else has while there are any left; after that a voice is shared, moved
 * along the weight direction (alternately lighter and heavier, further each time round) and
 * given its own take. Characters keep their recipe as the cast grows, because each picks in
 * the order of their ids from a start fixed by their own id.
 */
export function assignPhononRecipes(roster: readonly RosterEntry[]): Map<string, PhononVoiceRecipe> {
  const out = new Map<string, PhononVoiceRecipe>();
  const uses = new Map<string, number>();
  const takeVoice = (name: string) => uses.set(name, (uses.get(name) ?? 0) + 1);
  for (const v of roster) {
    const own = v.voice?.phonon;
    if (own) {
      out.set(v.id, own);
      takeVoice(own.voice);
    }
  }
  if (!out.has('narrator')) takeVoice(NARRATOR_PHONON_VOICE);
  const rest = roster.filter((v) => !out.has(v.id)).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const v of rest) {
    if (v.id === 'narrator') {
      out.set(v.id, NARRATOR_PHONON_RECIPE);
      continue;
    }
    const gender = v.voice?.gender ?? 'female';
    const h = hash(v.id);
    const hinted = hintedVoices(v, gender);
    const pool = everyday(gender).map((x) => x.name);
    const ordered = [...hinted, ...pool.map((_, i) => pool[(h + i) % pool.length])];
    const free = ordered.find((name) => !uses.has(name));
    if (free) {
      out.set(v.id, { voice: free });
      takeVoice(free);
      continue;
    }
    // Every voice is taken: share the least used, moved off the voice the others have.
    const name = [...ordered].sort((a, b) => (uses.get(a) ?? 0) - (uses.get(b) ?? 0))[0];
    const round = uses.get(name) ?? 1;
    const step = Math.ceil(round / 2) * 0.9;
    const weight = Math.max(-2, Math.min(2, round % 2 === 1 ? -step : step));
    out.set(v.id, { voice: name, weight: Math.round(weight * 10) / 10, seed: 1 + (h % 997) });
    takeVoice(name);
  }
  return out;
}

/** A key that names a recipe's voice: recipes with the same key sound the same (bar the take). */
export function recipeVoiceKey(r: PhononVoiceRecipe): string {
  const blend = r.blend && r.blend.amount > 0 ? `+${r.blend.voice}@${r.blend.amount.toFixed(2)}` : '';
  const weight = r.weight ? `~${r.weight.toFixed(2)}` : '';
  return `${r.voice}${blend}${weight}`;
}

/** Whether a recipe is a catalog voice as it is, with nothing mixed in or moved. */
export function isPlainRecipe(r: PhononVoiceRecipe): boolean {
  return !(r.blend && r.blend.amount > 0) && !r.weight;
}

/**
 * The speaker latents of a recipe, [125 frames][512] frame by frame, from the latents of its
 * voices: the mix is frame by frame, and the weight move is the same for every frame.
 */
export function recipeLatents(
  r: PhononVoiceRecipe,
  base: Float32Array,
  other?: Float32Array,
): Float32Array {
  const n = PHONON_FRAMES * PHONON_CHANNELS;
  if (base.length !== n) throw new Error(`A voice has ${base.length} values, not ${n}`);
  const out = new Float32Array(base);
  const amount = r.blend ? Math.max(0, Math.min(1, r.blend.amount)) : 0;
  if (amount > 0) {
    if (!other || other.length !== n) throw new Error('The voice to mix in is missing');
    for (let i = 0; i < n; i++) out[i] = (1 - amount) * base[i] + amount * other[i];
  }
  const weight = r.weight ? Math.max(-2, Math.min(2, r.weight)) : 0;
  if (weight) {
    for (let c = 0; c < PHONON_CHANNELS; c++) {
      const d = weight * WEIGHT_SD * WEIGHT_DIRECTION[c];
      for (let f = 0; f < PHONON_FRAMES; f++) out[f * PHONON_CHANNELS + c] += d;
    }
  }
  return out;
}

/** The roster the default recipes are worked out from: the cast in play, set by the app. */
let roster: RosterEntry[] = [];
let assigned = new Map<string, PhononVoiceRecipe>();

export function setPhononRoster(cast: readonly RosterEntry[]): void {
  roster = [...cast];
  assigned = assignPhononRecipes(roster);
}

/** The recipe a character speaks with: their own, or the one the roster gave them. */
export function phononRecipeFor(v: RosterEntry): PhononVoiceRecipe {
  if (v.voice?.phonon) return v.voice.phonon;
  const fromRoster = assigned.get(v.id);
  if (fromRoster) return fromRoster;
  if (v.id === 'narrator') return NARRATOR_PHONON_RECIPE;
  // Not in the cast (a preview of a new character): worked out with the cast around it.
  return assignPhononRecipes([...roster.filter((x) => x.id !== v.id), v]).get(v.id) ?? { voice: everyday(v.voice?.gender ?? 'female')[0].name };
}

/** A recipe as story text: "Delia + 50% Trevor, weight +0.8, take 12". */
export function formatPhononRecipe(r: PhononVoiceRecipe): string {
  const parts = [r.blend && r.blend.amount > 0 ? `${r.voice} + ${Math.round(r.blend.amount * 100)}% ${r.blend.voice}` : r.voice];
  if (r.weight) parts.push(`weight ${r.weight > 0 ? '+' : ''}${r.weight.toFixed(1)}`);
  if (r.seed && r.seed !== 1) parts.push(`take ${r.seed}`);
  return parts.join(', ');
}

/** Reads `formatPhononRecipe`'s text back; voices not in the catalog are left out. */
export function parsePhononRecipe(raw: string | undefined): PhononVoiceRecipe | undefined {
  if (!raw?.trim()) return undefined;
  const [head, ...rest] = raw.split(',').map((p) => p.trim());
  const mix = /^(.+?)\s*\+\s*(\d+(?:\.\d+)?)\s*%\s*(.+)$/.exec(head);
  const base = phononVoice((mix ? mix[1] : head).trim());
  if (!base) return undefined;
  const recipe: PhononVoiceRecipe = { voice: base.name };
  if (mix) {
    const other = phononVoice(mix[3].trim());
    const amount = Math.max(0, Math.min(1, Number(mix[2]) / 100));
    if (other && amount > 0) recipe.blend = { voice: other.name, amount };
  }
  for (const part of rest) {
    const weight = /^weight\s+([-+]?\d+(?:\.\d+)?)$/i.exec(part);
    const take = /^take\s+(\d+)$/i.exec(part);
    if (weight) recipe.weight = Math.max(-2, Math.min(2, Number(weight[1]))) || undefined;
    else if (take) recipe.seed = Math.max(1, Number(take[1]));
  }
  return recipe;
}
