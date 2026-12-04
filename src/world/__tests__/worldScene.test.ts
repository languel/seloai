import { houseCover } from '../../art/sceneArt';
import { createZmeyovoDemoMap } from '../packs/zmeyovo';
import { describe, expect, it } from 'vitest';
import { findPath } from '../../engine/pathfinding';
import { applyCommand } from '../commands';
import { SCENE_GENERATORS, wangValley } from '../sceneGenerators';
import { bakeScene, mapFromScene, type WorldScene } from '../worldScene';
import { validateWorldPack, WORLD_PACK_FORMAT, WORLD_PACK_VERSION } from '../worldPack';
import { GENERIC_WORLD_CONTEXT } from '../worldContext';

const valley = (seed = 4, params = {}): WorldScene => ({ recipe: { generator: 'wang-valley', params: wangValley.resolveParams(params), seed }, edits: [] });

describe('worlds authored as scenes', () => {
  it('bakes the same world from the same recipe', () => {
    expect(JSON.stringify(mapFromScene(valley(4)))).toBe(JSON.stringify(mapFromScene(valley(4))));
    expect(JSON.stringify(mapFromScene(valley(5)).collisionGrid)).not.toBe(JSON.stringify(mapFromScene(valley(4)).collisionGrid));
  });

  it('makes a valley playable: named places, spawns on open ground, all reachable from each other', () => {
    for (const seed of [1, 2, 3, 7, 11]) {
      const map = mapFromScene(valley(seed));
      expect(map.pointsOfInterest!.length).toBeGreaterThanOrEqual(2);
      // Most of the land is open: a river or wood never walls off half the valley.
      const model0 = bakeScene(map.scene!).model;
      let land = 0;
      let open = 0;
      for (let x = 0; x < map.width; x++) for (let y = 0; y < map.height; y++) if (model0.terrain[x][y] !== 'water') { land++; if (!map.collisionGrid[x][y]) open++; }
      expect(open / land).toBeGreaterThan(0.7);
      expect(map.spawnPoints.length).toBeGreaterThan(0);
      for (const p of [...map.pointsOfInterest!, ...map.spawnPoints]) expect(map.collisionGrid[p.x][p.y]).toBe(false);
      const [a, ...rest] = map.pointsOfInterest!;
      for (const b of rest) expect(findPath(map, { x: a.x, y: a.y }, { x: b.x, y: b.y }).length).toBeGreaterThan(0);
      // Water blocks, bridges do not.
      const model = bakeScene(map.scene!).model;
      for (let x = 0; x < map.width; x++) {
        for (let y = 0; y < map.height; y++) {
          if (model.terrain[x][y] === 'water') expect(map.collisionGrid[x][y]).toBe(true);
        }
      }
      expect(validateWorldPack({ format: WORLD_PACK_FORMAT, version: WORLD_PACK_VERSION, id: 'v', name: 'v', description: '', context: GENERIC_WORLD_CONTEXT, story: {}, map })).toEqual([]);
    }
  });

  it('scatters, turns and moves features between layers, one undoable edit each', () => {
    let map = mapFromScene(valley(4));
    const doc = () => ({ map, cast: [], context: GENERIC_WORLD_CONTEXT });
    const trees = [0, 1, 2].map((i) => ({ id: `my-tree-s${i}`, kind: 'tree' as const, x: 4 + i * 2, y: 20, w: 1, h: 2 }));
    map = applyCommand(doc(), { type: 'scene.edit', edit: { op: 'scatter', features: trees } }).map;
    map = applyCommand(doc(), { type: 'scene.edit', edit: { op: 'rotate', id: 'my-tree-s1', angle: 0.5 } }).map;
    map = applyCommand(doc(), { type: 'scene.edit', edit: { op: 'layer', id: 'my-tree-s2', layer: 'works' } }).map;
    const baked = bakeScene(map.scene!);
    expect(map.scene!.edits.length).toBe(3);
    expect(baked.model.features.filter((f) => f.id?.startsWith('my-tree-s')).length).toBe(3);
    expect(baked.model.features.find((f) => f.id === 'my-tree-s1')!.angle).toBe(0.5);
    expect(baked.model.features.find((f) => f.id === 'my-tree-s2')!.layer).toBe('works');
    expect(() => applyCommand(doc(), { type: 'scene.edit', edit: { op: 'layer', id: 'my-tree-s2', layer: 'sky' as never } })).toThrow(/not a layer/);
  });

  it('keeps hand edits when the seed changes, and reports the ones that no longer apply', () => {
    let map = mapFromScene(valley(4));
    const doc = () => ({ map, cast: [], context: GENERIC_WORLD_CONTEXT });
    const house = bakeScene(map.scene!).model.features.find((f) => f.kind === 'house')!;
    map = applyCommand(doc(), { type: 'scene.edit', edit: { op: 'terrain', cells: [[3, 3], [4, 3]], terrain: 'water' } }).map;
    map = applyCommand(doc(), { type: 'scene.edit', edit: { op: 'remove', id: house.id! } }).map;
    map = applyCommand(doc(), { type: 'scene.edit', edit: { op: 'place', feature: { id: 'my-well', kind: 'well', x: 10, y: 10, w: 2, h: 2 } } }).map;
    let baked = bakeScene(map.scene!);
    expect(baked.model.terrain[3][3]).toBe('water');
    expect(map.collisionGrid[3][3]).toBe(true);
    expect(baked.model.features.some((f) => f.id === house.id)).toBe(false);
    expect(baked.model.features.some((f) => f.id === 'my-well')).toBe(true);
    expect(baked.skipped).toEqual([]);

    map = applyCommand(doc(), { type: 'scene.setRecipe', seed: 99 }).map;
    expect(map.scene!.edits.length).toBe(3);
    baked = bakeScene(map.scene!);
    expect(baked.model.terrain[3][3]).toBe('water');
    expect(baked.model.features.some((f) => f.id === 'my-well')).toBe(true);
    // The removed house was only in the first seed's world (unless the new one happens to share it).
    if (!bakeScene({ ...map.scene!, edits: [] }).model.features.some((f) => f.id === house.id)) {
      expect(baked.skipped.map((s) => s.index)).toEqual([1]);
    }
    map = applyCommand(doc(), { type: 'scene.clearEdits' }).map;
    expect(map.scene!.edits).toEqual([]);
  });

  it('turns a tile map into a frozen scene that keeps its walkability, buildings always solid', () => {
    for (const generator of SCENE_GENERATORS.filter((g) => g.id === 'zmeyovo' || g.id === 'shevitsa')) {
      const map = mapFromScene({ recipe: { generator: generator.id, params: {}, seed: 0 }, edits: [] });
      const world = generator.generate({}, 0);
      const solid = new Set<string>();
      for (const f of world.model.features) {
        if (f.kind !== 'house' && f.kind !== 'well' && f.kind !== 'hearth') continue;
        for (let x = Math.floor(f.x) - 1; x <= Math.ceil(f.x + f.w); x++) for (let y = Math.floor(f.y) - 1; y <= Math.ceil(f.y + f.h); y++) solid.add(`${x},${y}`);
        // A house is solid as far as it is drawn, beyond its footprint.
        const cover = houseCover(f, world.model);
        if (cover) for (let x = Math.floor(cover[0]); x <= Math.ceil(cover[2]); x++) for (let y = Math.floor(cover[1]); y <= Math.ceil(cover[3]); y++) solid.add(`${x},${y}`);
      }
      // Everywhere away from buildings the old grid is kept exactly; buildings are never walkable.
      for (let x = 0; x < map.width; x++) {
        for (let y = 0; y < map.height; y++) {
          if (solid.has(`${x},${y}`)) continue;
          expect(map.collisionGrid![x][y], `${generator.id} ${x},${y}`).toBe(world.blocked![x][y]);
        }
      }
      for (const f of world.model.features.filter((f) => f.kind === 'house' && !f.angle)) {
        for (let x = f.x; x < f.x + f.w; x++) for (let y = f.y; y < f.y + f.h; y++) expect(map.collisionGrid![x][y], `house ${f.id} ${x},${y}`).toBe(true);
      }
      expect(map.pointsOfInterest!.length).toBe(world.model.landmarks.length);
    }
  });

  it('a turned building blocks the cells it covers turned', () => {
    const map = mapFromScene({ recipe: { generator: 'zmeyovo', params: {}, seed: 0 }, edits: [] });
    // The house at 7,17 lies a quarter turn round: its 3x3 square is still the 3x3 it covers.
    for (let x = 7; x < 10; x++) for (let y = 17; y < 20; y++) expect(map.collisionGrid![x][y], `${x},${y}`).toBe(true);
  });

  it('refuses edits an agent could get wrong, with a usable message', () => {
    const map = mapFromScene(valley(4));
    const doc = { map, cast: [], context: GENERIC_WORLD_CONTEXT };
    expect(() => applyCommand(doc, { type: 'scene.edit', edit: { op: 'terrain', cells: [], terrain: 'lava' as never } })).toThrow(/not a terrain/);
    expect(() => applyCommand(doc, { type: 'scene.create', generator: 'nope' })).toThrow(/Unknown world generator/);
    expect(applyCommand(doc, { type: 'scene.create', generator: 'wang-valley', params: { width: 99 }, seed: 3 }).map.width).toBe(14 * 6);
  });
});

