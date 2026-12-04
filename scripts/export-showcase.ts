/**
 * Writes the showcase performances as playable HTML pages: Zmeyovo with its cast and the default
 * voices. The story starts, then the Traveler steps in to say how seloai works, briefly
 * (…-short.html) or in detail (…-detailed.html), and the story goes on.
 *   pnpm export:showcase [-- --out exports/seloai-zmeyovo] [--app-url https://…]
 */
import fs from 'node:fs';
import { GUIDED_TOURS } from '../src/app/guidedTours';
import { playerHtml } from '../src/api/uiTools';
import { DEFAULT_MODEL_SETTINGS } from '../src/data/defaultData';
import { exportProjectJson } from '../src/storage/villageStore';
import { DEFAULT_WORLD_PACK_ID, findWorldPack } from '../src/world/packs';

function readArg(name: string, fallback: string): string {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const out = readArg('out', 'exports/seloai-zmeyovo').replace(/\.html$/, '');
const appUrl = readArg('app-url', 'https://languel.github.io/seloai/');
const pack = findWorldPack(DEFAULT_WORLD_PACK_ID)!.build();
const cast = pack.cast ?? [];
const project = exportProjectJson({
  map: pack.map,
  villagers: cast,
  modelSettings: DEFAULT_MODEL_SETTINGS,
  conversations: [],
  world: pack.context,
  savedAt: Date.now(),
});
for (const [suffix, id] of [['short', 'showcase'], ['detailed', 'showcase-detailed']] as const) {
  const tour = GUIDED_TOURS.find((t) => t.id === id)!;
  const steps = tour.steps({ cast, map: pack.map });
  const html = playerHtml(
    {
      format: 'seloai-performance',
      version: 1,
      name: 'seloai: Zmeyovo',
      about: 'A village sewn like folk embroidery, where characters played by a small AI model live through a drought. Nothing is scripted.',
      titleCard: { title: 'seloai', subtitle: 'Zmeyovo', tagline: 'a village in drought' },
      project,
      steps,
      world: 'paused',
    },
    appUrl,
  );
  const file = `${out}-${suffix}.html`;
  fs.writeFileSync(file, html);
  console.log(`${file}: ${Math.round(html.length / 1024)} KB, ${steps.length} steps, about ${tour.minutes} min, plays in ${appUrl}`);
}
