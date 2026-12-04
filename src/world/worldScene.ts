/**
 * A world authored as a place: a recipe (a generator, its parameters and a seed) plus the
 * hand edits made on top of it. Baking runs the generator, applies the edits and returns
 * the SceneModel the art looks draw; `mapFromScene` derives everything the simulation
 * needs (where people can walk, the named places, where they start) from that model.
 *
 * Edits are kept apart from the recipe, so changing a parameter or the seed never throws
 * away hand work. An edit that no longer makes sense in the new world (it moves a house
 * the new seed did not build) is skipped and reported, not lost.
 */
import { withAmbience } from '../art/ambient';
import { houseCover } from '../art/sceneArt';
import type { BuildingVariant, FeatureKind, HouseLook, PatchKind, PatternMark, SceneFeature, SceneLayer, SceneModel, Terrain } from '../art/scene';
import type { Ink } from '../art/shapes';
import { mergePlots, plotInk, pointInPolygon, rasterizePatches, splitPlot } from './patchworkVillage';
import { hashString } from '../core/rng';
import type { PointOfInterest, SpawnPoint, VillageMap } from '../engine/types';
import { findGenerator, type GeneratedWorld, type SceneParams } from './sceneGenerators';

export interface SceneRecipe {
  generator: string;
  params: SceneParams;
  seed: number;
}

export type SceneEdit =
  | { op: 'terrain'; cells: Array<[number, number]>; terrain: Terrain }
  | { op: 'place'; feature: PlacedFeature }
  /** Many features at once (a scattered grove, a flock), as one step. */
  | { op: 'scatter'; features: PlacedFeature[] }
  | { op: 'move'; id: string; x: number; y: number }
  /** Turn a feature about the centre of its footprint (radians, absolute). */
  | { op: 'rotate'; id: string; angle: number }
  /** A house standing upright, roof up, or (false) turned to face its road as usual. */
  | { op: 'upright'; id: string; upright: boolean }
  /** A house drawn at a size of its own (against people; 2 is the usual), or (null) fitted again. */
  | { op: 'houseSize'; id: string; size: number | null }
  /** Move a feature to another layer. */
  | { op: 'layer'; id: string; layer: SceneLayer }
  /** A well dry or flowing (null: as its ground decides). */
  | { op: 'wellState'; id: string; state: 'dry' | 'flowing' | null }
  | { op: 'remove'; id: string }
  /** Many features cut away at once (an erase brush stroke), as one step. */
  | { op: 'removeMany'; ids: string[] }
  | { op: 'landmark'; landmark: PointOfInterest }
  | { op: 'removeLandmark'; id: string }
  | { op: 'spawn'; spawn: SpawnPoint }
  | { op: 'removeSpawn'; id: string }
  | { op: 'title'; title: string }
  /** How the world's houses are worked: drawn or stitched. */
  | { op: 'houseLook'; look: HouseLook }
  /** How large houses are drawn against people (1 = the old size, 2 = the default). */
  | { op: 'houseScale'; scale: number }
  /** How things share the cloth: overlapping, or packed with nothing touching on a layer. */
  | { op: 'layout'; packing: 'overlap' | 'packed' }
  /** The cloth's thread weight, one width for every stitch (1 is the usual). */
  | { op: 'thread'; weight: number }
  /** One family of stitch for the whole cloth: mixed, cross-stitch, or satin and stem. */
  | { op: 'stitch'; style: 'mixed' | 'cross' | 'satin' }
  /** The world's own threads (an id from WORLD_PALETTES). */
  | { op: 'palette'; palette: string }
  /** One thread re-dyed (a hex colour), or back to the palette's own (null). */
  | { op: 'threadColour'; ink: Ink; colour: string | null }
  /** How strongly the world is drawn behind the people, and whether the paths are quiet. */
  | { op: 'backdrop'; strength?: number; quietPaths?: boolean }
  /** A pattern stroke or fill laid with the brush. */
  | { op: 'patternMark'; mark: PatternMark }
  /** In a patchwork village: what a plot holds (house, garden, field, …). */
  | { op: 'plot'; id: number; kind: PatchKind }
  /** In a patchwork village: two neighbouring plots made one (the street between goes). */
  | { op: 'mergePlots'; a: number; b: number }
  /** In a patchwork village: a plot cut in two by a new lane through (x, y), across its front. */
  | { op: 'splitPlot'; id: number; x: number; y: number };

