/**
 * The opening of an exported performance, like the title of a television programme, shown while
 * the world and the voices load: linen fades in, counted borders are sewn along the top and
 * bottom, the title is written stitch by stitch, trees of life grow on either side, and the
 * world's name and a line about it are sewn in gold. A running stitch along the foot shows the
 * voices loading, and becomes a Play button when they are ready.
 *
 * Everything is drawn with the world's own threads and the same hand as the Scribe's words.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createSeededRng } from '../core/rng';
import { ductusAdvance, ductusStrokes, drawDuctus } from '../art/ductus';
import { clothPalette, paintLinen, renderEmbroidery, type LookOptions, type Palette } from '../art/looks';
import { countedBand, treeOfLife } from '../art/motifs';
import type { Pt, Shape } from '../art/shapes';
import { titleCard } from '../app/titleCard';

const clamp = (v: number) => Math.max(0, Math.min(1, v));
const ease = (v: number) => {
  const t = clamp(v);
  return t * t * (3 - 2 * t);
};

/** Splits shapes into the pieces they are sewn in (each stitch of counted work on its own), in order. */
function pieces(shapes: Shape[]): Shape[] {
  const out: Shape[] = [];
  for (const s of shapes) {
    if (s.kind === 'counted' && !s.rot) {
      const cells = [...s.cells].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      for (const c of cells) out.push({ ...s, cells: [c] });
    } else out.push(s);
  }
  return out;
}

/** The extent of some shapes, in their own units. */
function bounds(shapes: Shape[]): [number, number, number, number] {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  const add = ([x, y]: Pt) => {
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  };
  for (const s of shapes) {
    if (s.kind === 'area' || s.kind === 'line') s.points.forEach(add);
    else if (s.kind === 'knot') add(s.at);
    else if (s.kind === 'counted') for (const [cx, cy] of s.cells) {
      add([s.origin[0] + cx * s.cell, s.origin[1] + cy * s.cell]);
      add([s.origin[0] + (cx + 1) * s.cell, s.origin[1] + (cy + 1) * s.cell]);
    }
  }
  return Number.isFinite(x0) ? [x0, y0, x1, y1] : [0, 0, 1, 1];
}

/** Writes a word in the Scribe's hand, centred on x, letter after letter from `start` (seconds). */
function writeWord(
  ctx: CanvasRenderingContext2D,
  word: string,
  cx: number,
  y: number,
  xh: number,
  colour: string,
  t: number,
  start: number,
  perLetter: number,
  weight: number,
  seed: number,
) {
  const chars = [...word];
  const width = chars.reduce((a, ch) => a + ductusAdvance(ch), 0) * xh;
  let x = cx - width / 2;
  chars.forEach((ch, i) => {
    const adv = ductusAdvance(ch) * xh;
    const progress = clamp((t - start - i * perLetter) / (perLetter * 1.6));
    if (progress > 0 && ch !== ' ') {
      ctx.save();
      ctx.translate(x + adv / 2, y);
      drawDuctus(ctx, ductusStrokes(ch, { slant: 0.12, wobble: 0.35, seed: seed + i * 7919 + ch.charCodeAt(0) }), xh, colour, weight, 'stem', progress, true);
      ctx.restore();
    }
    x += adv;
  });
}

interface Layout {
  w: number;
  h: number;
  linen: HTMLCanvasElement;
  palette: Palette;
  band: Shape[];
  bandOpt: (top: boolean) => LookOptions;
  trees: Shape[][];
  treeOpt: (i: number) => LookOptions;
}

function layout(w: number, h: number, dpr: number): Layout {
  const palette = clothPalette('festive');
  const linen = document.createElement('canvas');
  linen.width = w;
  linen.height = h;
  const unit = Math.max(4, Math.min(w, h) / 120);
  paintLinen(linen.getContext('2d')!, w, h, { unit, origin: [0, 0], palette, seed: 11 });

  const cellsAcross = 96;
  const band = pieces(countedBand(createSeededRng(5), cellsAcross, 1));
  const [bx0, by0, bx1, by1] = bounds(band);
  const bandUnit = (w * 0.86) / (bx1 - bx0);
  const bandOpt = (top: boolean): LookOptions => ({
    unit: bandUnit,
    origin: [w * 0.07 - bx0 * bandUnit, (top ? h * 0.07 : h * 0.93 - (by1 - by0) * bandUnit) - by0 * bandUnit],
    palette,
    seed: top ? 3 : 4,
  });

  const trees = [treeOfLife(createSeededRng(21), 40), treeOfLife(createSeededRng(21), 40)].map(pieces);
  const [tx0, , tx1] = bounds(trees[0]);
  // As tall as the space between the borders allows, and never wider than the margin beside the title.
  const treeUnit = Math.min((h * 0.48) / 40, (w * 0.22) / (tx1 - tx0));
  const treeOpt = (i: number): LookOptions => ({
    unit: treeUnit,
    origin: [i === 0 ? w * 0.13 : w * 0.87, h * 0.775],
    palette,
    seed: 30 + i,
  });
  void dpr;
  return { w, h, linen, palette, band, bandOpt, trees, treeOpt };
}