describe('a procedural world runs', () => {
  it('the cast lives in the Valley: they stand on open ground and talk', async () => {
    const { runHeadless } = await import('../../headless/runHeadless');
    const { valleyPack } = await import('../packs/valley');
    const { findWorldPack } = await import('../packs');
    const map = valleyPack.build().map;
    const villagers = findWorldPack('balkan-myth')!.build().cast!;
    const result = await runHeadless({ map, villagers, seed: 3, simSeconds: 120 });
    for (const v of result.finalState) expect(map.collisionGrid[Math.round(v.x)][Math.round(v.y)]).toBe(false);
    const moved = result.finalState.filter((v) => {
      const home = villagers.find((c) => c.id === v.id)!.homeTile;
      return Math.hypot(v.x - home.x, v.y - home.y) > 1;
    });
    expect(moved.length).toBeGreaterThan(0);
    expect(result.trace.length).toBeGreaterThan(0);
  }, 30000);
});

describe('editing is local', () => {
  it('a placed house changes the decoration only near it', () => {
    const base = valley(4);
    const before = bakeScene(base).model.features.filter((f) => f.id?.startsWith('amb-'));
    const after = bakeScene({ ...base, edits: [{ op: 'place', feature: { id: 'h', kind: 'house', x: 6, y: 6, w: 2, h: 2 } }] }).model.features.filter((f) => f.id?.startsWith('amb-'));
    const key = (f: { id?: string }) => f.id!;
    const changed = [...before.filter((f) => !after.some((g) => key(g) === key(f))), ...after.filter((f) => !before.some((g) => key(g) === key(f)))];
    const far = changed.filter((f) => Math.hypot(f.x - 7, f.y - 7) > 12);
    expect(far.length).toBeLessThanOrEqual(changed.length * 0.1 + 1);
  });
});

