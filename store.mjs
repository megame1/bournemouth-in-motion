import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';

export async function loadJson(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw new Error(`${file.pathname} could not be read: ${e.message}`); }
}
// Write beside the file, then swap, so a crash cannot leave half a file.
export async function saveJson(file, data) {
  await mkdir(new URL('.', file), { recursive: true });
  const tmp = new URL(file.href + '.tmp');
  await writeFile(tmp, JSON.stringify(data, null, 1));
  await rename(tmp, file);
}
