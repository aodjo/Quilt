import { readFile, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';

const destination = resolve(process.argv[2] || '.env');
const template = await readFile(new URL('../.env.example', import.meta.url), 'utf8');
try {
  await writeFile(
    destination,
    template
      .replace('SETUP_TOKEN=\n', `SETUP_TOKEN=${randomBytes(32).toString('hex')}\n`)
      .replace('SESSION_SECRET=\n', `SESSION_SECRET=${randomBytes(32).toString('hex')}\n`),
    { flag: 'wx', mode: 0o600 },
  );
  console.log(
    `Created ${destination}. Check PUBLIC_ORIGIN, then enter SETUP_TOKEN and your administrator email at /admin/setup.`,
  );
} catch (error) {
  if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error;
  console.error(`${destination} already exists; kept the existing configuration.`);
  process.exitCode = 1;
}