describe('a patchwork village', () => {
  it('cuts an irregular quad grid whose faces are all four-sided and nearly square', async () => {
    const { irregularQuadGrid } = await import('../../art/irregularGrid');
    const mesh = irregularQuadGrid(4, 4, 9, 60);
    expect(mesh.faces.every((f) => f.length === 4)).toBe(true);
    // After relaxing, opposite sides of most quads are of similar length.
    const ratios = mesh.faces.map((f) => {
      const side = (a: number, b: number) => Math.hypot(mesh.vertices[a][0] - mesh.vertices[b][0], mesh.vertices[a][1] - mesh.vertices[b][1]);
      const s = [side(f[0], f[1]), side(f[1], f[2]), side(f[2], f[3]), side(f[3], f[0])];
      return Math.max(...s) / Math.min(...s);
    });
    expect(ratios.filter((r) => r < 2).length / ratios.length).toBeGreaterThan(0.8);
  });

  it('is playable: houses front roads, named places are reachable, and it is reproducible', async () => {
    const { patchworkVillage } = await import('../sceneGenerators');
    for (const seed of [1, 3, 8]) {
      const scene = { recipe: { generator: 'patchwork', params: patchworkVillage.resolveParams({}), seed }, edits: [] };
      const map = mapFromScene(scene);
      expect(JSON.stringify(mapFromScene(scene).collisionGrid)).toBe(JSON.stringify(map.collisionGrid));
      const model = bakeScene(map.scene!).model;
      const kinds = new Set(model.patches!.map((p) => p.kind));
      for (const k of ['house', 'square', 'field']) expect(kinds.has(k as never)).toBe(true);
      expect(map.pointsOfInterest!.length).toBeGreaterThanOrEqual(3);
      const [a, ...rest] = map.pointsOfInterest!;
      for (const b of rest) expect(findPath(map, { x: a.x, y: a.y }, { x: b.x, y: b.y }).length).toBeGreaterThan(0);
      // No ambient clutter on a patchwork: only the world's own features.
      expect(model.features.every((f) => !f.id?.startsWith('amb-'))).toBe(true);
    }
  });
});

