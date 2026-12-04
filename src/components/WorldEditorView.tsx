import React, { useEffect, useMemo, useRef, useState } from 'react';
import { renderWorldLayer } from '../art/gameLook';
import type { PaletteName } from '../art/looks';
import { BUILDING_VARIANTS, SCENE_LAYERS, kindsOnLayer, layerOf, type BuildingVariant, type FeatureKind, type HouseLook, type PatternMark, type SceneFeature, type SceneLayer, type Terrain } from '../art/scene';
import { WORLD_PALETTES, worldPalette } from '../art/looks';
import type { Ink } from '../art/shapes';
import { STITCH_STYLES } from '../art/stitchStyles';
import { SHEVITSA_REFERENCES } from '../art/patternReferences';
import type { PointOfInterest, SpawnPoint, VillageMap } from '../engine/types';

/** A named place or a start point, as a pin on the map. */
type Pin = { kind: 'place'; item: PointOfInterest } | { kind: 'start'; item: SpawnPoint };
const pinKey = (pin: Pin) => `${pin.kind}:${pin.item.id}`;
import { PLACEABLE_FEATURES, type WorldCommand } from '../world/commands';
import { SCENE_GENERATORS, findGenerator, type SceneParamSpec, type SceneParams } from '../world/sceneGenerators';
import { PLOT_KINDS, mergePlots, pointInPolygon } from '../world/patchworkVillage';
import type { PatchKind } from '../art/scene';
import { bakeScene, type PlacedFeature, type SceneEdit } from '../world/worldScene';
import { GlyphButton } from './Glyph';
import { KnotDivider, StitchPanel, StitchSlider } from './Stitch';

interface WorldEditorViewProps {
  map: VillageMap;
  look: PaletteName;
  /** Runs a world command; returns an error message, or null when it was applied. */
  dispatch: (command: WorldCommand, label: string) => string | null;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
}

type Tool = 'select' | 'paint' | 'place' | 'scatter' | 'brush' | 'erase' | 'landmark' | 'spawn';

const TOOLS: Array<[Tool, React.ComponentProps<typeof GlyphButton>['glyph'], string]> = [
  ['select', 'select', 'Select and move (drag a feature)'],
  ['paint', 'paint', 'Paint the ground'],
  ['place', 'place', 'Place a feature'],
  ['scatter', 'scatter', 'Scatter features with a brush (drag to sow)'],
  ['brush', 'patternBrush', 'Pattern brush: strokes and fills of motifs'],
  ['erase', 'erase', 'Cut away a feature or a landmark'],
  ['landmark', 'landmark', 'Name a place'],
  ['spawn', 'spawn', 'Add a start point'],
];

const TERRAIN_CHOICES: Array<[Terrain, string]> = [
  ['ground', 'Meadow'],
  ['road', 'Road'],
  ['water', 'Water'],
  ['bridge', 'Bridge'],
  ['dry', 'Dry ground'],
  ['wall', 'Wall'],
];

const FEATURE_SIZE: Partial<Record<FeatureKind, [number, number]>> = {
  house: [2, 2],
  well: [2, 2],
  hearth: [2, 2],
  star: [2, 2],
  pool: [2, 2],
  tree: [1, 2],
  pine: [1, 2],
  grove: [1, 2],
  sapling: [1, 2],
  field: [4, 3],
  vineyard: [4, 3],
  fence: [3, 3],
};

/** Medallion patterns a dancing ground can be grown from. */
const MEDALLION_REFS = SHEVITSA_REFERENCES.filter((r) => ['star', 'lozenge', 'rosette', 'labyrinth'].includes(r.grammar));
const TURN = Math.PI / 12;

const FEATURE_NAMES: Partial<Record<FeatureKind, string>> = {
  star: 'dancing ground',
  prop: 'bench or cross',
  wheat: 'wheat sheaf',
  rosette: 'knot rosette',
  hen: 'hens',
  duck: 'ducks',
};

const CELL = 32;

const THREAD_INKS = ['primary', 'secondary', 'accent', 'accent2', 'gold', 'dark', 'light'] as const;
const INK_NAMES: Record<Ink, string> = { primary: 'first', secondary: 'second', accent: 'third', accent2: 'fourth', gold: 'gold', dark: 'dark', light: 'light', skin: 'skin' };

/**
 * One thread of the world's palette as a swatch: click to dye it with a colour picker. The
 * change is kept when the picker closes (not on every drag); right-click puts it back.
 */
function ThreadSwatch({ ink, colour, dyed, onDye, onReset }: { ink: Ink; colour: string; dyed: boolean; onDye: (c: string) => void; onReset: () => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const ref = useRef<HTMLInputElement>(null);
  const latest = useRef({ colour, onDye });
  latest.current = { colour, onDye };
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const commit = () => {
      setDraft(null);
      if (el.value.toLowerCase() !== latest.current.colour.toLowerCase()) latest.current.onDye(el.value);
    };
    el.addEventListener('change', commit);
    return () => el.removeEventListener('change', commit);
  }, []);
  const hex = /^#[0-9a-f]{6}$/i.test(colour) ? colour : '#888888';
  return (
    <label
      className={`relative h-4 flex-1 cursor-pointer rounded-sm ${dyed ? 'ring-1 ring-ink/60' : ''}`}
      style={{ background: draft ?? hex }}
      title={`The ${INK_NAMES[ink]} thread${dyed ? ' (dyed by hand; right-click to put it back)' : ''}`}
      onContextMenu={(e) => {
        e.preventDefault();
        onReset();
      }}
    >
      <input ref={ref} type="color" value={draft ?? hex} onChange={(e) => setDraft(e.target.value)} aria-label={`Dye the ${INK_NAMES[ink]} thread`} className="absolute inset-0 h-full w-full cursor-pointer opacity-0" />
    </label>
  );
}

function describeEdit(edit: SceneEdit): string {
  switch (edit.op) {
    case 'terrain':
      return `Painted ${edit.cells.length} cell${edit.cells.length === 1 ? '' : 's'} ${edit.terrain}`;
    case 'place':
      return `Placed ${FEATURE_NAMES[edit.feature.kind] ?? edit.feature.kind} at ${edit.feature.x}, ${edit.feature.y}`;
    case 'scatter':
      return `Scattered ${edit.features.length} ${FEATURE_NAMES[edit.features[0]?.kind] ?? edit.features[0]?.kind ?? ''}`;
    case 'houseLook':
      return `Houses ${edit.look}`;
    case 'houseScale':
      return `Houses ${edit.scale}× size`;
    case 'layout':
      return edit.packing === 'packed' ? 'Packed layout' : 'Overlapping layout';
    case 'thread':
      return `Thread weight ${edit.weight}`;
    case 'stitch':
      return `Stitch: ${STITCH_STYLES.find((st) => st.id === edit.style)?.name ?? edit.style}`;
    case 'backdrop':
      return edit.quietPaths !== undefined ? (edit.quietPaths ? 'Quiet paths' : 'Busy paths') : `Backdrop ${edit.strength}`;
    case 'palette':
      return `Threads: ${WORLD_PALETTES[edit.palette]?.name ?? edit.palette}`;
    case 'threadColour':
      return edit.colour ? `Dyed the ${INK_NAMES[edit.ink]} thread ${edit.colour}` : `${INK_NAMES[edit.ink]} thread as the palette's`;
    case 'patternMark':
      return `Pattern ${edit.mark.mode} (${edit.mark.points.length} ${edit.mark.mode === 'fill' ? 'cells' : 'points'})`;
    case 'removeMany':
      return `Cut away ${edit.ids.length} thing${edit.ids.length === 1 ? '' : 's'}`;
    case 'mergePlots':
      return `Merged plots ${edit.a} and ${edit.b}`;
    case 'splitPlot':
      return `Split plot ${edit.id}`;
    case 'upright':
      return edit.upright ? `Stood ${edit.id} upright` : `Turned ${edit.id} to its road`;
    case 'houseSize':
      return edit.size ? `Sized ${edit.id} to ${edit.size.toFixed(2)}` : `Fitted ${edit.id} again`;
    case 'rotate':
      return `Turned ${edit.id} to ${Math.round((edit.angle * 180) / Math.PI)}°`;
    case 'layer':
      return `Moved ${edit.id} to ${edit.layer}`;
    case 'wellState':
      return edit.state ? `Well ${edit.state}` : 'Well as its ground decides';
    case 'move':
      return `Moved ${edit.id} to ${edit.x}, ${edit.y}`;
    case 'remove':
      return `Removed ${edit.id}`;
    case 'landmark':
      return `Named ${edit.landmark.label}`;
    case 'removeLandmark':
      return `Unnamed ${edit.id}`;
    case 'spawn':
      return `Start point ${edit.spawn.label}`;
    case 'removeSpawn':
      return `Removed start ${edit.id}`;
    case 'title':
      return `Renamed to ${edit.title}`;
    case 'plot':
      return `Plot ${edit.id} became ${edit.kind}`;
  }
}

function Chip({ on, onClick, children, className = '' }: { on: boolean; onClick: () => void; children: React.ReactNode; className?: string }) {
  return (
    <button type="button" aria-pressed={on} onClick={onClick} className={`glyph-button rounded-sm px-1.5 py-0.5 ${on ? 'glyph-on' : ''} ${className}`}>
      {children}
    </button>
  );
}

/** Which layer the tool is working on, at the start of the tool's options. */
function LayerBadge({ layer, erase }: { layer: SceneLayer; erase: boolean }) {
  const name = SCENE_LAYERS.find((l) => l.id === layer)?.name ?? layer;
  return (
    <span className="layer-active rounded-sm border-l-[3px] px-1.5 py-0.5 font-semibold">
      {erase && layer === 'ground' ? 'All open layers' : name}
    </span>
  );
}

function slug(text: string) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