/** Ids the two halves of a split plot take: stable for the edit that made them. */
export function splitIds(editIndex: number): [number, number] {
  return [100000 + editIndex * 2, 100001 + editIndex * 2];
}

export interface PlacedFeature {
  id: string;
  kind: FeatureKind;
  x: number;
  y: number;
  w: number;
  h: number;
  layer?: SceneLayer;
  angle?: number;
  ref?: string;
  variant?: BuildingVariant;
  look?: HouseLook;
}

export interface WorldScene {
  recipe: SceneRecipe;
  edits: SceneEdit[];
  /**
   * A frozen generator output, for worlds that cannot be regenerated from parameters (a
   * tile map read once through its meanings). When present the recipe is not run.
   */
  base?: GeneratedWorld;
}

export interface BakedScene {
  model: SceneModel;
  spawns: SpawnPoint[];
  /** Cells blocked before any edit, when the source world authored its own walkability. */
  baseBlocked?: boolean[][];
  /** Cells an edit touched: their walkability is worked out from the scene, never the base. */
  touched: Set<number>;
  /** Indexes into `edits` that could not be applied, with the reason. */
  skipped: Array<{ index: number; reason: string }>;
}

const cellKey = (x: number, y: number) => x * 100003 + y;

function touchRect(touched: Set<number>, x: number, y: number, w: number, h: number) {
  for (let i = x; i < x + w; i++) for (let j = y; j < y + h; j++) touched.add(cellKey(i, j));
}

const bakeCache = new WeakMap<WorldScene, BakedScene>();

/**
 * Runs the recipe (or reads the frozen base), then applies the edits in order. Scenes are
 * never changed in place (every command makes a new one), so a bake is cached per scene.
 * Treat the result as read-only.
 */
export function bakeScene(scene: WorldScene): BakedScene {
  const hit = bakeCache.get(scene);
  if (hit) return hit;
  const baked = bakeSceneUncached(scene);
  bakeCache.set(scene, baked);
  return baked;
}

