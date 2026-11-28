import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Python's standard library supplies the XML parser for the original OSM files.
const script = fileURLToPath(new URL('./measure-walks.py', import.meta.url));
const result = spawnSync('python3', [script, ...process.argv.slice(2)], { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