export default function WorldEditorView({ map, look, dispatch, canUndo, canRedo, onUndo, onRedo }: WorldEditorViewProps) {
  const scene = map.scene;
  const baked = useMemo(() => (scene ? bakeScene(scene) : null), [scene]);
  // Layers, as in a tile map: one to work on, and any number hidden or locked.
  const [activeLayer, setActiveLayer] = useState<SceneLayer>('buildings');
  const [hidden, setHidden] = useState<ReadonlySet<SceneLayer>>(new Set());
  const [locked, setLocked] = useState<ReadonlySet<SceneLayer>>(new Set());
  const world = useMemo(() => renderWorldLayer(map, look, undefined, hidden), [map, look, hidden]);
  const generator = scene ? findGenerator(scene.recipe.generator) : undefined;

  const [tool, setTool] = useState<Tool>('select');
  const [terrain, setTerrain] = useState<Terrain>('road');
  const [plotKind, setPlotKind] = useState<PatchKind>('garden');
  const [brush, setBrush] = useState(1);
  const [featureKind, setFeatureKind] = useState<FeatureKind>('house');
  // Which building a house is ('' is the folk house; 'mixed' scatters a bit of everything).
  const [variant, setVariant] = useState<BuildingVariant | '' | 'mixed'>('');
  // In a patchwork: paint a plot's kind, merge two plots, or split one.
  const [plotMode, setPlotMode] = useState<'kind' | 'merge' | 'split'>('kind');
  const [mergeFrom, setMergeFrom] = useState<number | null>(null);
  // Placed houses: drawn or stitched, or as the world's houses are ('').
  const [placeLook, setPlaceLook] = useState<HouseLook | ''>('');
  // The pattern brush: a stroke along the drag, a fill of the cells painted, or a whole plot.
  const [brushMode, setBrushMode] = useState<'stroke' | 'fill' | 'plot'>('stroke');
  const [brushRef, setBrushRef] = useState('');
  const [brushSize, setBrushSize] = useState(1);
  const [brushSpacing, setBrushSpacing] = useState(1.25);
  const [patternRef, setPatternRef] = useState<string>('');
  const [patternSize, setPatternSize] = useState(3);
  const [scatterCount, setScatterCount] = useState(4);
  const [showWalk, setShowWalk] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedPin, setSelectedPin] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingPlace, setPendingPlace] = useState<{ kind: 'landmark' | 'spawn'; x: number; y: number } | null>(null);
  const [pendingLabel, setPendingLabel] = useState('');
  const [newGenerator, setNewGenerator] = useState(SCENE_GENERATORS[0].id);
  // Inline confirmations (pop-up dialogs can be blocked inside the app's browser).
  const [confirming, setConfirming] = useState<'new' | 'clear' | null>(null);
  const [titleDraft, setTitleDraft] = useState(map.name);
  useEffect(() => setTitleDraft(map.name), [map.name]);

  const pins = useMemo<Pin[]>(
    () => [
      ...(map.pointsOfInterest ?? []).map((item) => ({ kind: 'place' as const, item })),
      ...map.spawnPoints.map((item) => ({ kind: 'start' as const, item })),
    ],
    [map.pointsOfInterest, map.spawnPoints],
  );
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const view = useRef({ zoom: 1, x: 0, y: 0, fitted: '' });
  const drag = useRef<
    | { mode: 'pan'; sx: number; sy: number; vx: number; vy: number }
    | { mode: 'paint'; cells: Map<number, [number, number]> }
    | { mode: 'move'; feature: SceneFeature; start: [number, number]; at: [number, number] }
    | { mode: 'movePin'; pin: Pin; start: [number, number]; at: [number, number] }
    | { mode: 'scatter'; features: PlacedFeature[]; last: [number, number] }
    | { mode: 'erase'; ids: Set<string> }
    | { mode: 'stroke'; points: Array<[number, number]> }
    | { mode: 'fill'; cells: Map<number, [number, number]> }
    | null
  >(null);
  const hover = useRef<[number, number] | null>(null);

  // Over the map, a pinch (ctrl+wheel) or scroll belongs to the map: stop the page from
  // zooming or scrolling. React's wheel handlers are passive and cannot do this.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const hold = (event: WheelEvent) => event.preventDefault();
    canvas.addEventListener('wheel', hold, { passive: false });
    return () => canvas.removeEventListener('wheel', hold);
  }, []);
  const [frame, setFrame] = useState(0);
  const redraw = () => setFrame((f) => f + 1);

  const run = (command: WorldCommand, label: string) => {
    const error = dispatch(command, label);
    setNotice(error);
    return error === null;
  };
  const edit = (e: SceneEdit, label: string) => run({ type: 'scene.edit', edit: e }, label);

  // Only what can be seen and is not locked can be picked; the layer being worked on first.
  const featureAt = (x: number, y: number): SceneFeature | undefined => {
    if (!baked) return undefined;
    const open = baked.model.features.filter((f) => {
      const layer = layerOf(f);
      return !hidden.has(layer) && !locked.has(layer) && x >= f.x && x < f.x + f.w && y >= f.y && y < f.y + f.h;
    });
    const rank = (f: SceneFeature) => (layerOf(f) === activeLayer ? 2 : 0) + (f.id?.startsWith('amb-') ? 0 : 1);
    return open.reduce<SceneFeature | undefined>((best, f) => (!best || rank(f) >= rank(best) ? f : best), undefined);
  };
  const layerKinds = kindsOnLayer(activeLayer, PLACEABLE_FEATURES);
  const sizeOf = (kind: FeatureKind, v: BuildingVariant | '' | 'mixed' = variant): [number, number] =>
    kind === 'star' ? [patternSize, patternSize] : kind === 'house' && v && v !== 'mixed' ? BUILDING_VARIANTS.find((b) => b.id === v)!.size : FEATURE_SIZE[kind] ?? [1, 1];
  /** The building to place next: the chosen one, or any ordinary one when mixing. */
  const nextVariant = (): BuildingVariant | '' => {
    if (variant !== 'mixed') return variant;
    const pool: Array<BuildingVariant | ''> = ['', '', 'cottage', 'cottage', 'long', 'tall', 'tall', 'barn'];
    return pool[Math.floor(Math.random() * pool.length)];
  };
  // What an erase stroke reaches: the active layer, or every open layer when on the ground.
  const erasable = (f: SceneFeature) => {
    const layer = layerOf(f);
    return !hidden.has(layer) && !locked.has(layer) && (activeLayer === 'ground' || layer === activeLayer);
  };
  const eraseAround = (ids: Set<string>, [cx, cy]: [number, number]) => {
    const r = brush - 1;
    // Pattern marks are on the patterns layer: any of their points under the brush.
    if (!hidden.has('patterns') && !locked.has('patterns') && (activeLayer === 'ground' || activeLayer === 'patterns')) {
      for (const m of baked?.model.patternMarks ?? []) {
        if (m.points.some(([x, y]) => Math.abs(x - (cx + 0.5)) <= r + 0.6 && Math.abs(y - (cy + 0.5)) <= r + 0.6)) ids.add(m.id);
      }
    }
    for (const f of baked?.model.features ?? []) {
      if (!f.id || !erasable(f)) continue;
      if (f.x <= cx + r && f.x + f.w - 1 >= cx - r && f.y <= cy + r && f.y + f.h - 1 >= cy - r) ids.add(f.id);
    }
  };
  const pickLayer = (layer: SceneLayer) => {
    setActiveLayer(layer);
    if (layer === 'ground') {
      if (tool === 'place' || tool === 'scatter') setTool('paint');
      return;
    }
    const kinds = kindsOnLayer(layer, PLACEABLE_FEATURES);
    if (!kinds.includes(featureKind) && kinds[0]) setFeatureKind(kinds[0]);
    if (tool === 'paint') setTool('place');
  };
  const pickTool = (id: Tool) => {
    setTool(id);
    if (id === 'paint') setActiveLayer('ground');
    else if (id === 'brush') setActiveLayer('patterns');
    else if ((id === 'place' || id === 'scatter') && activeLayer === 'ground') pickLayer('plantings');
  };
  const placed = (kind: FeatureKind, x: number, y: number, id: string, angle?: number, v: BuildingVariant | '' = kind === 'house' ? nextVariant() : ''): PlacedFeature => {
    const [w, h] = sizeOf(kind, v);
    return { id, kind, x, y, w, h, ...(kind === 'star' && patternRef ? { ref: patternRef } : {}), ...(angle ? { angle } : {}), ...(v ? { variant: v } : {}), ...(kind === 'house' && placeLook ? { look: placeLook } : {}) };
  };
  /** Sows a handful of the chosen kind round a cell, on cells nothing of the layer holds. */
  const sow = (into: PlacedFeature[], [cx, cy]: [number, number]) => {
    const r = brush + 1;
    const taken = new Set<number>();
    const mark = (f: { x: number; y: number; w: number; h: number }) => {
      for (let i = f.x; i < f.x + f.w; i++) for (let j = f.y; j < f.y + f.h; j++) taken.add(i * 100003 + j);
    };
    for (const f of baked?.model.features ?? []) if (layerOf(f) === activeLayer && !f.id?.startsWith('amb-')) mark(f);
    into.forEach(mark);
    const used = new Set([...(baked?.model.features ?? []).map((f) => f.id), ...into.map((f) => f.id)]);
    // Patterns are never strewn like stickers: they go down on a regular half-drop lattice,
    // anchored to the cloth so strokes line up, square and all one size.
    const lattice = featureKind === 'star' || featureKind === 'rosette';
    const latticeSpots: Array<[number, number]> = [];
    if (lattice) {
      const [lw] = sizeOf(featureKind);
      const sp = lw + 1;
      const reach = Math.max(r, sp * 1.5);
      for (let col = Math.floor((cx - reach) / sp); col <= Math.ceil((cx + reach) / sp); col++) {
        const drop = col % 2 ? Math.floor(sp / 2) : 0;
        for (let row = Math.floor((cy - reach) / sp) - 1; row <= Math.ceil((cy + reach) / sp); row++) {
          const x = col * sp;
          const y = row * sp + drop;
          if (Math.hypot(x + lw / 2 - cx, y + lw / 2 - cy) <= reach) latticeSpots.push([x, y]);
        }
      }
    }
    const tries = lattice ? latticeSpots.length : scatterCount * 8;
    for (let k = 0, made = 0; k < tries && (lattice || made < scatterCount); k++) {
      const v = featureKind === 'house' ? nextVariant() : '';
      const [w, h] = sizeOf(featureKind, v);
      let x: number;
      let y: number;
      if (lattice) [x, y] = latticeSpots[k];
      else {
        const a = Math.random() * Math.PI * 2;
        const d = Math.sqrt(Math.random()) * r;
        x = Math.round(cx + Math.cos(a) * d - w / 2);
        y = Math.round(cy + Math.sin(a) * d - h / 2);
      }
      if (!inside([x, y]) || !inside([x + w - 1, y + h - 1])) continue;
      let free = true;
      // Nothing is sown on water or walls, and nothing standing (a house, a tree) on a road.
      const flat = ['field', 'vineyard', 'star', 'rosette', 'flowers'].includes(featureKind);
      for (let i = x; i < x + w && free; i++) {
        for (let j = y; j < y + h; j++) {
          const t = baked?.model.terrain[i]?.[j];
          // (A patchwork's plots are not walked, so there only water and streets are kept clear.)
          if (taken.has(i * 100003 + j) || t === 'water' || t === 'bridge' || (t === 'wall' && !baked?.model.patches) || (!flat && t === 'road')) free = false;
        }
      }
      if (!free) continue;
      let id = uniqueId(`my-${featureKind}`);
      for (let n = 1; used.has(id); n++) id = `${uniqueId(`my-${featureKind}`)}-${n}`;
      used.add(id);
      // Houses lean a little, Chagall-wise; flat things may lie any way round.
      const angle = featureKind === 'house' ? (Math.random() - 0.5) * 0.4 : ['field', 'vineyard'].includes(featureKind) ? (Math.random() - 0.5) * 0.8 : 0;
      const f = placed(featureKind, x, y, id, angle, v);
      into.push(f);
      mark(f);
      made++;
    }
  };
  const turn = (f: SceneFeature, angle: number) => {
    if (!f.id) return;
    const a = Math.abs(angle) < 1e-6 ? 0 : Math.atan2(Math.sin(angle), Math.cos(angle));
    edit({ op: 'rotate', id: f.id, angle: a }, `Turn ${f.kind}`);
  };
  const selected = baked?.model.features.find((f) => f.id === selectedId);

  // Fit the world to the canvas when a different world (or size) arrives.
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const fit = () => {
      const key = `${map.width}x${map.height}`;
      const canvas = canvasRef.current!;
      const ratio = window.devicePixelRatio || 1;
      canvas.width = Math.round(wrap.clientWidth * ratio);
      canvas.height = Math.round(wrap.clientHeight * ratio);
      canvas.style.width = `${wrap.clientWidth}px`;
      canvas.style.height = `${wrap.clientHeight}px`;
      if (view.current.fitted !== key) {
        const zoom = Math.min(wrap.clientWidth / (map.width * CELL), wrap.clientHeight / (map.height * CELL)) * 0.96;
        view.current = { zoom, x: (wrap.clientWidth - map.width * CELL * zoom) / 2, y: (wrap.clientHeight - map.height * CELL * zoom) / 2, fitted: key };
      }
      redraw();
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(wrap);
    return () => observer.disconnect();
  }, [map.width, map.height]);

  // Draw the world, then the overlays and whatever is being done.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d')!;
    const ratio = window.devicePixelRatio || 1;
    const { zoom, x: ox, y: oy } = view.current;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(ratio * zoom, 0, 0, ratio * zoom, ratio * ox, ratio * oy);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(world, 0, 0);
    const lineW = 1 / zoom;
    if (showWalk) {
      ctx.fillStyle = 'rgba(170, 30, 20, 0.22)';
      for (let x = 0; x < map.width; x++) for (let y = 0; y < map.height; y++) if (map.collisionGrid[x]?.[y]) ctx.fillRect(x * CELL, y * CELL, CELL, CELL);
    }
    // Named places: pins with their names, the same size on screen at any zoom, so they can be
    // found and dragged. The one being dragged is drawn where it will land.
    ctx.lineWidth = 1.5 * lineW;
    const dragging = drag.current?.mode === 'movePin' ? drag.current : null;
    ctx.font = `${11 * lineW}px system-ui, sans-serif`;
    ctx.textBaseline = 'middle';
    // Places are red rounds; start points (where people begin) are blue diamonds.
    for (const pin of pins) {
      const key = pinKey(pin);
      const [px, py] = dragging && pinKey(dragging.pin) === key ? dragging.at : [pin.item.x, pin.item.y];
      const cx = px * CELL + CELL / 2;
      const cy = py * CELL + CELL / 2;
      const chosen = key === selectedPin || (dragging && pinKey(dragging.pin) === key);
      const r = (chosen ? 7 : 5.5) * lineW;
      const start = pin.kind === 'start';
      ctx.setLineDash([]);
      ctx.fillStyle = start ? (chosen ? 'rgba(30, 70, 170, 1)' : 'rgba(25, 60, 140, 0.92)') : chosen ? 'rgba(170, 25, 20, 1)' : 'rgba(150, 20, 20, 0.92)';
      ctx.strokeStyle = 'rgba(255, 250, 240, 0.95)';
      ctx.beginPath();
      if (start) {
        ctx.moveTo(cx, cy - r * 1.15);
        ctx.lineTo(cx + r * 1.15, cy);
        ctx.lineTo(cx, cy + r * 1.15);
        ctx.lineTo(cx - r * 1.15, cy);
        ctx.closePath();
      } else {
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
      }
      ctx.fill();
      ctx.stroke();
      const text = start ? `Start: ${pin.item.label}` : pin.item.label;
      const tw = ctx.measureText(text).width;
      const lx = cx + r + 3 * lineW;
      ctx.fillStyle = 'rgba(250, 245, 232, 0.85)';
      ctx.fillRect(lx - 2 * lineW, cy - 7 * lineW, tw + 4 * lineW, 14 * lineW);
      ctx.fillStyle = chosen ? (start ? 'rgba(30, 70, 170, 1)' : 'rgba(150, 20, 20, 1)') : 'rgba(40, 30, 25, 0.95)';
      ctx.fillText(text, lx, cy);
    }
    ctx.setLineDash([5 * lineW, 3 * lineW]);
    if (selected) {
      ctx.strokeStyle = 'rgba(160, 20, 20, 1)';
      ctx.lineWidth = 2 * lineW;
      ctx.strokeRect(selected.x * CELL, selected.y * CELL, selected.w * CELL, selected.h * CELL);
    }
    const d = drag.current;
    if (d?.mode === 'paint') {
      ctx.fillStyle = 'rgba(40, 90, 160, 0.35)';
      for (const [x, y] of d.cells.values()) ctx.fillRect(x * CELL, y * CELL, CELL, CELL);
    } else if (d?.mode === 'move') {
      ctx.strokeStyle = 'rgba(160, 20, 20, 1)';
      ctx.strokeRect(d.at[0] * CELL, d.at[1] * CELL, d.feature.w * CELL, d.feature.h * CELL);
    } else if (d?.mode === 'scatter') {
      ctx.fillStyle = 'rgba(40, 110, 60, 0.35)';
      for (const f of d.features) ctx.fillRect(f.x * CELL, f.y * CELL, f.w * CELL, f.h * CELL);
    } else if (d?.mode === 'stroke' && d.points.length > 1) {
      ctx.strokeStyle = 'rgba(40, 110, 60, 0.8)';
      ctx.lineWidth = Math.max(2 * lineW, brushSize * CELL * 0.5);
      ctx.lineCap = 'round';
      ctx.beginPath();
      d.points.forEach(([px, py], k) => (k ? ctx.lineTo(px * CELL, py * CELL) : ctx.moveTo(px * CELL, py * CELL)));
      ctx.stroke();
      ctx.lineWidth = lineW;
    } else if (d?.mode === 'fill') {
      ctx.fillStyle = 'rgba(40, 110, 60, 0.3)';
      for (const [x, y] of d.cells.values()) ctx.fillRect(x * CELL, y * CELL, CELL, CELL);
    } else if (d?.mode === 'erase') {
      ctx.fillStyle = 'rgba(170, 30, 20, 0.35)';
      for (const f of baked?.model.features ?? []) if (f.id && d.ids.has(f.id)) ctx.fillRect(f.x * CELL, f.y * CELL, f.w * CELL, f.h * CELL);
    }
    // The plot a merge starts from.
    const from = mergeFrom !== null ? baked?.model.patches?.find((p) => p.id === mergeFrom) : undefined;
    if (from && tool === 'paint') {
      ctx.fillStyle = 'rgba(40, 90, 160, 0.25)';
      ctx.beginPath();
      from.points.forEach(([px, py], k) => (k ? ctx.lineTo(px * CELL, py * CELL) : ctx.moveTo(px * CELL, py * CELL)));
      ctx.closePath();
      ctx.fill();
    }
    const h = hover.current;
    if (h && !d) {
      ctx.strokeStyle = 'rgba(30, 30, 30, 0.7)';
      ctx.lineWidth = 1.2 * lineW;
      const hovered = tool === 'paint' || (tool === 'brush' && brushMode === 'plot') ? baked?.model.patches?.find((p) => pointInPolygon([h[0] + 0.5, h[1] + 0.5], p.points)) : undefined;
      if (hovered) {
        ctx.lineWidth = 2.4 * lineW;
        ctx.beginPath();
        hovered.points.forEach(([px, py], k) => (k ? ctx.lineTo(px * CELL, py * CELL) : ctx.moveTo(px * CELL, py * CELL)));
        ctx.closePath();
        ctx.stroke();
      } else if (tool === 'paint' || tool === 'erase' || (tool === 'brush' && brushMode === 'fill')) {
        const r = brush - 1;
        ctx.strokeRect((h[0] - r) * CELL, (h[1] - r) * CELL, (2 * r + 1) * CELL, (2 * r + 1) * CELL);
      } else if (tool === 'place') {
        const [w, hh] = sizeOf(featureKind);
        ctx.strokeRect(h[0] * CELL, h[1] * CELL, w * CELL, hh * CELL);
      } else if (tool === 'brush') {
        ctx.beginPath();
        ctx.arc((h[0] + 0.5) * CELL, (h[1] + 0.5) * CELL, (brushSize * CELL) / 2, 0, Math.PI * 2);
        ctx.stroke();
      } else if (tool === 'scatter') {
        ctx.beginPath();
        ctx.arc((h[0] + 0.5) * CELL, (h[1] + 0.5) * CELL, (brush + 1) * CELL, 0, Math.PI * 2);
        ctx.stroke();
      } else {
        ctx.strokeRect(h[0] * CELL, h[1] * CELL, CELL, CELL);
      }
    }
    ctx.setLineDash([]);
  }, [frame, world, map, showWalk, selected, selectedPin, pins, tool, brush, featureKind, patternSize, variant, mergeFrom, brushMode, brushSize]);

  const cellAt = (event: React.PointerEvent): [number, number] => {
    const rect = canvasRef.current!.getBoundingClientRect();
    const { zoom, x, y } = view.current;
    return [Math.floor((event.clientX - rect.left - x) / (zoom * CELL)), Math.floor((event.clientY - rect.top - y) / (zoom * CELL))];
  };
  const inside = ([x, y]: [number, number]) => x >= 0 && y >= 0 && x < map.width && y < map.height;
  const pointAt = (event: React.PointerEvent): [number, number] => {
    const rect = canvasRef.current!.getBoundingClientRect();
    const { zoom, x, y } = view.current;
    return [(event.clientX - rect.left - x) / (zoom * CELL), (event.clientY - rect.top - y) / (zoom * CELL)];
  };
  /** The named place whose pin or name is under the pointer (in screen pixels, so small worlds work too). */
  const pinAt = (event: React.PointerEvent | React.MouseEvent): Pin | undefined => {
    const rect = canvasRef.current!.getBoundingClientRect();
    const { zoom, x, y } = view.current;
    const mx = event.clientX - rect.left;
    const my = event.clientY - rect.top;
    const ctx = canvasRef.current!.getContext('2d')!;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.font = '11px system-ui, sans-serif';
    let best: Pin | undefined;
    let bestD = Infinity;
    for (const pin of pins) {
      const p = pin.item;
      const cx = x + (p.x + 0.5) * CELL * zoom;
      const cy = y + (p.y + 0.5) * CELL * zoom;
      const d = Math.hypot(mx - cx, my - cy);
      const text = pin.kind === 'start' ? `Start: ${p.label}` : p.label;
      const onLabel = mx >= cx + 6 && mx <= cx + 12 + ctx.measureText(text).width && Math.abs(my - cy) <= 8;
      if ((d <= 10 || onLabel) && d < bestD) {
        best = pin;
        bestD = d;
      }
    }
    ctx.restore();
    return best;
  };
  /** Centres the view on a cell and zooms in, so a place can be found on a large map. */
  const frameCell = (cx: number, cy: number) => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const fit = Math.min(wrap.clientWidth / (map.width * CELL), wrap.clientHeight / (map.height * CELL));
    const zoom = Math.max(view.current.zoom, Math.min(4, fit * 4));
    view.current = { ...view.current, zoom, x: wrap.clientWidth / 2 - (cx + 0.5) * CELL * zoom, y: wrap.clientHeight / 2 - (cy + 0.5) * CELL * zoom };
    redraw();
  };
  const selectPin = (pin: Pin, frame = false) => {
    setSelectedPin(pinKey(pin));
    setSelectedId(null);
    if (frame) frameCell(pin.item.x, pin.item.y);
    redraw();
  };
  const onDoubleClick = (event: React.MouseEvent) => {
    const pin = pinAt(event);
    if (pin) return selectPin(pin, true);
    const rect = canvasRef.current!.getBoundingClientRect();
    const { zoom, x, y } = view.current;
    const f = featureAt(Math.floor((event.clientX - rect.left - x) / (zoom * CELL)), Math.floor((event.clientY - rect.top - y) / (zoom * CELL)));
    if (f) frameCell(f.x + (f.w - 1) / 2, f.y + (f.h - 1) / 2);
  };
  const chosenPin = pins.find((pin) => pinKey(pin) === selectedPin);

  const markId = () => {
    const used = new Set((baked?.model.patternMarks ?? []).map((m) => m.id));
    let n = (baked?.model.patternMarks?.length ?? 0) + 1;
    while (used.has(`my-pattern-${n}`)) n++;
    return `my-pattern-${n}`;
  };
  const layMark = (mode: PatternMark['mode'], points: Array<[number, number]>) => {
    if (points.length === 0) return;
    const round = (v: number) => Math.round(v * 100) / 100;
    edit(
      { op: 'patternMark', mark: { id: markId(), mode, points: points.slice(0, 4000).map(([x, y]) => [round(x), round(y)]), size: brushSize, spacing: brushSpacing, ...(brushRef ? { ref: brushRef } : {}) } },
      `Pattern ${mode}`,
    );
  };

  const addBrush = (cells: Map<number, [number, number]>, [cx, cy]: [number, number]) => {
    const r = brush - 1;
    for (let x = cx - r; x <= cx + r; x++) for (let y = cy - r; y <= cy + r; y++) if (inside([x, y])) cells.set(x * 100003 + y, [x, y]);
  };

  const uniqueId = (base: string) => {
    const used = new Set([...(baked?.model.features ?? []).map((f) => f.id), ...(scene?.edits ?? []).flatMap((e) => (e.op === 'place' ? [e.feature.id] : []))]);
    let n = 1;
    while (used.has(`${base}-${n}`)) n++;
    return `${base}-${n}`;
  };

  const onPointerDown = (event: React.PointerEvent) => {
    canvasRef.current!.setPointerCapture(event.pointerId);
    const cell = cellAt(event);
    const panning = event.button === 1 || event.button === 2 || event.altKey || event.shiftKey;
    // A tile map becomes a place on the first edit, as one undo step of its own.
    if (!panning && !scene && tool !== 'select') {
      if (!run({ type: 'scene.fromTiles' }, 'Edit as a place')) return;
      setNotice('This world is now a place you can edit. Do that again to make your first change.');
      return;
    }
    if (panning) {
      drag.current = { mode: 'pan', sx: event.clientX, sy: event.clientY, vx: view.current.x, vy: view.current.y };
      return;
    }
    if (!inside(cell)) return;
    const [x, y] = cell;
    const plots = baked?.model.patches;
    if (tool === 'paint' && plots) {
      // A patchwork village is painted plot by plot: the plot under the pointer takes the kind.
      const pt: [number, number] = [(event.clientX - canvasRef.current!.getBoundingClientRect().left - view.current.x) / (view.current.zoom * CELL), (event.clientY - canvasRef.current!.getBoundingClientRect().top - view.current.y) / (view.current.zoom * CELL)];
      const plot = plots.find((p) => pointInPolygon(pt, p.points));
      if (plot?.id === undefined) {
        setMergeFrom(null);
      } else if (plotMode === 'kind') {
        if (plot.kind !== plotKind) edit({ op: 'plot', id: plot.id, kind: plotKind }, `Plot becomes ${plotKind}`);
      } else if (plotMode === 'split') {
        edit({ op: 'splitPlot', id: plot.id, x: pt[0], y: pt[1] }, 'Split plot');
      } else if (mergeFrom === null || mergeFrom === plot.id) {
        setMergeFrom(mergeFrom === plot.id ? null : plot.id);
      } else {
        const first = plots.find((p) => p.id === mergeFrom);
        if (first && mergePlots(first, plot)) edit({ op: 'mergePlots', a: mergeFrom, b: plot.id }, 'Merge plots');
        else setNotice('Those two plots do not share a whole side. Pick one right next to it.');
        setMergeFrom(null);
      }
      redraw();
      return;
    }
    if (tool === 'paint') {
      const cells = new Map<number, [number, number]>();
      addBrush(cells, cell);
      drag.current = { mode: 'paint', cells };
    } else if (tool === 'select') {
      // Pins (named places and start points) are on top of everything: pick them first.
      const pin = pinAt(event);
      if (pin) {
        selectPin(pin);
        drag.current = { mode: 'movePin', pin, start: cell, at: [pin.item.x, pin.item.y] };
        return;
      }
      setSelectedPin(null);
      const f = featureAt(x, y);
      setSelectedId(f?.id ?? null);
      if (f) drag.current = { mode: 'move', feature: f, start: cell, at: [f.x, f.y] };
      else drag.current = { mode: 'pan', sx: event.clientX, sy: event.clientY, vx: view.current.x, vy: view.current.y };
    } else if (tool === 'place') {
      if (locked.has(activeLayer)) return void setNotice(`The ${activeLayer} layer is locked.`);
      const id = uniqueId(`my-${featureKind}`);
      if (edit({ op: 'place', feature: placed(featureKind, x, y, id) }, `Place ${featureKind}`)) setSelectedId(id);
    } else if (tool === 'scatter') {
      if (locked.has(activeLayer)) return void setNotice(`The ${activeLayer} layer is locked.`);
      const features: PlacedFeature[] = [];
      sow(features, cell);
      drag.current = { mode: 'scatter', features, last: cell };
    } else if (tool === 'brush') {
      if (locked.has('patterns')) return void setNotice('The patterns layer is locked.');
      if (brushMode === 'stroke') drag.current = { mode: 'stroke', points: [pointAt(event)] };
      else if (brushMode === 'fill') {
        const cells = new Map<number, [number, number]>();
        addBrush(cells, cell);
        drag.current = { mode: 'fill', cells };
      } else {
        // A whole plot of a patchwork filled with the pattern.
        const plot = baked?.model.patches?.find((p) => pointInPolygon(pointAt(event), p.points));
        if (!plot) return void setNotice('Click inside a plot to fill it.');
        const xs = plot.points.map((q) => q[0]);
        const ys = plot.points.map((q) => q[1]);
        const cells: Array<[number, number]> = [];
        for (let cx = Math.floor(Math.min(...xs)); cx <= Math.max(...xs); cx++) for (let cy = Math.floor(Math.min(...ys)); cy <= Math.max(...ys); cy++) if (pointInPolygon([cx + 0.5, cy + 0.5], plot.points)) cells.push([cx, cy]);
        layMark('fill', cells);
      }
    } else if (tool === 'erase') {
      const poi = (map.pointsOfInterest ?? []).find((p) => p.x === x && p.y === y);
      const spawn = map.spawnPoints.find((s) => s.x === x && s.y === y);
      if (poi) edit({ op: 'removeLandmark', id: poi.id }, `Unname ${poi.label}`);
      else if (spawn) edit({ op: 'removeSpawn', id: spawn.id }, `Remove start ${spawn.label}`);
      else {
        // An erase brush: drag over things to cut them all away in one step.
        const ids = new Set<string>();
        eraseAround(ids, cell);
        drag.current = { mode: 'erase', ids };
      }
    } else {
      setPendingPlace({ kind: tool, x, y });
      setPendingLabel('');
    }
    redraw();
  };

  const onPointerMove = (event: React.PointerEvent) => {
    const cell = cellAt(event);
    hover.current = inside(cell) ? cell : null;
    const d = drag.current;
    if (d?.mode === 'pan') {
      view.current.x = d.vx + event.clientX - d.sx;
      view.current.y = d.vy + event.clientY - d.sy;
    } else if (d?.mode === 'paint' && inside(cell)) {
      addBrush(d.cells, cell);
    } else if (d?.mode === 'move') {
      d.at = [d.feature.x + cell[0] - d.start[0], d.feature.y + cell[1] - d.start[1]];
    } else if (d?.mode === 'movePin') {
      const nx = Math.max(0, Math.min(map.width - 1, d.pin.item.x + cell[0] - d.start[0]));
      const ny = Math.max(0, Math.min(map.height - 1, d.pin.item.y + cell[1] - d.start[1]));
      d.at = [nx, ny];
    } else if (d?.mode === 'erase' && inside(cell)) {
      eraseAround(d.ids, cell);
    } else if (d?.mode === 'stroke') {
      const p = pointAt(event);
      const last = d.points[d.points.length - 1];
      if (Math.hypot(p[0] - last[0], p[1] - last[1]) >= 0.4) d.points.push(p);
    } else if (d?.mode === 'fill' && inside(cell)) {
      addBrush(d.cells, cell);
    } else if (d?.mode === 'scatter' && inside(cell) && Math.hypot(cell[0] - d.last[0], cell[1] - d.last[1]) >= brush + 1) {
      sow(d.features, cell);
      d.last = cell;
    }
    redraw();
  };

  const onPointerUp = () => {
    const d = drag.current;
    drag.current = null;
    if (d?.mode === 'paint' && d.cells.size > 0) {
      edit({ op: 'terrain', cells: [...d.cells.values()], terrain }, `Paint ${terrain}`);
    } else if (d?.mode === 'scatter' && d.features.length > 0) {
      edit({ op: 'scatter', features: d.features }, `Scatter ${featureKind}`);
    } else if (d?.mode === 'stroke') {
      layMark('stroke', d.points);
    } else if (d?.mode === 'fill' && d.cells.size > 0) {
      layMark('fill', [...d.cells.values()]);
    } else if (d?.mode === 'erase' && d.ids.size > 0) {
      const ids = [...d.ids];
      if (ids.length === 1) edit({ op: 'remove', id: ids[0] }, 'Cut away');
      else edit({ op: 'removeMany', ids }, `Cut away ${ids.length}`);
      if (selectedId && d.ids.has(selectedId)) setSelectedId(null);
    } else if (d?.mode === 'movePin' && (d.at[0] !== d.pin.item.x || d.at[1] !== d.pin.item.y)) {
      const [nx, ny] = d.at;
      if (d.pin.kind === 'place') edit({ op: 'landmark', landmark: { ...d.pin.item, x: nx, y: ny } }, `Move ${d.pin.item.label}`);
      else edit({ op: 'spawn', spawn: { ...d.pin.item, x: nx, y: ny } }, `Move start ${d.pin.item.label}`);
    } else if (d?.mode === 'move' && d.feature.id && (d.at[0] !== d.feature.x || d.at[1] !== d.feature.y)) {
      edit({ op: 'move', id: d.feature.id, x: d.at[0], y: d.at[1] }, `Move ${d.feature.kind}`);
    }
    redraw();
  };

  // [ and ] turn the selected feature, as in a drawing program.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!selected || (event.target as HTMLElement)?.closest('input, textarea, select')) return;
      if (event.key === '[' || event.key === ']') {
        event.preventDefault();
        turn(selected, (selected.angle ?? 0) + (event.key === ']' ? TURN : -TURN));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const onWheel = (event: React.WheelEvent) => {
    // A trackpad's two-finger drag pans; a pinch (sent with ctrl) or a mouse wheel zooms.
    const mouseWheel = event.deltaMode !== 0 || (event.deltaX === 0 && Number.isInteger(event.deltaY) && Math.abs(event.deltaY) >= 40);
    if (!event.ctrlKey && !mouseWheel) {
      view.current.x -= event.deltaX;
      view.current.y -= event.deltaY;
      redraw();
      return;
    }
    const rect = canvasRef.current!.getBoundingClientRect();
    const mx = event.clientX - rect.left;
    const my = event.clientY - rect.top;
    const v = view.current;
    const zoom = Math.max(0.15, Math.min(4, v.zoom * Math.exp(-event.deltaY * 0.0015)));
    v.x = mx - ((mx - v.x) * zoom) / v.zoom;
    v.y = my - ((my - v.y) * zoom) / v.zoom;
    v.zoom = zoom;
    redraw();
  };

  const commitPending = () => {
    if (!pendingPlace) return;
    const label = pendingLabel.trim() || (pendingPlace.kind === 'landmark' ? 'A named place' : 'A start point');
    if (pendingPlace.kind === 'landmark') {
      const tag = label
        .split(/[^A-Za-z0-9]+/)
        .filter(Boolean)
        .map((w) => w[0].toUpperCase() + w.slice(1))
        .join('');
      edit({ op: 'landmark', landmark: { id: `poi-${slug(label) || 'place'}`, tag: tag || 'Place', label, x: pendingPlace.x, y: pendingPlace.y } }, `Name ${label}`);
    } else {
      edit({ op: 'spawn', spawn: { id: `spawn-${slug(label) || 'start'}`, label, x: pendingPlace.x, y: pendingPlace.y } }, `Start point ${label}`);
    }
    setPendingPlace(null);
  };

  const setParam = (spec: SceneParamSpec, value: SceneParams[string]) =>
    run({ type: 'scene.setRecipe', params: { [spec.key]: value } }, `${spec.label}: ${value}`);

  const skipped = new Map((baked?.skipped ?? []).map((s) => [s.index, s.reason]));

  return (
    <div className="flex h-full min-h-0 gap-2 p-2 text-ink">
      {/* Left: the recipe */}
      <StitchPanel className="flex w-56 shrink-0 flex-col gap-2 overflow-y-auto p-3 text-xs">
        <div className="font-display text-sm">World</div>
        {scene ? (
          <>
            <label className="flex flex-col gap-0.5">
              <span className="stitch-muted text-[10px]">Name</span>
              <input
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={() => titleDraft.trim() && titleDraft !== map.name && edit({ op: 'title', title: titleDraft.trim() }, 'Rename world')}
                onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                className="rounded-sm border border-borderFolk bg-transparent px-1.5 py-1"
              />
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="stitch-muted text-[10px]">Made by</span>
              <select
                value={scene.base ? 'tiles' : scene.recipe.generator}
                disabled={Boolean(scene.base)}
                onChange={(e) => run({ type: 'scene.setRecipe', generator: e.target.value }, `Generator: ${e.target.value}`)}
                className="rounded-sm border border-borderFolk bg-transparent px-1 py-1"
              >
                {scene.base && <option value="tiles">A tile map, frozen as it was</option>}
                {SCENE_GENERATORS.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
              <span className="stitch-muted text-[10px] leading-snug">{scene.base ? 'This world came from a tile map, so it has no recipe to change. Hand edits still work.' : generator?.description}</span>
            </label>
            {!scene.base && (
              <>
                {generator?.params.map((spec) => {
                  const value = scene.recipe.params[spec.key];
                  if (spec.type === 'bool') {
                    return (
                      <label key={spec.key} title={spec.hint} className="flex items-center justify-between gap-2">
                        <span>{spec.label}</span>
                        <input type="checkbox" checked={Boolean(value)} onChange={(e) => setParam(spec, e.target.checked)} />
                      </label>
                    );
                  }
                  if (spec.type === 'enum') {
                    return (
                      <label key={spec.key} title={spec.hint} className="flex flex-col gap-0.5">
                        <span>{spec.label}</span>
                        <select value={String(value)} onChange={(e) => setParam(spec, e.target.value)} className="rounded-sm border border-borderFolk bg-transparent px-1 py-1">
                          {spec.options.map((o) => (
                            <option key={o}>{o}</option>
                          ))}
                        </select>
                      </label>
                    );
                  }
                  return (
                    <label key={spec.key} title={spec.hint} className="flex flex-col gap-0.5">
                      <span className="flex justify-between">
                        <span>{spec.label}</span>
                        <span className="stitch-muted">{String(value)}</span>
                      </span>
                      <StitchSlider
                        min={spec.min}
                        max={spec.max}
                        step={spec.step ?? (spec.type === 'int' ? 1 : 0.05)}
                        defaultValue={Number(value)}
                        key={`${spec.key}:${value}`}
                        onPointerUp={(e) => setParam(spec, Number((e.target as HTMLInputElement).value))}
                        onKeyUp={(e) => setParam(spec, Number((e.target as HTMLInputElement).value))}
                      />
                    </label>
                  );
                })}
                <div className="flex items-center gap-1.5">
                  <span>Seed</span>
                  <input
                    type="number"
                    value={scene.recipe.seed}
                    onChange={(e) => run({ type: 'scene.setRecipe', seed: Number(e.target.value) || 0 }, 'Change seed')}
                    className="w-20 rounded-sm border border-borderFolk bg-transparent px-1 py-0.5"
                  />
                  <GlyphButton
                    glyph="dice"
                    label="A new seed (your edits are kept)"
                    tipSide="below-left"
                    onClick={() => run({ type: 'scene.setRecipe', seed: (scene.recipe.seed * 7919 + 104729) % 1000003 }, 'New seed')}
                  />
                </div>
              </>
            )}
            <label className="flex flex-col gap-0.5">
              <span className="stitch-muted text-[10px]">Threads</span>
              <select
                value={baked?.model.palette ?? 'festive'}
                onChange={(e) => edit({ op: 'palette', palette: e.target.value }, `Threads: ${WORLD_PALETTES[e.target.value].name}`)}
                className="rounded-sm border border-borderFolk bg-transparent px-1 py-1"
              >
                {Object.entries(WORLD_PALETTES).map(([id, { name }]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <span className="flex gap-0.5" title="Click a thread to dye it; right-click to put it back">
              {THREAD_INKS.map((ink) => {
                const own = baked?.model.threadColours?.[ink];
                const colour = worldPalette('festive', baked?.model.palette, baked?.model.threadColours).inks[ink];
                return (
                  <ThreadSwatch
                    key={ink}
                    ink={ink}
                    colour={colour}
                    dyed={Boolean(own)}
                    onDye={(next) => edit({ op: 'threadColour', ink, colour: next }, `Dye the ${INK_NAMES[ink]} thread`)}
                    onReset={() => own && edit({ op: 'threadColour', ink, colour: null }, `${INK_NAMES[ink]} thread as the palette's`)}
                  />
                );
              })}
            </span>
            {look !== 'festive' && <span className="stitch-muted text-[10px] leading-snug">Shown under the full-colour look (Festive in the style menu).</span>}
            <div className="flex flex-col gap-0.5" title="One family of stitch for every element: as drawn, all cross-stitch, or all satin and stem">
              <span className="stitch-muted text-[10px]">Stitch</span>
              <span className="flex flex-wrap gap-1">
                {STITCH_STYLES.map(({ id, name }) => (
                  <Chip key={id} on={(baked?.model.stitch ?? 'mixed') === id} onClick={() => edit({ op: 'stitch', style: id }, `Stitch: ${name}`)}>
                    {name}
                  </Chip>
                ))}
              </span>
            </div>
            <div className="flex flex-col gap-0.5" title="One thread for the whole cloth: every stitch of the world is worked in it">
              <span className="stitch-muted text-[10px]">Thread</span>
              <span className="flex gap-1">
                {(
                  [
                    [0.5, 'Hair'],
                    [0.7, 'Fine'],
                    [1, 'Medium'],
                    [1.4, 'Bold'],
                    [1.9, 'Heavy'],
                  ] as const
                ).map(([v, label]) => (
                  <Chip key={v} on={(baked?.model.threadWeight ?? 1) === v} onClick={() => edit({ op: 'thread', weight: v }, `${label} thread`)}>
                    {label}
                  </Chip>
                ))}
              </span>
            </div>
            <div className="flex flex-col gap-0.5" title="Overlapping: trees and houses crowd and cross. Packed: as in counted work, nothing on a layer touches.">
              <span className="stitch-muted text-[10px]">Layout</span>
              <span className="flex gap-1">
                {(
                  [
                    ['overlap', 'Overlapping'],
                    ['packed', 'Packed'],
                  ] as const
                ).map(([v, label]) => (
                  <Chip key={v} on={(baked?.model.packing ?? 'overlap') === v} onClick={() => edit({ op: 'layout', packing: v }, `${label} layout`)}>
                    {label}
                  </Chip>
                ))}
              </span>
            </div>
            <div className="flex flex-col gap-0.5" title="Soft and Quiet work the world in thinner thread and sparser stitches, so the people stand out by texture, not by fading the cloth">
              <span className="stitch-muted text-[10px]">Behind the people</span>
              <span className="flex gap-1">
                {(
                  [
                    [1, 'Full'],
                    [0.7, 'Soft'],
                    [0.45, 'Quiet'],
                  ] as const
                ).map(([v, label]) => (
                  <Chip key={v} on={(baked?.model.backdrop ?? 1) === v} onClick={() => edit({ op: 'backdrop', strength: v }, `Backdrop ${label.toLowerCase()}`)}>
                    {label}
                  </Chip>
                ))}
              </span>
              <label className="flex items-center justify-between gap-2" title="Wash the streets, square and meadows back to plain linen, so people stand on calm ground">
                <span>Quiet paths</span>
                <input type="checkbox" checked={Boolean(baked?.model.quietPaths)} onChange={(e) => edit({ op: 'backdrop', quietPaths: e.target.checked }, e.target.checked ? 'Quiet paths' : 'Busy paths')} />
              </label>
            </div>
            <label className="flex flex-col gap-0.5">
              <span className="stitch-muted text-[10px]">Houses</span>
              <select
                value={baked?.model.houseLook ?? 'drawn'}
                onChange={(e) => edit({ op: 'houseLook', look: e.target.value as HouseLook }, `Houses ${e.target.value}`)}
                className="rounded-sm border border-borderFolk bg-transparent px-1 py-1"
              >
                <option value="drawn">Drawn</option>
                <option value="stitched">Stitched, upright (sampler)</option>
                <option value="stitched-turned">Stitched, along the streets</option>
              </select>
              <span className="mt-0.5 flex gap-1" title="How large houses are drawn against people">
                {(
                  [
                    [1, 'Small'],
                    [2, 'Large'],
                    [3, 'Huge'],
                  ] as const
                ).map(([v, label]) => (
                  <Chip key={v} on={(baked?.model.houseScale ?? 2) === v} onClick={() => edit({ op: 'houseScale', scale: v }, `Houses ${label.toLowerCase()}`)}>
                    {label}
                  </Chip>
                ))}
              </span>
            </label>
          </>
        ) : (
          <div className="flex flex-col gap-2 leading-snug">
            <p>This world is a tile map. To edit it here, turn it into a place: it keeps how it looks and where people can walk.</p>
            <button type="button" className="stitch-panel px-2 py-1 text-left" onClick={() => run({ type: 'scene.fromTiles' }, 'Edit as a place')}>
              Edit this world as a place
            </button>
          </div>
        )}
        <KnotDivider orientation="horizontal" className="my-1" />
        <div className="font-display text-sm">New world</div>
        <select value={newGenerator} onChange={(e) => setNewGenerator(e.target.value)} className="rounded-sm border border-borderFolk bg-transparent px-1 py-1">
          {SCENE_GENERATORS.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="stitch-panel px-2 py-1 text-left"
          onClick={() => setConfirming(confirming === 'new' ? null : 'new')}
        >
          Make a new world
        </button>
        {confirming === 'new' && (
          <div className="flex flex-col gap-1 leading-snug">
            <span>Replace this world with a new one? The cast stays, and you can undo.</span>
            <span className="flex gap-1">
              <button
                type="button"
                className="glyph-button glyph-on rounded-sm px-2 py-0.5"
                onClick={() => {
                  setConfirming(null);
                  run({ type: 'scene.create', generator: newGenerator, seed: 1 + Math.floor(Math.random() * 9999) }, 'New world');
                }}
              >
                Yes, make it
              </button>
              <button type="button" className="glyph-button rounded-sm px-2 py-0.5" onClick={() => setConfirming(null)}>
                Cancel
              </button>
            </span>
          </div>
        )}
      </StitchPanel>

      {/* Middle: tools and the cloth */}
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <StitchPanel className="relative z-20 flex flex-wrap items-center gap-1 px-2 py-1 text-xs">
          {TOOLS.map(([id, glyph, label]) => (
            <GlyphButton
              key={id}
              glyph={glyph}
              label={scene || id === 'select' ? label : `${label} (this tile map becomes an editable place)`}
              pressed={tool === id}
              onClick={() => {
                pickTool(id);
                if (!scene && id !== 'select') run({ type: 'scene.fromTiles' }, 'Edit as a place');
              }}
            />
          ))}
          <KnotDivider className="mx-1 h-5" />
          {tool === 'paint' && baked?.model.patches && (
            <>
              {(['kind', 'merge', 'split'] as const).map((m) => (
                <Chip key={m} on={plotMode === m} onClick={() => { setPlotMode(m); setMergeFrom(null); }}>
                  {m === 'kind' ? 'Plot kind' : m === 'merge' ? 'Merge' : 'Split'}
                </Chip>
              ))}
              <KnotDivider className="mx-1 h-5" />
              {plotMode === 'kind' &&
                PLOT_KINDS.map((k) => (
                  <Chip key={k} on={plotKind === k} onClick={() => setPlotKind(k)} className="capitalize">
                    {k}
                  </Chip>
                ))}
              <span className="stitch-muted">
                {plotMode === 'kind' ? 'click a plot' : plotMode === 'split' ? 'click where a new lane should cut a plot' : mergeFrom === null ? 'click a plot, then the one beside it' : 'now click the plot beside it'}
              </span>
            </>
          )}
          {tool === 'paint' && !baked?.model.patches && (
            <>
              {TERRAIN_CHOICES.map(([t, label]) => (
                <button key={t} type="button" aria-pressed={terrain === t} onClick={() => setTerrain(t)} className={`glyph-button rounded-sm px-1.5 py-0.5 ${terrain === t ? 'glyph-on' : ''}`}>
                  {label}
                </button>
              ))}
              <span className="stitch-muted ml-1">Brush</span>
              {[1, 2, 3].map((b) => (
                <button key={b} type="button" aria-pressed={brush === b} onClick={() => setBrush(b)} className={`glyph-button rounded-sm px-1.5 py-0.5 ${brush === b ? 'glyph-on' : ''}`}>
                  {b * 2 - 1}
                </button>
              ))}
            </>
          )}
          {(tool === 'place' || tool === 'scatter' || tool === 'erase') && <LayerBadge layer={activeLayer} erase={tool === 'erase'} />}
          {tool === 'brush' && (
            <>
              <LayerBadge layer="patterns" erase={false} />
              {(['stroke', 'fill', ...(baked?.model.patches ? ['plot' as const] : [])] as const).map((m) => (
                <Chip key={m} on={brushMode === m} onClick={() => setBrushMode(m)}>
                  {m === 'stroke' ? 'Stroke' : m === 'fill' ? 'Fill' : 'Fill a plot'}
                </Chip>
              ))}
              <select value={brushRef} onChange={(e) => setBrushRef(e.target.value)} title="The pattern it is grown from" className="rounded-sm border border-borderFolk bg-transparent px-1 py-0.5">
                <option value="">the world's own</option>
                {(brushMode === 'stroke' ? SHEVITSA_REFERENCES : MEDALLION_REFS).map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.label}
                  </option>
                ))}
              </select>
              <span className="stitch-muted ml-1">Size</span>
              {[0.75, 1, 1.5, 2].map((n) => (
                <Chip key={n} on={brushSize === n} onClick={() => setBrushSize(n)}>
                  {n}
                </Chip>
              ))}
              <span className="stitch-muted ml-1">Spacing</span>
              {[
                [1, 'close'],
                [1.25, 'even'],
                [2, 'open'],
              ].map(([n, label]) => (
                <Chip key={n} on={brushSpacing === n} onClick={() => setBrushSpacing(n as number)}>
                  {label}
                </Chip>
              ))}
              {brushMode === 'fill' && (
                <>
                  <span className="stitch-muted ml-1">Brush</span>
                  {[1, 2, 3].map((b) => (
                    <Chip key={b} on={brush === b} onClick={() => setBrush(b)}>
                      {b * 2 - 1}
                    </Chip>
                  ))}
                </>
              )}
            </>
          )}
          {tool === 'erase' && (
            <>
              <span className="stitch-muted ml-1">Brush</span>
              {[1, 2, 3].map((b) => (
                <Chip key={b} on={brush === b} onClick={() => setBrush(b)}>
                  {b * 2 - 1}
                </Chip>
              ))}
            </>
          )}
          {(tool === 'place' || tool === 'scatter') && (
            <>
              {activeLayer === 'buildings'
                ? [['', 'folk house'] as const, ...BUILDING_VARIANTS.map((b) => [b.id, b.name] as const), ...(tool === 'scatter' ? [['mixed', 'mixed'] as const] : [])].map(([id, name]) => (
                    <Chip
                      key={id || 'folk'}
                      on={featureKind === 'house' && variant === id}
                      onClick={() => {
                        setFeatureKind('house');
                        setVariant(id);
                      }}
                    >
                      {name}
                    </Chip>
                  ))
                : layerKinds.map((k) => (
                    <Chip key={k} on={featureKind === k} onClick={() => setFeatureKind(k)}>
                      {FEATURE_NAMES[k] ?? k}
                    </Chip>
                  ))}
              {activeLayer === 'buildings' && (
                <>
                  <span className="stitch-muted ml-1">Look</span>
                  {(
                    [
                      ['', "world's"],
                      ['drawn', 'drawn'],
                      ['stitched', 'stitched'],
                      ['stitched-turned', 'stitched, turned'],
                    ] as const
                  ).map(([id, label]) => (
                    <Chip key={id || 'world'} on={placeLook === id} onClick={() => setPlaceLook(id)}>
                      {label}
                    </Chip>
                  ))}
                </>
              )}
              {featureKind === 'star' && (
                <>
                  <select value={patternRef} onChange={(e) => setPatternRef(e.target.value)} title="The pattern it is grown from" className="rounded-sm border border-borderFolk bg-transparent px-1 py-0.5">
                    <option value="">the world's own</option>
                    {MEDALLION_REFS.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.label}
                      </option>
                    ))}
                  </select>
                  <span className="stitch-muted">Size</span>
                  {[2, 3, 4, 6].map((n) => (
                    <button key={n} type="button" aria-pressed={patternSize === n} onClick={() => setPatternSize(n)} className={`glyph-button rounded-sm px-1.5 py-0.5 ${patternSize === n ? 'glyph-on' : ''}`}>
                      {n}
                    </button>
                  ))}
                </>
              )}
              {tool === 'scatter' && (
                <>
                  <span className="stitch-muted ml-1">Brush</span>
                  {[1, 2, 3].map((b) => (
                    <button key={b} type="button" aria-pressed={brush === b} onClick={() => setBrush(b)} className={`glyph-button rounded-sm px-1.5 py-0.5 ${brush === b ? 'glyph-on' : ''}`}>
                      {b * 2 + 1}
                    </button>
                  ))}
                  <span className="stitch-muted ml-1">Each</span>
                  {[2, 4, 8].map((n) => (
                    <button key={n} type="button" aria-pressed={scatterCount === n} onClick={() => setScatterCount(n)} className={`glyph-button rounded-sm px-1.5 py-0.5 ${scatterCount === n ? 'glyph-on' : ''}`}>
                      {n}
                    </button>
                  ))}
                </>
              )}
            </>
          )}
          {tool === 'select' && <span className="stitch-muted">Drag a pin to move a place. Pan: drag empty cloth, shift-drag or two fingers; pinch or scroll to zoom. Double-click to frame.</span>}
          <span className="flex-1" />
          <GlyphButton glyph="walkable" label="Show where people cannot walk" pressed={showWalk} dimOff onClick={() => setShowWalk((v) => !v)} />
          <GlyphButton glyph="undo" label="Undo" disabled={!canUndo} onClick={onUndo} />
          <GlyphButton glyph="redo" label="Redo" disabled={!canRedo} onClick={onRedo} tipSide="below-left" />
        </StitchPanel>
        <div ref={wrapRef} className="relative min-h-0 flex-1 overflow-hidden rounded-sm">
          <canvas
            ref={canvasRef}
            className={tool === 'select' ? 'cursor-default' : 'cursor-crosshair'}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerLeave={() => {
              hover.current = null;
              redraw();
            }}
            onWheel={onWheel}
            onDoubleClick={onDoubleClick}
            onContextMenu={(e) => e.preventDefault()}
          />
          {pendingPlace && (
            <StitchPanel className="absolute left-3 top-3 flex items-center gap-1.5 p-2 text-xs">
              <span>{pendingPlace.kind === 'landmark' ? 'Name this place' : 'Name this start point'}</span>
              <input
                autoFocus
                value={pendingLabel}
                onChange={(e) => setPendingLabel(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitPending();
                  if (e.key === 'Escape') setPendingPlace(null);
                }}
                className="w-44 rounded-sm border border-borderFolk bg-transparent px-1 py-0.5"
              />
              <button type="button" className="glyph-button rounded-sm px-1.5 py-0.5" onClick={commitPending}>
                Add
              </button>
              <GlyphButton glyph="close" label="Cancel" onClick={() => setPendingPlace(null)} />
            </StitchPanel>
          )}
          {notice && (
            <StitchPanel className="stitch-thread absolute bottom-3 left-3 max-w-md p-2 text-xs" onClick={() => setNotice(null)}>
              {notice}
            </StitchPanel>
          )}
        </div>
      </div>

      {/* Right: selection and the hand edits */}
      <StitchPanel className="flex w-52 shrink-0 flex-col gap-2 overflow-hidden p-3 text-xs">
        <div className="font-display text-sm">Layers</div>
        <ol className="flex flex-col-reverse gap-0.5">
          {SCENE_LAYERS.map(({ id, name }) => {
            const count = id === 'ground' ? null : (baked?.model.features ?? []).filter((f) => layerOf(f) === id && !f.id?.startsWith('amb-')).length + (id === 'patterns' ? baked?.model.patternMarks?.length ?? 0 : 0);
            const toggle = (set: ReadonlySet<SceneLayer>, apply: (s: Set<SceneLayer>) => void) => {
              const next = new Set(set);
              if (next.has(id)) next.delete(id);
              else next.add(id);
              apply(next);
            };
            return (
              <li
                key={id}
                className={`flex items-center gap-1 rounded-sm border-l-[3px] px-1 py-0.5 ${activeLayer === id ? 'layer-active font-semibold' : 'border-transparent'}`}
              >
                <GlyphButton glyph="eye" size={13} label={hidden.has(id) ? `Show ${name}` : `Hide ${name}`} pressed={!hidden.has(id)} dimOff tipSide="below-right" onClick={() => toggle(hidden, setHidden)} />
                <GlyphButton glyph="lock" size={13} label={locked.has(id) ? `Unlock ${name}` : `Lock ${name}`} pressed={locked.has(id)} dimOff tipSide="below-right" onClick={() => toggle(locked, setLocked)} />
                <button type="button" aria-pressed={activeLayer === id} onClick={() => pickLayer(id)} className={`flex flex-1 justify-between text-left ${hidden.has(id) ? 'opacity-50' : ''}`}>
                  <span>
                    {name}
                    {activeLayer === id && <span className="stitch-thread ml-1 text-[10px] font-normal">editing</span>}
                  </span>
                  {count !== null && <span className="stitch-muted font-normal">{count}</span>}
                </button>
              </li>
            );
          })}
        </ol>
        <KnotDivider orientation="horizontal" className="my-1" />
        <div className="font-display text-sm">Places and start points</div>
        {pins.length ? (
          <ul className="max-h-48 space-y-0.5 overflow-y-auto thin-scroll">
            {pins.map((pin) => (
              <li key={pinKey(pin)}>
                <button
                  type="button"
                  title="Show it on the map"
                  onClick={() => {
                    setTool('select');
                    selectPin(pin, true);
                  }}
                  className={`flex w-full items-center gap-1.5 truncate rounded-sm px-1 py-0.5 text-left hover:bg-black/5 ${pinKey(pin) === selectedPin ? 'stitch-thread font-semibold' : ''}`}
                >
                  <span aria-hidden="true" className={`inline-block h-2 w-2 shrink-0 ${pin.kind === 'start' ? 'rotate-45 bg-[#1e46aa]' : 'rounded-full bg-[#961414]'}`} />
                  <span className="truncate">{pin.kind === 'start' ? `Start: ${pin.item.label}` : pin.item.label}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <span className="stitch-muted">No named places or start points yet.</span>
        )}
        <span className="stitch-muted text-[10px]">Add one with the “Name a place” or “Add a start point” tool; drag a pin to move it.</span>
        <KnotDivider orientation="horizontal" className="my-1" />
        <div className="font-display text-sm">Selected</div>
        {chosenPin ? (
          <div className="flex items-center justify-between gap-2">
            <span>
              {chosenPin.kind === 'start' ? 'Start point: ' : ''}
              {chosenPin.item.label} at {chosenPin.item.x}, {chosenPin.item.y}
              <span className="stitch-muted block text-[10px]">
                {chosenPin.kind === 'start'
                  ? 'Where people begin. Drag its pin to move it.'
                  : `Drag its pin to move it${chosenPin.item.featureId ? ', or drag the thing it belongs to' : ''}.`}
              </span>
            </span>
            <GlyphButton
              glyph="erase"
              label={chosenPin.kind === 'start' ? 'Remove this start point' : 'Unname this place'}
              tipSide="below-left"
              onClick={() => {
                if (chosenPin.kind === 'start') edit({ op: 'removeSpawn', id: chosenPin.item.id }, `Remove start ${chosenPin.item.label}`);
                else edit({ op: 'removeLandmark', id: chosenPin.item.id }, `Unname ${chosenPin.item.label}`);
                setSelectedPin(null);
              }}
            />
          </div>
        ) : selected ? (
          <div className="flex items-center justify-between gap-2">
            <span>
              {FEATURE_NAMES[selected.kind] ?? selected.kind} at {selected.x}, {selected.y}
              <span className="stitch-muted block text-[10px]">{selected.id}</span>
            </span>
            {selected.id && (
              <GlyphButton
                glyph="erase"
                label="Cut it away"
                tipSide="below-left"
                onClick={() => {
                  edit({ op: 'remove', id: selected.id! }, `Remove ${selected.kind}`);
                  setSelectedId(null);
                }}
              />
            )}
          </div>
        ) : (
          <span className="stitch-muted">Nothing. Pick the pointer and click a house, a tree or a well.</span>
        )}
        {selected?.id && selected.kind === 'well' && (
          <div className="flex items-center gap-1">
            <span className="stitch-muted">Water</span>
            {(
              [
                [null, 'By its ground'],
                ['flowing', 'Flowing'],
                ['dry', 'Dry'],
              ] as const
            ).map(([state, label]) => (
              <button
                key={label}
                type="button"
                aria-pressed={(selected.state ?? null) === state}
                className={`glyph-button rounded-sm px-1.5 py-0.5 ${(selected.state ?? null) === state ? 'glyph-on font-semibold' : ''}`}
                onClick={() => edit({ op: 'wellState', id: selected.id!, state }, state ? `Well ${state}` : 'Well as its ground decides')}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        {selected?.id && (
          <>
            <div className="flex items-center gap-1">
              <GlyphButton glyph="rotate" label="Turn left ( [ )" size={14} tipSide="below-right" className="-scale-x-100" onClick={() => turn(selected, (selected.angle ?? 0) - TURN)} />
              <GlyphButton glyph="rotate" label="Turn right ( ] )" size={14} tipSide="below-right" onClick={() => turn(selected, (selected.angle ?? 0) + TURN)} />
              <span className="stitch-muted">{Math.round(((selected.angle ?? 0) * 180) / Math.PI)}°</span>
              {selected.angle ? (
                <button type="button" className="glyph-button rounded-sm px-1.5 py-0.5" onClick={() => turn(selected, 0)}>
                  Upright
                </button>
              ) : null}
              {selected.kind === 'house' ? (
                <button
                  type="button"
                  aria-pressed={Boolean(selected.upright)}
                  title={selected.upright ? 'Turn the house to face the road beside it' : 'Stand the house upright, roof up, whatever road is beside it'}
                  className="glyph-button rounded-sm px-1.5 py-0.5"
                  onClick={() => edit({ op: 'upright', id: selected.id!, upright: !selected.upright }, selected.upright ? 'Turn house to its road' : 'Stand house upright')}
                >
                  {selected.upright ? 'Face road' : 'Stand up'}
                </button>
              ) : null}
              {selected.kind === 'house' ? (
                <>
                  <button
                    type="button"
                    title="Draw this house smaller"
                    aria-label="Smaller house"
                    className="glyph-button rounded-sm px-1.5 py-0.5"
                    onClick={() => edit({ op: 'houseSize', id: selected.id!, size: Math.max(0.5, Math.round(((selected.size ?? 1.4) - 0.15) * 100) / 100) }, 'Smaller house')}
                  >
                    −
                  </button>
                  <button
                    type="button"
                    title="Draw this house larger"
                    aria-label="Larger house"
                    className="glyph-button rounded-sm px-1.5 py-0.5"
                    onClick={() => edit({ op: 'houseSize', id: selected.id!, size: Math.min(4, Math.round(((selected.size ?? 1.4) + 0.15) * 100) / 100) }, 'Larger house')}
                  >
                    +
                  </button>
                  {selected.size ? (
                    <button type="button" className="glyph-button rounded-sm px-1.5 py-0.5" title="Fit the house to the room around it again" onClick={() => edit({ op: 'houseSize', id: selected.id!, size: null }, 'Fit house again')}>
                      Fit
                    </button>
                  ) : null}
                </>
              ) : null}
            </div>
            <label className="flex items-center justify-between gap-1">
              <span className="stitch-muted">Layer</span>
              <select
                value={layerOf(selected)}
                onChange={(e) => edit({ op: 'layer', id: selected.id!, layer: e.target.value as SceneLayer }, `Move ${selected.kind} to ${e.target.value}`)}
                className="rounded-sm border border-borderFolk bg-transparent px-1 py-0.5"
              >
                {SCENE_LAYERS.filter((l) => l.id !== 'ground').map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
        <KnotDivider orientation="horizontal" className="my-1" />
        <div className="flex items-center justify-between">
          <span className="font-display text-sm">Your edits</span>
          {scene && scene.edits.length > 0 && (
            <button
              type="button"
              className="glyph-button rounded-sm px-1.5 py-0.5"
              onClick={() => setConfirming(confirming === 'clear' ? null : 'clear')}
            >
              Clear all
            </button>
          )}
        </div>
        {confirming === 'clear' && (
          <div className="flex items-center gap-1 text-[10px]">
            <span>Remove every hand edit? You can undo.</span>
            <button
              type="button"
              className="glyph-button glyph-on rounded-sm px-1.5 py-0.5"
              onClick={() => {
                setConfirming(null);
                run({ type: 'scene.clearEdits' }, 'Clear edits');
              }}
            >
              Yes
            </button>
            <button type="button" className="glyph-button rounded-sm px-1.5 py-0.5" onClick={() => setConfirming(null)}>
              No
            </button>
          </div>
        )}
        <span className="stitch-muted text-[10px] leading-snug">Kept on top of the generated world, so a new seed or setting keeps them.</span>
        <ol className="min-h-0 flex-1 space-y-1 overflow-y-auto">
          {(scene?.edits ?? [])
            .map((e, i) => ({ e, i }))
            .reverse()
            .map(({ e, i }) => (
              <li key={i} className={`flex items-start justify-between gap-1 ${skipped.has(i) ? 'opacity-55' : ''}`}>
                <span>
                  {describeEdit(e)}
                  {skipped.has(i) && <span className="stitch-thread block text-[10px]">No longer applies: {skipped.get(i)}</span>}
                </span>
                <GlyphButton glyph="close" label="Remove this edit" size={12} tipSide="below-left" onClick={() => run({ type: 'scene.removeEdit', index: i }, 'Remove edit')} />
              </li>
            ))}
          {scene && scene.edits.length === 0 && <li className="stitch-muted">None yet.</li>}
        </ol>
      </StitchPanel>
    </div>
  );
}
