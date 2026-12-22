// Sandbox entrypoint for predicted-crypto-race-02 (Node 22, stdlib only).
// Copies the bind receipt PREDICTED.json from the repository root (/bot)
// to /output/PREDICTED.json, byte for byte. The live bot (node/bot.mjs)
// runs outside the sandbox on the entrant's machine; the sandbox is
// network-isolated and takes no secrets.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  copyFileSync(join(BOT_DIR, 'PREDICTED.json'), join(OUTPUT_DIR, 'PREDICTED.json'));
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
