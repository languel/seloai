import { describe, expect, it } from 'vitest';
import { DEFAULT_MODEL_SETTINGS } from '../../data/defaultData';
import { exportProjectJson, parseImportedVillageJson } from '../villageStore';
import { DEFAULT_WORLD_PACK_ID, findWorldPack } from '../../world/packs';
import { phononRecipeFor } from '../../ai/phononVoiceRecipe';
import type { ModelSettings } from '../../engine/types';

describe('a performance made with the default settings', () => {
  it('puts back the default voices over whatever this browser had', () => {
    const pack = findWorldPack(DEFAULT_WORLD_PACK_ID)!.build();
    const project = exportProjectJson({ map: pack.map, villagers: pack.cast ?? [], modelSettings: DEFAULT_MODEL_SETTINGS, conversations: [], world: pack.context, savedAt: 0 });
    // Someone had been trying voices: the storyteller as Freya in Greek, the light voice only.
    const tried: ModelSettings = {
      ...DEFAULT_MODEL_SETTINGS,
      voiceEngine: 'light',
      narratorVoice: { ...DEFAULT_MODEL_SETTINGS.narratorVoice, language: 'Greek', phonon: { voice: 'Freya' } },
    };
    const parsed = parseImportedVillageJson(project);
    // What the player does on Play: the bundle's settings over the ones in the browser.
    const after = { ...tried, ...parsed.modelSettings };
    expect(after.narratorVoice).toEqual(DEFAULT_MODEL_SETTINGS.narratorVoice);
    expect(after.voiceEngine).toBe(DEFAULT_MODEL_SETTINGS.voiceEngine);
    expect(phononRecipeFor({ id: 'narrator', voice: after.narratorVoice } as never)).toEqual({
      voice: 'Hugh',
      blend: { voice: 'Vyrmathrax the Ancient', amount: 0.4 },
    });
    const stoyan = parsed.villagers?.find((v) => v.id === 'stoyan');
    expect(stoyan?.voice?.phonon).toEqual({ voice: 'Toby' });
  });
});
