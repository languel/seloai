import { describe, expect, it } from 'vitest';
import { withCurrentZmeyovo } from '../villageStore';
import { createZmeyovoDemoMap } from '../../world/packs/zmeyovo';
import { mapFromScene } from '../../world/worldScene';

describe('Zmeyovo from code', () => {
  it('replaces a saved copy of Zmeyovo with the current one, and leaves other worlds as saved', () => {
    const current = createZmeyovoDemoMap();
    const old = { ...current, tileSetUrl: '', scene: { ...current.scene!, edits: current.scene!.edits.slice(0, 3) } };
    expect(withCurrentZmeyovo(old).scene!.edits).toEqual(current.scene!.edits);
    const other = mapFromScene({ recipe: { generator: 'blank', params: {}, seed: 0 }, edits: [] }, 'A blank cloth');
    expect(withCurrentZmeyovo(other)).toBe(other);
  });
});
