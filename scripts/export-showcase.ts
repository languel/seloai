/**
 * Writes the showcase performance as one playable HTML page: Zmeyovo with its cast, opened by
 * the showcase tour (a minute on what seloai is, then the story plays), in the guide's voice.
 *   pnpm export:showcase [-- --out exports/seloai-zmeyovo.html] [--app-url https://…]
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

const out = readArg('out', 'exports/seloai-zmeyovo.html');
const appUrl = readArg('app-url', 'https://languel.github.io/seloai/');
const pack = findWorldPack(DEFAULT_WORLD_PACK_ID)!.build();
const cast = pack.cast ?? [];
const tour = GUIDED_TOURS.find((t) => t.id === 'showcase')!;
const steps = tour.steps({ cast, map: pack.map });
const project = exportProjectJson({
  map: pack.map,
  villagers: cast,
  modelSettings: DEFAULT_MODEL_SETTINGS,
  conversations: [],
  world: pack.context,
  savedAt: Date.now(),
});
const html = playerHtml(
  {
    format: 'seloai-performance',
    version: 1,
    name: 'seloai: Zmeyovo',
    about: 'A village sewn like folk embroidery, where characters played by a small AI model live through a drought. Nothing is scripted.',
    project,
    steps,
    world: 'paused',
  },
  appUrl,
);
fs.writeFileSync(out, html);
console.log(`${out}: ${Math.round(html.length / 1024)} KB, ${steps.length} steps, plays in ${appUrl}`);