function bakeSceneUncached(scene: WorldScene): BakedScene {
  const generated = scene.base ?? runRecipe(scene.recipe);
  const model: SceneModel = {
    ...generated.model,
    terrain: generated.model.terrain.map((col) => [...col]),
    features: generated.model.features.map((f) => ({ ...f })),
    landmarks: generated.model.landmarks.map((l) => ({ ...l })),
  };
  let spawns = generated.spawns.map((s) => ({ ...s }));
  const touched = new Set<number>();
  const skipped: BakedScene['skipped'] = [];
  const lateRemovals: Array<{ index: number; id: string }> = [];
  let plotsChanged = false;
  const inside = (x: number, y: number) => x >= 0 && y >= 0 && x < model.width && y < model.height;

  scene.edits.forEach((edit, index) => {
    switch (edit.op) {
      case 'terrain':
        for (const [x, y] of edit.cells) {
          if (!inside(x, y)) continue;
          model.terrain[x][y] = edit.terrain;
          touched.add(cellKey(x, y));
        }
        return;
      case 'place':
      case 'scatter': {
        const list = edit.op === 'place' ? [edit.feature] : edit.features;
        const placed = list.filter((f) => inside(f.x, f.y));
        if (placed.length === 0) return void skipped.push({ index, reason: `${list[0]?.kind ?? 'it'} is outside the world` });
        const ids = new Set(placed.map((f) => f.id));
        model.features = model.features.filter((g) => !g.id || !ids.has(g.id));
        for (const f of placed) {
          model.features.push({ ...f, seed: hashString(`${f.kind}:${f.id}`) });
          touchRect(touched, f.x, f.y, f.w, f.h);
        }
        return;
      }
      case 'upright': {
        const f = model.features.find((g) => g.id === edit.id);
        if (!f || f.kind !== 'house') return void skipped.push({ index, reason: `no house called ${edit.id} to stand up` });
        if (edit.upright) f.upright = true;
        else delete f.upright;
        return;
      }
      case 'houseSize': {
        const f = model.features.find((g) => g.id === edit.id);
        if (!f || f.kind !== 'house') return void skipped.push({ index, reason: `no house called ${edit.id} to size` });
        if (edit.size) f.size = edit.size;
        else delete f.size;
        return;
      }
      case 'wellState': {
        const f = model.features.find((g) => g.id === edit.id);
        if (!f || f.kind !== 'well') return void skipped.push({ index, reason: `no well called ${edit.id}` });
        if (edit.state) f.state = edit.state;
        else delete f.state;
        return;
      }
      case 'rotate':
      case 'layer': {
        const f = model.features.find((g) => g.id === edit.id);
        if (!f) return void skipped.push({ index, reason: `nothing called ${edit.id} to ${edit.op === 'rotate' ? 'turn' : 'move'}` });
        if (edit.op === 'rotate') f.angle = edit.angle;
        else f.layer = edit.layer;
        return;
      }
      case 'move': {
        const f = model.features.find((g) => g.id === edit.id);
        if (!f) return void skipped.push({ index, reason: `nothing called ${edit.id} to move` });
        if (!inside(edit.x, edit.y)) return void skipped.push({ index, reason: `${edit.id} would leave the world` });
        touchRect(touched, f.x, f.y, f.w, f.h);
        const [dx, dy] = [edit.x - f.x, edit.y - f.y];
        f.x = edit.x;
        f.y = edit.y;
        touchRect(touched, f.x, f.y, f.w, f.h);
        // A place that belongs to the feature (the well's named place) goes with it.
        model.landmarks = model.landmarks.map((l) =>
          l.featureId === f.id
            ? { ...l, x: Math.max(0, Math.min(model.width - 1, l.x + dx)), y: Math.max(0, Math.min(model.height - 1, l.y + dy)) }
            : l,
        );
        return;
      }
      case 'houseLook':
        model.houseLook = edit.look;
        return;
      case 'houseScale':
        model.houseScale = edit.scale;
        return;
      case 'layout':
        model.packing = edit.packing;
        return;
      case 'thread':
        model.threadWeight = edit.weight;
        return;
      case 'stitch':
        model.stitch = edit.style;
        return;
      case 'palette':
        model.palette = edit.palette;
        return;
      case 'threadColour': {
        const colours = { ...(model.threadColours ?? {}) };
        if (edit.colour) colours[edit.ink] = edit.colour;
        else delete colours[edit.ink];
        model.threadColours = Object.keys(colours).length ? colours : undefined;
        return;
      }
      case 'backdrop':
        if (edit.strength !== undefined) model.backdrop = edit.strength;
        if (edit.quietPaths !== undefined) model.quietPaths = edit.quietPaths;
        return;
      case 'patternMark':
        model.patternMarks = [...(model.patternMarks ?? []).filter((m) => m.id !== edit.mark.id), { ...edit.mark, points: edit.mark.points.map(([x, y]) => [x, y]) }];
        return;
      case 'removeMany': {
        const ids = new Set(edit.ids);
        if (model.patternMarks) model.patternMarks = model.patternMarks.filter((m) => !ids.has(m.id));
        for (const f of model.features) if (f.id && ids.has(f.id)) touchRect(touched, f.x, f.y, f.w, f.h);
        for (const id of edit.ids) if (id.startsWith('amb-') && !model.features.some((f) => f.id === id)) lateRemovals.push({ index, id });
        model.features = model.features.filter((f) => !f.id || !ids.has(f.id));
        return;
      }
      case 'remove': {
        const f = model.features.find((g) => g.id === edit.id);
        if (!f && model.patternMarks?.some((m) => m.id === edit.id)) {
          model.patternMarks = model.patternMarks.filter((m) => m.id !== edit.id);
          return;
        }
        if (!f) {
          // Ambient detail is only added after the edits; try again once it exists.
          if (edit.id.startsWith('amb-')) lateRemovals.push({ index, id: edit.id });
          else skipped.push({ index, reason: `nothing called ${edit.id} to remove` });
          return;
        }
        touchRect(touched, f.x, f.y, f.w, f.h);
        model.features = model.features.filter((g) => g !== f);
        return;
      }
      case 'landmark':
        if (!inside(edit.landmark.x, edit.landmark.y)) return void skipped.push({ index, reason: `${edit.landmark.label} is outside the world` });
        model.landmarks = [...model.landmarks.filter((l) => l.id !== edit.landmark.id), { ...edit.landmark }];
        return;
      case 'removeLandmark':
        if (!model.landmarks.some((l) => l.id === edit.id)) return void skipped.push({ index, reason: `no landmark ${edit.id}` });
        model.landmarks = model.landmarks.filter((l) => l.id !== edit.id);
        return;
      case 'spawn':
        if (!inside(edit.spawn.x, edit.spawn.y)) return void skipped.push({ index, reason: `${edit.spawn.label} is outside the world` });
        spawns = [...spawns.filter((s) => s.id !== edit.spawn.id), { ...edit.spawn }];
        return;
      case 'removeSpawn':
        if (!spawns.some((s) => s.id === edit.id)) return void skipped.push({ index, reason: `no spawn point ${edit.id}` });
        spawns = spawns.filter((s) => s.id !== edit.id);
        return;
      case 'title':
        model.title = edit.title;
        return;
      case 'plot': {
        const i = model.patches?.findIndex((p) => p.id === edit.id) ?? -1;
        if (i < 0 || !model.patches) return void skipped.push({ index, reason: `no plot ${edit.id}` });
        const plot = model.patches[i];
        model.patches = model.patches.map((p, k) => (k === i ? { ...plot, kind: edit.kind, ink: plotInk(edit.kind, plot.seed) } : p));
        plotsChanged = true;
        return;
      }
      case 'mergePlots': {
        const a = model.patches?.find((p) => p.id === edit.a);
        const b = model.patches?.find((p) => p.id === edit.b);
        if (!a || !b || a === b) return void skipped.push({ index, reason: `no plots ${edit.a} and ${edit.b} to merge` });
        const merged = mergePlots(a, b);
        if (!merged) return void skipped.push({ index, reason: `plots ${edit.a} and ${edit.b} do not share a whole edge` });
        model.patches = model.patches!.filter((p) => p !== b).map((p) => (p === a ? merged : p));
        plotsChanged = true;
        return;
      }
      case 'splitPlot': {
        const plot = model.patches?.find((p) => p.id === edit.id);
        if (!plot) return void skipped.push({ index, reason: `no plot ${edit.id} to split` });
        const halves = splitPlot(plot, [edit.x, edit.y], splitIds(index));
        if (!halves) return void skipped.push({ index, reason: `plot ${edit.id} is too small to split there` });
        model.patches = model.patches!.flatMap((p) => (p === plot ? halves : [p]));
        plotsChanged = true;
        return;
      }
    }
  });
  // Plots changed: where people can walk follows what the plots now hold.
  if (plotsChanged && model.patches) {
    const outline = model.villageOutline ?? [];
    model.terrain = rasterizePatches(model.patches, model.width, model.height, (x, y) => outline.some((poly) => pointInPolygon([x, y], poly)));
  }

  model.features.sort((a, b) => a.y + a.h - (b.y + b.h));
  const seed = scene.base ? hashString(model.title ?? 'world') : scene.recipe.seed;
  // A patchwork world is already a full quilt; ambient detail would only crowd it.
  // So is a textile world, which keeps to a stitch budget.
  let ambient = model.patches || model.textile ? model : withAmbience(model, seed);
  for (const { index, id } of lateRemovals) {
    if (!ambient.features.some((f) => f.id === id)) skipped.push({ index, reason: `nothing called ${id} to remove` });
    ambient = { ...ambient, features: ambient.features.filter((f) => f.id !== id) };
  }
  return { model: ambient, spawns, baseBlocked: generated.blocked, touched, skipped };
}

