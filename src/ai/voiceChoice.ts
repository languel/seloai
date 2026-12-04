/**
 * Which voice speaks the village's lines. One choice in settings (`voiceEngine`), on top of the
 * master switch (`enableOmniTts`, shown as "Speak lines aloud").
 *
 * Automatic tries, in order: the voice API (when it is set up and allowed in Automatic), Omni,
 * the light voice (Phonon, or Kokoro where Phonon cannot run), then the browser's voice when
 * that fallback is allowed. A chosen engine goes first; when it is not loaded or fails, the
 * rest follow in that same order, so a line is not lost.
 */
import type { ModelSettings, VoiceEngineChoice } from '../engine/types';

export type VoiceEngineStep = 'api' | 'omni' | 'phonon' | 'kokoro' | 'browser';

export const VOICE_ENGINE_CHOICES: { value: VoiceEngineChoice; label: string; detail: string }[] = [
  { value: 'auto', label: 'Automatic', detail: 'The best voice that is loaded' },
  { value: 'omni', label: 'Omni', detail: 'LFM3-Omni: thinks and speaks · 1.5 GB · accents' },
  { value: 'light', label: 'Light voice', detail: 'Phonon 31M · 44 MB · a voice per character · English' },
  { value: 'api', label: 'Voice API', detail: 'ElevenLabs, OpenAI or your own server' },
  { value: 'browser', label: 'Browser voice', detail: "The browser's built-in speech" },
];

export function voiceEngineOf(settings: Partial<Pick<ModelSettings, 'voiceEngine'>>): VoiceEngineChoice {
  return settings.voiceEngine ?? 'auto';
}

/** Whether lines are spoken at all. */
export function voiceOn(settings: Partial<Pick<ModelSettings, 'enableOmniTts'>>): boolean {
  return settings.enableOmniTts !== false;
}

/** Whether a voice API is set up: a provider other than the local one, and an address. */
export function voiceApiReady(
  settings: Partial<Pick<ModelSettings, 'voiceProvider' | 'voiceApiUrl'>>,
): boolean {
  return Boolean(settings.voiceProvider && settings.voiceProvider !== 'local-omni-webspeech' && settings.voiceApiUrl?.trim());
}

/** The engines to try for a line, in order. Empty when the voice is off. */
export function voiceOrder(
  settings: Partial<
    Pick<ModelSettings, 'enableOmniTts' | 'voiceEngine' | 'voiceApiEnabled' | 'voiceProvider' | 'voiceApiUrl' | 'enableWebSpeechFallback'>
  >,
  options: { preferLight?: boolean } = {},
): VoiceEngineStep[] {
  if (!voiceOn(settings)) return [];
  const auto: VoiceEngineStep[] = [];
  if (settings.voiceApiEnabled && voiceApiReady(settings)) auto.push('api');
  auto.push('omni', 'phonon', 'kokoro');
  if (settings.enableWebSpeechFallback !== false) auto.push('browser');

  const choice = options.preferLight ? 'light' : voiceEngineOf(settings);
  const first: VoiceEngineStep[] =
    choice === 'omni'
      ? ['omni']
      : choice === 'light'
        ? ['phonon', 'kokoro']
        : choice === 'api'
          ? voiceApiReady(settings) ? ['api'] : []
          : choice === 'browser'
            ? ['browser']
            : [];
  return [...first, ...auto.filter((e) => !first.includes(e))];
}

/** Whether Omni may voice a line in the same pass as it writes it: it would be first to speak. */
export function omniSpeaksFirst(
  settings: Parameters<typeof voiceOrder>[0],
): boolean {
  return voiceOrder(settings)[0] === 'omni';
}
