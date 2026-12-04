import { describe, expect, it } from 'vitest';
import { brainRouter } from '../brainRouter';
import { DEFAULT_MODEL_SETTINGS, DEFAULT_VILLAGERS } from '../../data/defaultData';
import type { ChatMessage, VillagerRuntime } from '../../engine/types';

const runtime = (): VillagerRuntime => ({ memories: [], worldFeed: [] }) as unknown as VillagerRuntime;

describe('canned lines across the village', () => {
  it('two talks running at once do not say the same line, with only the name changed', async () => {
    const settings = { ...DEFAULT_MODEL_SETTINGS, inferenceMode: 'story-sim' as const };
    const [a, b, c, d] = DEFAULT_VILLAGERS;
    const opener = (speaker: typeof a): ChatMessage => ({
      id: 'm1',
      senderId: speaker.id,
      senderName: speaker.name,
      text: 'My mask is carved to frighten winter spirits, yet I heard brass groan down the well.',
      timestamp: 0,
      kind: 'speech',
      source: 'story-sim',
    });
    const replies: string[] = [];
    for (let i = 0; i < 5; i++) {
      const [speaker, partner] = i % 2 === 0 ? [b, a] : [d, c];
      const res = await brainRouter.generateVillagerReply({
        villager: speaker,
        runtime: runtime(),
        partnerName: partner.name,
        history: [opener(partner)],
        settings,
      });
      replies.push(res.text.replace(new RegExp(`\\b(${a.name}|${c.name}|${a.name.split(' ')[0]}|${c.name.split(' ')[0]})\\b`, 'g'), 'X'));
    }
    expect(new Set(replies).size).toBe(replies.length);
  });
});
