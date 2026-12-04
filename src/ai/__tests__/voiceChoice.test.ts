import { describe, expect, it } from 'vitest';
import { omniSpeaksFirst, voiceOrder } from '../voiceChoice';
import { voiceChoiceFromOld } from '../../storage/villageStore';

const api = { voiceProvider: 'openai' as const, voiceApiUrl: 'https://api.example/v1' };

describe('voiceOrder', () => {
  it('is empty when the voice is off', () => {
    expect(voiceOrder({ enableOmniTts: false, voiceEngine: 'omni' })).toEqual([]);
  });
  it('tries Omni, the light voice, then the browser in Automatic', () => {
    expect(voiceOrder({})).toEqual(['omni', 'phonon', 'kokoro', 'browser']);
    expect(voiceOrder({ enableWebSpeechFallback: false })).toEqual(['omni', 'phonon', 'kokoro']);
  });
  it('puts the voice API first in Automatic only when allowed and set up', () => {
    expect(voiceOrder({ ...api, voiceApiEnabled: true })[0]).toBe('api');
    expect(voiceOrder({ ...api, voiceApiEnabled: false })).not.toContain('api');
    expect(voiceOrder({ voiceApiEnabled: true, voiceProvider: 'openai', voiceApiUrl: ' ' })).not.toContain('api');
  });
  it('puts the chosen voice first and keeps the rest as fallbacks', () => {
    expect(voiceOrder({ voiceEngine: 'light' })).toEqual(['phonon', 'kokoro', 'omni', 'browser']);
    expect(voiceOrder({ voiceEngine: 'browser' })).toEqual(['browser', 'omni', 'phonon', 'kokoro']);
    expect(voiceOrder({ ...api, voiceEngine: 'api' })).toEqual(['api', 'omni', 'phonon', 'kokoro', 'browser']);
    expect(voiceOrder({ voiceEngine: 'api' })[0]).toBe('omni');
  });
  it('lets a preview ask for the light voice', () => {
    expect(voiceOrder({ voiceEngine: 'omni' }, { preferLight: true })[0]).toBe('phonon');
  });
  it('lets Omni voice a line as it writes it only when Omni is first', () => {
    expect(omniSpeaksFirst({})).toBe(true);
    expect(omniSpeaksFirst({ voiceEngine: 'light' })).toBe(false);
    expect(omniSpeaksFirst({ enableOmniTts: false })).toBe(false);
  });
});

describe('voiceChoiceFromOld', () => {
  it('leaves new saves and saves with the voice on alone', () => {
    expect(voiceChoiceFromOld({ enableOmniTts: true })).toEqual({});
    expect(voiceChoiceFromOld({ enableOmniTts: false, voiceEngine: 'auto' })).toEqual({});
  });
  it('turns the old "Omni off" into the voice that spoke instead', () => {
    expect(voiceChoiceFromOld({ ...api, enableOmniTts: false, voiceApiEnabled: true })).toEqual({ enableOmniTts: true, voiceEngine: 'api' });
    expect(voiceChoiceFromOld({ enableOmniTts: false })).toEqual({ enableOmniTts: true, voiceEngine: 'light' });
    expect(voiceChoiceFromOld({ enableOmniTts: false, enableWebSpeechFallback: false })).toEqual({});
  });
});

describe('speakableText', () => {
  it('reads place tags as words, not as hashtags', async () => {
    const { speakableText } = await import('../../engine/dialogueText');
    expect(speakableText('Meet me at #KhoroStar, then #old-mill.')).toBe('Meet me at Khoro Star, then old mill.');
    expect(speakableText('Number # one')).toBe('Number one');
  });
  it('says a known place by its name', async () => {
    const { speakableText } = await import('../../engine/dialogueText');
    const places = [
      { tag: 'LamiaWell', label: 'Well' },
      { tag: 'YunakBridge', label: 'Yunak Oak Bridge' },
      { tag: 'Mill', label: "Marin's Mill" },
    ];
    expect(speakableText('Meet me at #LamiaWell.', places)).toBe('Meet me at the well.');
    expect(speakableText('Down by the #LamiaWell, past #YunakBridge to #Mill', places)).toBe(
      "Down by the well, past the Yunak Oak Bridge to Marin's Mill",
    );
  });
});