describe('the patchwork village as a plan from above', () => {
  it('walks the streets, square and meadows, never through houses, gardens or fields', async () => {
    const { patchworkVillage } = await import('../sceneGenerators');
    for (const seed of [2, 7, 1061]) {
      const map = mapFromScene({ recipe: { generator: 'patchwork', params: patchworkVillage.resolveParams({}), seed }, edits: [] });
      const model = bakeScene(map.scene!).model;
      const at = (x: number, y: number) => model.patches!.find((p) => {
        let hit = false;
        for (let i = 0, j = p.points.length - 1; i < p.points.length; j = i++) {
          const [xi, yi] = p.points[i];
          const [xj, yj] = p.points[j];
          if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
        }
        return hit;
      });
      for (let x = 0; x < map.width; x++) {
        for (let y = 0; y < map.height; y++) {
          const p = at(x + 0.5, y + 0.5);
          if (p && ['house', 'garden', 'field', 'orchard', 'vineyard', 'water'].includes(p.kind)) expect(map.collisionGrid[x][y]).toBe(true);
        }
      }
      // Every named place can be reached from the square along the streets, across bridges.
      const [a, ...rest] = map.pointsOfInterest!;
      for (const b of rest) expect(findPath(map, { x: a.x, y: a.y }, { x: b.x, y: b.y }).length).toBeGreaterThan(0);
    }
  });
});

