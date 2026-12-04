import { describe, expect, it } from 'vitest';
import {
  assignPhononRecipes,
  formatPhononRecipe,
  NARRATOR_PHONON_VOICE,
  parsePhononRecipe,
  PHONON_CHANNELS,
  PHONON_FRAMES,
  PHONON_VOICES,
  phononVoice,
  recipeLatents,
  recipeVoiceKey,
} from '../phononVoiceRecipe';
import type { VillagerVoiceProfile } from '../../engine/types';

const voice = (gender: 'female' | 'male', extra: Partial<VillagerVoiceProfile> = {}): VillagerVoiceProfile => ({
  gender,
  language: 'American English',
  pitchSemitones: 0,
  speakingRate: 1,
  warmthDb: 0,
  ...extra,
});
const person = (id: string, gender: 'female' | 'male', role = 'Villager', voiceStyle = 'Natural.') => ({
  id,
  role,
  voiceStyle,
  voice: voice(gender),
});

describe('the voice catalog', () => {
  it('has the 37 English voices, with the everyday ones gendered', () => {
    expect(PHONON_VOICES).toHaveLength(37);
    expect(PHONON_VOICES.filter((v) => v.character)).toHaveLength(12);
    expect(PHONON_VOICES.filter((v) => !v.character).every((v) => v.gender === 'female' || v.gender === 'male')).toBe(true);
    expect(phononVoice(NARRATOR_PHONON_VOICE)).toBeTruthy();
  });
});

describe('assignPhononRecipes', () => {
  it('gives every character a different voice while there are voices left, matching their gender', () => {
    const cast = Array.from({ length: 10 }, (_, i) => person(`c${i}`, i % 2 ? 'male' : 'female'));
    const out = assignPhononRecipes(cast);
    const names = cast.map((c) => out.get(c.id)!.voice);
    expect(new Set(names).size).toBe(10);
    for (const c of cast) expect(phononVoice(out.get(c.id)!.voice)!.gender).toBe(c.voice.gender);
  });

  it('keeps a voice a character chose, and gives it to nobody else first', () => {
    const chosen = { ...person('a', 'female'), voice: voice('female', { phonon: { voice: 'Delia' } }) };
    const cast = [chosen, ...Array.from({ length: 12 }, (_, i) => person(`f${i}`, 'female'))];
    const out = assignPhononRecipes(cast);
    expect(out.get('a')).toEqual({ voice: 'Delia' });
    // The everyday women's voices less Delia (the narrator's is a character voice) go to the
    // others first; once they run out, voices are shared.
    const women = PHONON_VOICES.filter((v) => !v.character && v.gender === 'female').length;
    const others = cast.slice(1).map((c) => out.get(c.id)!);
    const fresh = others.filter((r) => !r.weight);
    expect(fresh).toHaveLength(Math.min(12, women - 1));
    expect(new Set(fresh.map((r) => r.voice)).size).toBe(fresh.length);
    expect(fresh.every((r) => r.voice !== 'Delia' && r.voice !== NARRATOR_PHONON_VOICE)).toBe(true);
  });

  it('shares voices once they run out, moved apart by weight and take', () => {
    const cast = Array.from({ length: 30 }, (_, i) => person(`m${i}`, 'male'));
    const out = assignPhononRecipes(cast);
    const keys = cast.map((c) => `${recipeVoiceKey(out.get(c.id)!)}#${out.get(c.id)!.seed ?? 1}`);
    expect(new Set(keys).size).toBe(30);
    expect([...out.values()].every((r) => Math.abs(r.weight ?? 0) <= 2)).toBe(true);
  });

  it('is stable: adding a character does not change the others', () => {
    const cast = Array.from({ length: 6 }, (_, i) => person(`p${i}`, i % 2 ? 'male' : 'female'));
    const before = assignPhononRecipes(cast);
    const after = assignPhononRecipes([...cast, person('zz-new', 'female')]);
    for (const c of cast) expect(after.get(c.id)).toEqual(before.get(c.id));
  });

  it('gives roles that ask for one a character voice', () => {
    const out = assignPhononRecipes([person('w', 'male', 'Village elder and priest'), person('z', 'male', 'Zmey, the dragon of the hill')]);
    expect(['Master Aldric', 'Old Mortlake']).toContain(out.get('w')!.voice);
    expect(out.get('z')!.voice).toBe('Vyrmathrax the Ancient');
  });
});

describe('recipeLatents', () => {
  const n = PHONON_FRAMES * PHONON_CHANNELS;
  const a = new Float32Array(n).fill(1);
  const b = new Float32Array(n).fill(3);

  it('returns the voice unchanged when nothing is mixed in or moved', () => {
    expect(recipeLatents({ voice: 'Delia' }, a)).toEqual(a);
  });
  it('mixes frame by frame, with the amount kept in 0..1', () => {
    expect(recipeLatents({ voice: 'Delia', blend: { voice: 'Trevor', amount: 0.25 } }, a, b)[7]).toBeCloseTo(1.5);
    expect(recipeLatents({ voice: 'Delia', blend: { voice: 'Trevor', amount: 3 } }, a, b)[7]).toBeCloseTo(3);
  });
  it('moves every frame by the same amount along the weight direction', () => {
    const out = recipeLatents({ voice: 'Delia', weight: 1 }, a);
    const frame0 = Array.from(out.slice(0, PHONON_CHANNELS));
    const frame9 = Array.from(out.slice(9 * PHONON_CHANNELS, 10 * PHONON_CHANNELS));
    expect(frame9).toEqual(frame0);
    expect(frame0.some((x) => Math.abs(x - 1) > 1e-3)).toBe(true);
  });
  it('refuses latents of the wrong size', () => {
    expect(() => recipeLatents({ voice: 'Delia' }, new Float32Array(10))).toThrow();
  });
});

describe('recipes as story text', () => {
  it('round-trips a full recipe', () => {
    const r = { voice: 'Delia', blend: { voice: 'Trevor', amount: 0.5 }, weight: 0.8, seed: 12 };
    expect(formatPhononRecipe(r)).toBe('Delia + 50% Trevor, weight +0.8, take 12');
    expect(parsePhononRecipe(formatPhononRecipe(r))).toEqual(r);
  });
  it('reads a plain voice, by name or id, and ignores unknown voices', () => {
    expect(parsePhononRecipe('Old Mortlake')).toEqual({ voice: 'Old Mortlake' });
    expect(parsePhononRecipe(phononVoice('Hugh')!.id)).toEqual({ voice: 'Hugh' });
    expect(parsePhononRecipe('Nobody')).toBeUndefined();
    expect(parsePhononRecipe('Delia + 40% Nobody')).toEqual({ voice: 'Delia' });
  });
});
