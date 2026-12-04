import { readdir, readFile } from 'node:fs/promises';

const assets = new URL('../dist/assets/', import.meta.url);
const chunks = (await readdir(assets)).filter((file) => file.endsWith('.js'));
if (!chunks.length) throw new Error('No JavaScript chunks found. Run npm run build first.');
for (const name of chunks) {
  const js = await readFile(new URL(name, assets), 'utf8');
  if (/graph-stress|stress-relation|rowtrail-mock-dataset-v1|juan\.perez@example\.com|0\.0\.0-mock/.test(js)) {
    throw new Error(`Mock API or fixture present in ${name}`);
  }
}
console.log(`Checked ${chunks.length} JavaScript chunk(s) for mock API and fixture strings.`);