describe('editing the plots of a patchwork', () => {
  it('merges two neighbouring plots into one and splits a plot in two, keeping the village walkable', async () => {
    const { patchworkVillage } = await import('../sceneGenerators');
    const { mergePlots } = await import('../patchworkVillage');
    let map = mapFromScene({ recipe: { generator: 'patchwork', params: patchworkVillage.resolveParams({}), seed: 7 }, edits: [] });
    const doc = () => ({ map, cast: [], context: GENERIC_WORLD_CONTEXT });
    const plots = bakeScene(map.scene!).model.patches!;
    let pair: [number, number] | undefined;
    for (const a of plots) {
      const b = plots.find((p) => p !== a && p.kind !== 'water' && a.kind !== 'water' && mergePlots(a, p));
      if (b) {
        pair = [a.id!, b.id!];
        break;
      }
    }
    expect(pair).toBeDefined();
    map = applyCommand(doc(), { type: 'scene.edit', edit: { op: 'mergePlots', a: pair![0], b: pair![1] } }).map;
    let baked = bakeScene(map.scene!);
    expect(baked.skipped).toEqual([]);
    expect(baked.model.patches!.length).toBe(plots.length - 1);
    const merged = baked.model.patches!.find((p) => p.id === pair![0])!;
    expect(merged.face!.length).toBeGreaterThan(4);

    const big = [...baked.model.patches!].filter((p) => p.kind !== 'water').sort((a, b) => b.face!.length - a.face!.length)[0];
    const mid = big.points.reduce<[number, number]>((acc, q) => [acc[0] + q[0] / big.points.length, acc[1] + q[1] / big.points.length], [0, 0]);
    map = applyCommand(doc(), { type: 'scene.edit', edit: { op: 'splitPlot', id: big.id!, x: mid[0], y: mid[1] } }).map;
    baked = bakeScene(map.scene!);
    expect(baked.skipped).toEqual([]);
    expect(baked.model.patches!.length).toBe(plots.length);
    const [a, ...rest] = map.pointsOfInterest!;
    for (const b of rest) expect(findPath(map, { x: a.x, y: a.y }, { x: b.x, y: b.y }).length).toBeGreaterThan(0);
  });

  it('cuts away many features in one step', () => {
    let map = mapFromScene(valley(4));
    const doc = () => ({ map, cast: [], context: GENERIC_WORLD_CONTEXT });
    const ids = bakeScene(map.scene!).model.features.filter((f) => f.kind === 'house').slice(0, 3).map((f) => f.id!);
    map = applyCommand(doc(), { type: 'scene.edit', edit: { op: 'removeMany', ids } }).map;
    expect(bakeScene(map.scene!).model.features.some((f) => ids.includes(f.id!))).toBe(false);
    expect(map.scene!.edits.length).toBe(1);
  });
});

describe('pattern brushes, house looks and world threads', () => {
  it('lays pattern strokes and fills, sets the house look and threads, and cuts marks away', async () => {
    const { sceneShapes } = await import('../../art/sceneArt');
    let map = mapFromScene(valley(4));
    const doc = () => ({ map, cast: [], context: GENERIC_WORLD_CONTEXT });
    const before = sceneShapes(bakeScene(map.scene!).model).length;
    map = applyCommand(doc(), { type: 'scene.edit', edit: { op: 'patternMark', mark: { id: 'p1', mode: 'stroke', points: [[5, 5], [15, 7]], size: 1, spacing: 1.25, ref: 'danube-wave' } } }).map;
    map = applyCommand(doc(), { type: 'scene.edit', edit: { op: 'patternMark', mark: { id: 'p2', mode: 'fill', points: [[20, 20], [21, 20], [20, 21], [22, 22]], size: 1, spacing: 1 } } }).map;
    map = applyCommand(doc(), { type: 'scene.edit', edit: { op: 'houseLook', look: 'stitched' } }).map;
    map = applyCommand(doc(), { type: 'scene.edit', edit: { op: 'palette', palette: 'faded' } }).map;
    let model = bakeScene(map.scene!).model;
    expect(model.patternMarks!.map((m) => m.id)).toEqual(['p1', 'p2']);
    expect(model.houseLook).toBe('stitched');
    expect(model.palette).toBe('faded');
    const shapes = sceneShapes(model);
    expect(before).toBeGreaterThan(0);
    // Stitched houses are counted work.
    expect(shapes.filter((s) => s.kind === 'counted').length).toBeGreaterThan(bakeScene(map.scene!).model.features.filter((f) => f.kind === 'house').length);
    expect(sceneShapes(model, new Set(['patterns'])).length).toBeLessThan(shapes.length);
    map = applyCommand(doc(), { type: 'scene.edit', edit: { op: 'removeMany', ids: ['p1', 'p2'] } }).map;
    model = bakeScene(map.scene!).model;
    expect(model.patternMarks).toEqual([]);
    expect(() => applyCommand(doc(), { type: 'scene.edit', edit: { op: 'palette', palette: 'neon' } })).toThrow(/not a palette/);
  });
});