function drawFrame(ctx: CanvasRenderingContext2D, L: Layout, t: number, text: { title: string; subtitle?: string; tagline?: string }, progress: number | null, status: string) {
  const { w, h, palette } = L;
  ctx.save();
  ctx.clearRect(0, 0, w, h);
  // A slow push in, as a title shot does.
  const zoom = 1 + 0.035 * ease(t / 20);
  ctx.translate(w / 2, h / 2);
  ctx.scale(zoom, zoom);
  ctx.translate(-w / 2, -h / 2);

  ctx.globalAlpha = ease(t / 0.8);
  ctx.drawImage(L.linen, 0, 0);
  ctx.globalAlpha = 1;

  // Borders, sewn left to right.
  const bandShown = Math.floor(L.band.length * ease((t - 0.4) / 3));
  if (bandShown > 0) {
    renderEmbroidery(ctx, L.band.slice(0, bandShown), L.bandOpt(true));
    renderEmbroidery(ctx, L.band.slice(0, bandShown), L.bandOpt(false));
  }

  // The title, written.
  const titleChars = [...text.title];
  const titleAdv = titleChars.reduce((a, ch) => a + ductusAdvance(ch), 0) || 1;
  const xh = Math.min((w * 0.36) / titleAdv, h * 0.12);
  const titleY = h * 0.36;
  writeWord(ctx, text.title, w / 2, titleY, xh, palette.inks.primary, t, 1.2, 0.42, 0.11, 101);
  const titleDone = 1.2 + titleChars.length * 0.42 + 0.6;

  // Trees of life, growing from the root up.
  L.trees.forEach((tree, i) => {
    const n = Math.floor(tree.length * ease((t - 2.4 - i * 0.3) / 3.4));
    if (n > 0) renderEmbroidery(ctx, tree.slice(0, n), L.treeOpt(i));
  });

  // Under the title's descenders, then the tagline under the subtitle's.
  const subXh = xh * 0.4;
  const subY = titleY + xh * 1.35 + subXh * 0.9;
  if (text.subtitle) writeWord(ctx, text.subtitle, w / 2, subY, subXh, palette.inks.gold, t, titleDone, 0.2, 0.12, 303);
  const subDone = titleDone + [...(text.subtitle ?? '')].length * 0.2 + 0.4;
  const tagXh = xh * 0.2;
  if (text.tagline) writeWord(ctx, text.tagline, w / 2, subY + subXh * 1.3 + tagXh * 1.4, tagXh, palette.inks.dark, t, subDone, 0.06, 0.13, 505);
  ctx.restore();

  // The voices loading: a running stitch along the foot, as far as they have come.
  if (progress !== null && progress < 1) {
    const x0 = w * 0.36;
    const x1 = w * 0.64;
    const y = h * 0.76;
    const dash = Math.max(4, w * 0.006);
    ctx.save();
    ctx.globalAlpha = ease((t - 1) / 1);
    ctx.lineCap = 'round';
    ctx.lineWidth = Math.max(1.5, w * 0.0018);
    ctx.setLineDash([dash, dash * 0.8]);
    ctx.strokeStyle = 'rgba(40, 26, 12, 0.18)';
    ctx.beginPath();
    ctx.moveTo(x0, y);
    ctx.lineTo(x1, y);
    ctx.stroke();
    ctx.strokeStyle = palette.inks.secondary;
    ctx.lineWidth = Math.max(2, w * 0.0026);
    ctx.beginPath();
    ctx.moveTo(x0, y);
    ctx.lineTo(x0 + (x1 - x0) * Math.max(0.02, progress), y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = palette.inks.dark;
    ctx.globalAlpha *= 0.7;
    ctx.font = `${Math.max(12, Math.round(h * 0.022))}px Georgia, 'Iowan Old Style', serif`;
    ctx.textAlign = 'center';
    ctx.fillText(status, w / 2, y + Math.max(18, h * 0.04));
    ctx.restore();
  }
}

export function TitleSequence() {
  const card = useSyncExternalStore(titleCard.subscribe, titleCard.get);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [started] = useState(() => performance.now());
  const cardRef = useRef(card);
  cardRef.current = card;

  useEffect(() => {
    if (card.phase === 'hidden') return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    let L: Layout | null = null;
    let frame = 0;
    let last = 0;
    const tick = (now: number) => {
      frame = requestAnimationFrame(tick);
      if (now - last < 33) return; // 30 frames a second is plenty for sewing
      last = now;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = Math.round(canvas.clientWidth * dpr);
      const h = Math.round(canvas.clientHeight * dpr);
      if (!L || L.w !== w || L.h !== h) {
        canvas.width = w;
        canvas.height = h;
        L = layout(w, h, dpr);
      }
      const c = cardRef.current;
      drawFrame(ctx, L, (now - started) / 1000, c.text, c.phase === 'loading' ? c.progress ?? 0.02 : null, c.status);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [card.phase === 'hidden', started]); // eslint-disable-line react-hooks/exhaustive-deps

  if (card.phase === 'hidden') return null;
  const leaving = card.phase === 'leaving';
  return (
    <div
      className="fixed inset-0 z-[200]"
      style={{ transition: 'opacity 1.2s ease', opacity: leaving ? 0 : 1, pointerEvents: leaving ? 'none' : 'auto', background: '#e3d8c2' }}
    >
      <canvas ref={canvasRef} className="absolute inset-0 h-full w-full" />
      {card.phase === 'ready' ? (
        <button
          type="button"
          onClick={() => card.onPlay?.()}
          className="absolute left-1/2"
          style={{
            top: '73%',
            font: "clamp(18px, 2.6vh, 34px) Georgia, 'Iowan Old Style', serif",
            padding: '0.45em 1.6em',
            borderRadius: 10,
            border: '2px dashed #b0241c',
            background: 'rgb(246 239 224 / 0.92)',
            color: '#b0241c',
            cursor: 'pointer',
            animation: 'selo-title-in 0.8s ease both',
          }}
        >
          Play
        </button>
      ) : null}
      <style>{'@keyframes selo-title-in { from { opacity: 0; transform: translate(-50%, 6px); } to { opacity: 1; transform: translate(-50%, 0); } }'}</style>
    </div>
  );
}
