/**
 * The light voice's recipe for one character, in the character editor: which of Gradium's
 * English voices, a second voice mixed in, the weight (lighter to heavier), and the take.
 * Unset, the character has a voice worked out across the cast, so the village sounds varied.
 */
import { useEffect, useState } from 'react';
import { Dices, RotateCcw, Volume2 } from 'lucide-react';
import { brainRouter } from '../ai/brainRouter';
import { lightVoice } from '../ai/lightVoice';
import { PHONON_VOICES, phononRecipeFor, type PhononCatalogVoice, type PhononVoiceRecipe } from '../ai/phononVoiceRecipe';
import type { ModelProgress, ModelSettings, VillagerConfig } from '../engine/types';

const GROUPS: { label: string; voices: PhononCatalogVoice[] }[] = [
  { label: 'Women', voices: PHONON_VOICES.filter((v) => !v.character && v.gender === 'female') },
  { label: 'Men', voices: PHONON_VOICES.filter((v) => !v.character && v.gender === 'male') },
  { label: 'Characters', voices: PHONON_VOICES.filter((v) => v.character) },
];

function label(v: PhononCatalogVoice): string {
  if (v.character) return v.name;
  const accent = v.locale === 'en-gb' ? 'British' : 'American';
  return `${v.name} · ${accent}${v.age ? `, ${v.age.toLowerCase()}` : ''}`;
}

/** The catalog as grouped options for a voice select. */
export function PhononVoiceOptions() {
  return (
    <>
      {GROUPS.map((g) => (
        <optgroup key={g.label} label={g.label}>
          {g.voices.map((v) => (
            <option key={v.id} value={v.name} title={v.description}>
              {label(v)}
            </option>
          ))}
        </optgroup>
      ))}
    </>
  );
}

interface Props {
  villager: VillagerConfig;
  settings: ModelSettings;
  onChange: (recipe: PhononVoiceRecipe | undefined) => void;
}

export function PhononVoiceControls({ villager, settings, onChange }: Props) {
  const [progress, setProgress] = useState<ModelProgress>(() => lightVoice.getProgress());
  const [speaking, setSpeaking] = useState(false);
  useEffect(() => lightVoice.subscribe(setProgress), []);

  const own = villager.voice?.phonon;
  const recipe = phononRecipeFor(villager);
  const set = (patch: Partial<PhononVoiceRecipe>) => onChange({ ...recipe, ...patch });
  const blendAmount = recipe.blend?.amount ?? 0;
  const description = PHONON_VOICES.find((v) => v.name === recipe.voice)?.description;
  const ready = progress.status === 'ready' && lightVoice.engine() === 'phonon';

  const hear = async () => {
    if (speaking) return;
    setSpeaking(true);
    try {
      if (!lightVoice.isReady()) await lightVoice.load();
      const sample = `Greetings! I am ${villager.name}, the ${villager.role} of Selo village.`;
      await brainRouter.speakLine(sample, villager, settings, undefined, { preview: true, preferLight: true });
    } finally {
      setSpeaking(false);
    }
  };

  return (
    <div className="space-y-2 border-t border-borderFolk pt-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wider text-muted">
            Light voice (Phonon 31M){own ? '' : ' · chosen for you'}
          </h3>
          <p className="text-[11px] text-muted">
            Speaks when the Omni voice+brain is not loaded. Pitch, rate and warmth above apply too.
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          {own ? (
            <button
              type="button"
              onClick={() => onChange(undefined)}
              title="Let the cast choose this character's voice again"
              className="inline-flex items-center gap-1 rounded border border-borderFolk bg-surface px-2 py-1 text-[11px] hover:border-crimson/50"
            >
              <RotateCcw className="h-3 w-3" />
              Automatic
            </button>
          ) : null}
          <button
            type="button"
            onClick={hear}
            disabled={speaking || progress.status === 'loading'}
            className="inline-flex items-center gap-1.5 rounded bg-indigoFolk px-3 py-1.5 text-xs font-semibold text-white hover:opacity-95 disabled:opacity-50"
          >
            <Volume2 className="h-3.5 w-3.5" />
            <span>
              {progress.status === 'loading'
                ? `Loading ${Math.round((progress.fraction ?? 0) * 100)}%`
                : speaking
                  ? 'Speaking…'
                  : ready
                    ? 'Hear light voice'
                    : 'Load and hear (44 MB)'}
            </span>
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-2">
        <div>
          <label htmlFor="char-phonon-voice" className="mb-1 block font-medium">
            Voice
          </label>
          <select
            id="char-phonon-voice"
            value={recipe.voice}
            onChange={(e) => set({ voice: e.target.value })}
            className="w-full rounded border border-borderFolk bg-surface px-2.5 py-1.5 text-xs"
          >
            <PhononVoiceOptions />
          </select>
          {description ? <p className="mt-1 text-[11px] text-muted">{description}</p> : null}
        </div>

        <div>
          <label htmlFor="char-phonon-blend" className="mb-1 block font-medium">
            Mix with
          </label>
          <select
            id="char-phonon-blend"
            value={recipe.blend?.voice ?? ''}
            onChange={(e) =>
              set({ blend: e.target.value ? { voice: e.target.value, amount: recipe.blend?.amount || 0.5 } : undefined })
            }
            className="w-full rounded border border-borderFolk bg-surface px-2.5 py-1.5 text-xs"
          >
            <option value="">Nothing</option>
            <PhononVoiceOptions />
          </select>
          {recipe.blend ? (
            <div className="mt-1.5">
              <label htmlFor="char-phonon-amount" className="flex justify-between">
                <span>How much</span>
                <span className="font-mono text-muted">{Math.round(blendAmount * 100)}%</span>
              </label>
              <input
                id="char-phonon-amount"
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={blendAmount}
                onChange={(e) => set({ blend: { voice: recipe.blend!.voice, amount: Number(e.target.value) } })}
                className="w-full"
              />
              <p className="text-[11px] text-muted">A woman&apos;s and a man&apos;s voice near half and half make the newest voice.</p>
            </div>
          ) : null}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-2">
        <div>
          <label htmlFor="char-phonon-weight" className="mb-1 flex justify-between font-medium">
            <span>Weight: lighter ↔ heavier, older</span>
            <span className="font-mono text-muted">
              {(recipe.weight ?? 0) >= 0 ? '+' : ''}
              {(recipe.weight ?? 0).toFixed(1)}
            </span>
          </label>
          <input
            id="char-phonon-weight"
            type="range"
            min={-2}
            max={2}
            step={0.1}
            value={recipe.weight ?? 0}
            onChange={(e) => set({ weight: Number(e.target.value) || undefined })}
            className="w-full"
          />
        </div>
        <div>
          <label htmlFor="char-phonon-seed" className="mb-1 block font-medium">
            Take (the same take reads a line the same way)
          </label>
          <div className="flex items-center gap-1.5">
            <input
              id="char-phonon-seed"
              type="number"
              min={1}
              max={99999}
              value={recipe.seed ?? 1}
              onChange={(e) => set({ seed: Math.max(1, Math.round(Number(e.target.value) || 1)) })}
              className="w-24 rounded border border-borderFolk bg-surface px-2.5 py-1.5 font-mono text-xs"
            />
            <button
              type="button"
              onClick={() => set({ seed: 1 + Math.floor(Math.random() * 99999) })}
              title="Another take"
              aria-label="Another take"
              className="rounded border border-borderFolk bg-surface p-1.5 hover:border-crimson/50"
            >
              <Dices className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </div>
      {progress.status === 'error' ? <p className="text-[11px] text-crimson">{progress.message}</p> : null}
    </div>
  );
}