describe('places that belong to a feature', () => {
  it('moving the patchwork well brings its named place along; a place can also be moved alone', () => {
    const recipe = { generator: 'patchwork', params: SCENE_GENERATORS.find((g) => g.id === 'patchwork')!.resolveParams({}), seed: 7 };
    const base = bakeScene({ recipe, edits: [] }).model;
    const well = base.features.find((f) => f.id === 'square-well')!;
    const place = base.landmarks.find((l) => l.id === 'poi-well')!;
    expect(place.featureId).toBe('square-well');

    const moved = bakeScene({ recipe, edits: [{ op: 'move', id: 'square-well', x: well.x + 10, y: well.y - 6 }] }).model;
    const after = moved.landmarks.find((l) => l.id === 'poi-well')!;
    expect([after.x, after.y]).toEqual([place.x + 10, place.y - 6]);

    const alone = bakeScene({ recipe, edits: [{ op: 'landmark', landmark: { ...place, x: 5, y: 5 } }] }).model;
    expect(alone.landmarks.filter((l) => l.id === 'poi-well')).toHaveLength(1);
    expect(alone.landmarks.find((l) => l.id === 'poi-well')).toMatchObject({ x: 5, y: 5 });
    expect(alone.features.find((f) => f.id === 'square-well')).toMatchObject({ x: well.x, y: well.y });
  });
});

describe('the well', () => {
  it('is dry in dry ground unless set, and can be set dry or flowing', async () => {
    const { wellIsDry } = await import('../../art/sceneArt');
    const recipe = { generator: 'zmeyovo', params: {}, seed: 1 };
    const base = bakeScene({ recipe, edits: [] }).model;
    const well = base.features.find((f) => f.kind === 'well')!;
    expect(well).toBeDefined();
    expect(wellIsDry(well, base)).toBe(true);
    const flowing = bakeScene({ recipe, edits: [{ op: 'wellState', id: well.id!, state: 'flowing' }] }).model;
    expect(wellIsDry(flowing.features.find((f) => f.id === well.id)!, flowing)).toBe(false);
    const back = bakeScene({ recipe, edits: [{ op: 'wellState', id: well.id!, state: 'flowing' }, { op: 'wellState', id: well.id!, state: null }] }).model;
    expect(wellIsDry(back.features.find((f) => f.id === well.id)!, back)).toBe(true);
  });
});

describe('houses drawn larger than their footprint', () => {
  it('are solid as far as they are drawn, roads under the eaves excepted, and can stand upright', () => {
    const map = createZmeyovoDemoMap();
    const model = bakeScene(map.scene!).model;
    const big = model.features.find((f) => f.id === 'house-35-16')!;
    expect(big.upright).toBe(true);
    const [x0, y0, x1, y1] = houseCover(big, model)!;
    for (let x = Math.ceil(x0 + 0.3); x < Math.floor(x1 - 0.3); x++) {
      for (let y = Math.ceil(y0 + 0.3); y < Math.floor(y1 - 0.3); y++) {
        const t = model.terrain[x][y];
        expect(map.collisionGrid[x][y], `${x},${y}`).toBe(t !== 'road' && t !== 'bridge' ? true : map.collisionGrid[x][y]);
      }
    }
    for (let x = big.x; x < big.x + big.w; x++) for (let y = big.y; y < big.y + big.h; y++) expect(map.collisionGrid[x][y]).toBe(true);
    const unflipped = bakeScene({ ...map.scene!, edits: [...map.scene!.edits, { op: 'upright', id: 'house-35-16', upright: false }] }).model;
    expect(unflipped.features.find((f) => f.id === 'house-35-16')!.upright).toBeUndefined();
  });
});