function runRecipe(recipe: SceneRecipe): GeneratedWorld {
  const generator = findGenerator(recipe.generator);
  if (!generator) throw new Error(`Unknown world generator "${recipe.generator}".`);
  return generator.generate(generator.resolveParams(recipe.params), recipe.seed);
}

const BLOCKING_TERRAIN: ReadonlySet<Terrain> = new Set(['water', 'wall']);

/**
 * Which cells of a feature's footprint stop a walker. Buildings and wells block all but
 * their top row (so people pass behind a roof); trees only their trunk; flat things such
 * as fields, flowers and dancing grounds, and all ambient detail, block nothing.
 */
/** Kinds that are solid buildings: always blocking, whatever an older base grid says. */
const SOLID_KINDS = new Set(['house', 'well', 'hearth']);

/**
 * The cells a feature stands on, turned with it: a building rotated a quarter turn blocks the
 * cells it covers on the cloth, not the ones it would cover upright.
 */
function blockedCells(f: SceneFeature): Array<[number, number]> {
  const cells = uprightBlockedCells(f);
  if (!f.angle || Math.abs(f.angle) < 1e-3) return cells;
  const cx = f.x + f.w / 2;
  const cy = f.y + f.h / 2;
  const cos = Math.cos(f.angle);
  const sin = Math.sin(f.angle);
  const seen = new Set<string>();
  const out: Array<[number, number]> = [];
  for (const [x, y] of cells) {
    const dx = x + 0.5 - cx;
    const dy = y + 0.5 - cy;
    const rx = Math.floor(cx + dx * cos - dy * sin);
    const ry = Math.floor(cy + dx * sin + dy * cos);
    const key = `${rx},${ry}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push([rx, ry]);
  }
  return out;
}

function uprightBlockedCells(f: SceneFeature): Array<[number, number]> {
  if (f.id?.startsWith('amb-')) return [];
  const cells: Array<[number, number]> = [];
  const rect = (x0: number, y0: number, w: number, h: number) => {
    for (let x = x0; x < x0 + w; x++) for (let y = y0; y < y0 + h; y++) cells.push([x, y]);
  };
  switch (f.kind) {
    // Seen from above on the cloth, a house is all house, roof included: no walking across it.
    case 'house':
      rect(f.x, f.y, f.w, f.h);
      break;
    case 'well':
    case 'hearth':
    case 'pool':
      rect(f.x, f.y + (f.h > 1 ? 1 : 0), f.w, Math.max(1, f.h - 1));
      break;
    case 'tree':
    case 'pine':
    case 'grove':
    case 'sapling':
      rect(f.x, f.y + f.h - 1, f.w, 1);
      break;
    case 'prop':
    case 'haystack':
    case 'woodpile':
      rect(f.x, f.y, f.w, f.h);
      break;
    default:
      break;
  }
  return cells;
}

/** Marks open cells cut off from the largest open region as blocked, so no one is stranded. */
function closePockets(grid: boolean[][]) {
  const w = grid.length;
  const h = grid[0]?.length ?? 0;
  const region = new Int32Array(w * h).fill(-1);
  const sizes: number[] = [];
  for (let sx = 0; sx < w; sx++) {
    for (let sy = 0; sy < h; sy++) {
      if (grid[sx][sy] || region[sx * h + sy] >= 0) continue;
      const id = sizes.length;
      let size = 0;
      const stack = [[sx, sy]];
      region[sx * h + sy] = id;
      while (stack.length) {
        const [x, y] = stack.pop()!;
        size++;
        for (const [nx, ny] of [[x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]]) {
          if (nx < 0 || ny < 0 || nx >= w || ny >= h || grid[nx][ny] || region[nx * h + ny] >= 0) continue;
          region[nx * h + ny] = id;
          stack.push([nx, ny]);
        }
      }
      sizes.push(size);
    }
  }
  if (sizes.length < 2) return;
  const main = sizes.indexOf(Math.max(...sizes));
  for (let x = 0; x < w; x++) for (let y = 0; y < h; y++) if (!grid[x][y] && region[x * h + y] !== main) grid[x][y] = true;
}

/**
 * The cells a house covers as drawn, which is larger than its footprint: walkers go round it
 * rather than across its roof. Road and bridge cells under its eaves stay open, so the street
 * is still the way past it.
 */
function houseCoverCells(f: SceneFeature, model: SceneModel): Array<[number, number]> {
  const cover = houseCover(f, model);
  if (!cover) return [];
  const [x0, y0, x1, y1] = cover;
  const cells: Array<[number, number]> = [];
  // A cell counts when the house covers it from side to side, less the tips of its eaves.
  const inset = 0.3;
  for (let x = Math.max(0, Math.ceil(x0 + inset)); x < Math.min(model.width, Math.floor(x1 - inset)); x++) {
    for (let y = Math.max(0, Math.ceil(y0 + inset)); y < Math.min(model.height, Math.floor(y1 - inset)); y++) {
      const t = model.terrain[x]?.[y];
      if (t === 'road' || t === 'bridge') continue;
      cells.push([x, y]);
    }
  }
  return cells;
}

/** Where people cannot walk, worked out from the scene (and the base grid where untouched). */
export function walkabilityFor(baked: BakedScene): boolean[][] {
  const { model, baseBlocked, touched } = baked;
  const grid: boolean[][] = Array.from({ length: model.width }, (_, x) =>
    Array.from({ length: model.height }, (_, y) => BLOCKING_TERRAIN.has(model.terrain[x][y])),
  );
  const solid = (f: SceneFeature) => [...blockedCells(f), ...(f.kind === 'house' ? houseCoverCells(f, model) : [])];
  for (const f of model.features) {
    for (const [x, y] of solid(f)) if (grid[x]?.[y] !== undefined) grid[x][y] = true;
  }
  if (baseBlocked) {
    for (let x = 0; x < model.width; x++) {
      for (let y = 0; y < model.height; y++) {
        if (!touched.has(cellKey(x, y)) && baseBlocked[x]?.[y] !== undefined) grid[x][y] = baseBlocked[x][y];
      }
    }
    // Buildings stay solid even where the older grid left the ground open.
    for (const f of model.features) {
      if (!SOLID_KINDS.has(f.kind)) continue;
      for (const [x, y] of solid(f)) if (grid[x]?.[y] !== undefined) grid[x][y] = true;
    }
  } else {
    closePockets(grid);
  }
  return grid;
}

function nearestOpen(grid: boolean[][], x: number, y: number): [number, number] {
  const w = grid.length;
  const h = grid[0]?.length ?? 0;
  const sx = Math.max(0, Math.min(w - 1, Math.round(x)));
  const sy = Math.max(0, Math.min(h - 1, Math.round(y)));
  for (let r = 0; r < Math.max(w, h); r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dy = -r; dy <= r; dy++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const nx = sx + dx;
        const ny = sy + dy;
        if (nx >= 0 && ny >= 0 && nx < w && ny < h && !grid[nx][ny]) return [nx, ny];
      }
    }
  }
  return [sx, sy];
}

const TILE_DIM = 32;

/**
 * A playable map for a scene: size, walkability, named places and start points, with the
 * scene kept on the map so it can be redrawn and edited. It carries no tiles.
 */
export function mapFromScene(scene: WorldScene, name?: string): VillageMap {
  const baked = bakeScene(scene);
  const { model } = baked;
  const collisionGrid = walkabilityFor(baked);
  const empty = () => Array.from({ length: model.width }, () => Array<number>(model.height).fill(-1));
  // Landmarks and spawns stand on open ground, so a character can reach them.
  const pointsOfInterest = model.landmarks.map((l) => {
    if (!collisionGrid[l.x]?.[l.y]) return l;
    const [x, y] = nearestOpen(collisionGrid, l.x, l.y);
    return { ...l, x, y };
  });
  const spawnSource = baked.spawns.length > 0 ? baked.spawns : pointsOfInterest.map((l) => ({ id: `spawn-${l.id}`, label: l.label, x: l.x, y: l.y }));
  const spawnPoints = (spawnSource.length > 0 ? spawnSource : [{ id: 'spawn-centre', label: 'The middle', x: model.width / 2, y: model.height / 2 }]).map(
    (s) => {
      const [x, y] = nearestOpen(collisionGrid, s.x, s.y);
      return { ...s, x, y };
    },
  );
  return {
    name: name ?? model.title ?? 'A procedural world',
    tileDim: TILE_DIM,
    width: model.width,
    height: model.height,
    tileSetUrl: '',
    tileSetDimX: 0,
    tileSetDimY: 0,
    bgTiles: [empty()],
    objectTiles: [empty()],
    collisionGrid,
    animatedSprites: [],
    spawnPoints,
    pointsOfInterest,
    scene,
  };
}

/**
 * A saved world drawn from a scene, with its walkability worked out again from that scene, so
 * worlds saved before an improvement (houses made solid, turned buildings) get it on load. Only
 * the walkable grid changes; a map without a scene, or one that cannot be rebuilt, is returned as is.
 */
export function withSceneWalkability(map: VillageMap): VillageMap {
  if (!map.scene) return map;
  try {
    const fresh = mapFromScene(map.scene, map.name);
    if (fresh.width !== map.width || fresh.height !== map.height) return map;
    return { ...map, collisionGrid: fresh.collisionGrid };
  } catch {
    return map;
  }
}
