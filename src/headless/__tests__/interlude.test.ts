import { describe, expect, it } from 'vitest';
import { findWorldPack } from '../../world/packs';
import { runHeadless } from '../runHeadless';
import { formatInterlude, interludeSeconds, interludeToSlider, sliderToInterlude } from '../../engine/interlude';

describe('quiet between scenes', () => {
  const pack = findWorldPack('balkan-myth')!.build();
  const run = (interlude: number) =>
    runHeadless({
      seed: 5,
      simSeconds: 400,
      map: pack.map,
      villagers: pack.cast!,
      world: pack.context,
      settings: { talkDensity: 0.15, storyPace: 0.1, interludeSeconds: interlude },
    });
  /** The longest quiet between two things said, after the first, world seconds. */
  const longestQuiet = (r: Awaited<ReturnType<typeof run>>) => {
    const times = r.trace.map((e) => e.t).sort((a, b) => a - b);
    let gap = 0;
    for (let i = 1; i < times.length; i++) gap = Math.max(gap, times[i] - times[i - 1]);
    return gap / 1000;
  };

  it('a short quiet brings people together sooner than a long one', async () => {
    const short = await run(15);
    const long = await run(300);
    expect(short.trace.length).toBeGreaterThan(long.trace.length);
    expect(longestQuiet(short)).toBeLessThan(longestQuiet(long));
  });

  it('reads the setting within 10 s to 5 min, on a slider that round-trips', () => {
    expect(interludeSeconds({})).toBe(40);
    expect(interludeSeconds({ interludeSeconds: 2 })).toBe(10);
    expect(interludeSeconds({ interludeSeconds: 900 })).toBe(300);
    for (const s of [10, 40, 120, 300]) expect(sliderToInterlude(interludeToSlider(s))).toBe(s);
    expect(formatInterlude(90)).toBe('1 min 30 s');
  });
});
