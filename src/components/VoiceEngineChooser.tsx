/**
 * The top of the Voice settings: whether lines are spoken, which voice speaks first, and the
 * browser fallback. Each voice shows whether it is loaded, with a button to load it.
 */
import { useEffect, useState } from 'react';
import { Volume2, VolumeX } from 'lucide-react';
import { brainRouter } from '../ai/brainRouter';
import { omniEngine } from '../ai/omniEngine';
import { lightVoice } from '../ai/lightVoice';
import { VOICE_ENGINE_CHOICES, voiceApiReady, voiceEngineOf, voiceOn, voiceOrder, type VoiceEngineStep } from '../ai/voiceChoice';
import type { ModelProgress, ModelSettings, VoiceEngineChoice } from '../engine/types';

const STEP_NAMES: Record<VoiceEngineStep, string> = {
  api: 'the voice API',
  omni: 'Omni',
  phonon: 'the light voice (Phonon)',
  kokoro: 'the light voice (Kokoro)',
  browser: "the browser's voice",
};

function Pill({ tone, children }: { tone: 'ready' | 'loading' | 'off' | 'error'; children: React.ReactNode }) {
  const dot = tone === 'ready' ? 'bg-sage' : tone === 'loading' ? 'animate-pulse bg-ochre' : tone === 'error' ? 'bg-crimson' : 'bg-borderFolk';
  return (
    <span className="inline-flex items-center gap-1 text-[11px] text-muted">
      <span className={`h-1.5 w-1.5 rounded-full ${dot}`} />
      {children}
    </span>
  );
}

function progressPill(p: ModelProgress) {
  if (p.status === 'ready') return <Pill tone="ready">loaded</Pill>;
  if (p.status === 'loading') return <Pill tone="loading">loading {Math.round((p.fraction ?? 0) * 100)}%</Pill>;
  if (p.status === 'error') return <Pill tone="error">failed</Pill>;
  return <Pill tone="off">not loaded</Pill>;
}

interface Props {
  settings: ModelSettings;
  onUpdateSettings: (patch: Partial<ModelSettings>) => void;
}

export function VoiceEngineChooser({ settings, onUpdateSettings }: Props) {
  const [omni, setOmni] = useState<ModelProgress>(() => omniEngine.progress);
  const [light, setLight] = useState<ModelProgress>(() => lightVoice.getProgress());
  useEffect(() => omniEngine.subscribe(setOmni), []);
  useEffect(() => lightVoice.subscribe(setLight), []);

  const on = voiceOn(settings);
  const choice = voiceEngineOf(settings);
  const ready: Record<VoiceEngineStep, boolean> = {
    api: voiceApiReady(settings),
    omni: omni.status === 'ready',
    phonon: light.status === 'ready' && lightVoice.engine() === 'phonon',
    kokoro: light.status === 'ready' && lightVoice.engine() === 'kokoro',
    browser: typeof window !== 'undefined' && 'speechSynthesis' in window,
  };
  const speaking = voiceOrder(settings).find((step) => ready[step]);

  const loadOmni = () =>
    brainRouter
      .loadConfiguredBrain(
        { brainEngine: 'lfm3-omni', modelId: settings.omniModelId || 'LiquidAI/LFM3-Omni-2B-GGUF', omniMmproj: settings.omniMmproj || undefined },
        { preserveOmni: true },
      )
      .catch(() => {});

  const status = (value: VoiceEngineChoice) => {
    if (value === 'omni')
      return (
        <>
          {progressPill(omni)}
          {omni.status !== 'ready' && omni.status !== 'loading' ? (
            <button type="button" onClick={loadOmni} className="rounded border border-borderFolk bg-surface px-1.5 py-px text-[11px] hover:border-crimson/50">
              Load
            </button>
          ) : null}
        </>
      );
    if (value === 'light')
      return (
        <>
          {progressPill(light)}
          {light.status !== 'ready' && light.status !== 'loading' ? (
            <button
              type="button"
              onClick={() => lightVoice.load().catch(() => {})}
              className="rounded border border-borderFolk bg-surface px-1.5 py-px text-[11px] hover:border-crimson/50"
            >
              Load
            </button>
          ) : null}
        </>
      );
    if (value === 'api') return ready.api ? <Pill tone="ready">set up</Pill> : <Pill tone="off">not set up (below)</Pill>;
    if (value === 'browser') return ready.browser ? <Pill tone="ready">available</Pill> : <Pill tone="off">not in this browser</Pill>;
    return on && speaking ? <Pill tone="ready">now: {STEP_NAMES[speaking]}</Pill> : <Pill tone="off">no voice loaded</Pill>;
  };

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => {
            if (on) brainRouter.flushAudioQueue();
            onUpdateSettings({ enableOmniTts: !on });
          }}
          aria-pressed={on}
          className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1 text-xs font-semibold ${
            on ? 'border-sage bg-sage text-white' : 'border-borderFolk bg-surface text-muted'
          }`}
        >
          {on ? <Volume2 className="h-3.5 w-3.5" /> : <VolumeX className="h-3.5 w-3.5" />}
          {on ? 'Speaking lines aloud' : 'Voice off (subtitles only)'}
        </button>
        <button
          type="button"
          onClick={() => brainRouter.flushAudioQueue()}
          className="rounded border border-borderFolk bg-surface px-2.5 py-1 text-xs hover:border-crimson hover:text-crimson"
        >
          Stop all speech
        </button>
      </div>

      <fieldset className={`space-y-1 ${on ? '' : 'opacity-50'}`} disabled={!on}>
        <legend className="mb-1 text-xs font-medium">Who speaks</legend>
        {VOICE_ENGINE_CHOICES.map((c) => (
          <label
            key={c.value}
            className={`flex cursor-pointer flex-wrap items-center gap-x-2 gap-y-0.5 rounded-sm border px-2 py-1.5 text-xs ${
              choice === c.value ? 'border-indigoFolk/60 bg-surface' : 'border-transparent hover:bg-surface/60'
            }`}
          >
            <input
              type="radio"
              name="voice-engine"
              value={c.value}
              checked={choice === c.value}
              onChange={() => onUpdateSettings({ voiceEngine: c.value })}
            />
            {/* Named for the guided tour's pointer, which marks the voice by its name. */}
            <span className="font-semibold" aria-label={`Who speaks: ${c.label}`}>
              {c.label}
            </span>
            <span className="text-muted">{c.detail}</span>
            <span className="ml-auto flex items-center gap-1.5">{status(c.value)}</span>
          </label>
        ))}
        <p className="text-[11px] text-muted">
          When the chosen voice is not loaded or fails, the next in the Automatic order speaks: voice API, Omni, light voice, browser.
        </p>
      </fieldset>

      <label className="flex cursor-pointer items-center gap-2 text-xs">
        <input
          type="checkbox"
          checked={settings.enableWebSpeechFallback !== false}
          onChange={(e) => onUpdateSettings({ enableWebSpeechFallback: e.target.checked })}
        />
        <span>When no other voice can speak, use the browser&apos;s voice</span>
      </label>
    </div>
  );
}
