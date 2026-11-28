import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./apply-building-heights.mjs', import.meta.url));
const point = ([x, y]) => [128.92 + x / 100000, 35.14 + y / 100000];
const close = (ring) => [...ring, ring[0]];
const box = (x, y, w = 10, h = 10) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]].map(point);
const feature = (A1, ring, A16, A26 = 3) => ({
  type: 'Feature', properties: { A1, A16, A26 }, geometry: { type: 'Polygon', coordinates: [close(ring)] },
});

function fixture(t, rings, features, extra = {}) {
  const temp = mkdtempSync(join(tmpdir(), 'eco-building-smoke-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const background = { buildings: rings.map((ring) => [10, ring]), water: [], source: { name: 'fixture' } };
  const backgroundPath = join(temp, 'background.json');
  const sourcePath = join(temp, 'input.geojson');
  const output = join(temp, 'preview.json');
  writeFileSync(backgroundPath, JSON.stringify(background));
  writeFileSync(sourcePath, JSON.stringify({ type: 'FeatureCollection', features, ...extra }));
  function run(...args) {
    return spawnSync(process.execPath, [script, '--background', backgroundPath, '--source', sourcePath,
      '--source-url', 'https://example.org/fixture', '--source-date', '2026-01-01', '--id-field', 'A1',
      '--height-field', 'A16', '--floors-field', 'A26', ...args], { encoding: 'utf8' });
  }
  return { background, backgroundPath, sourcePath, output, run };
}

test('dry run and staging preserve the renderer shape and audit each applied height', (t) => {
  const concave = [[0, 0], [10, 0], [10, 4], [4, 4], [4, 10], [0, 10]].map(point);
  const matched = feature('measured', [...concave].reverse(), '18.75');
  matched.geometry = { type: 'MultiPolygon', coordinates: [matched.geometry.coordinates] };
  const { background, backgroundPath, output, run } = fixture(t,
    [concave, box(30, 0), box(60, 0), box(90, 0), box(120, 0)], [
      matched, feature('floors', box(30, 0), 0, '5'), feature('no-height', box(60, 0), '11 m', null),
      feature('weak-match', box(94, 4), 99), feature('outside', box(999, 999), 60),
    ]);
  const original = readFileSync(backgroundPath);
  const dryRun = run();
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.equal(existsSync(output), false);
  const audit = JSON.parse(dryRun.stdout);
  assert.deepEqual(audit.rows.map(({ status }) => status), [
    'matched-height', 'floors-only', 'missing-height', 'no-significant-overlap', 'no-significant-overlap',
  ]);
  assert.equal(audit.source.intersectingTargetBounds, 4);
  assert.equal(audit.rows[0].candidates[0].iou, 1);
  assert.equal(audit.rows[1].candidates[0].sourceFloors, 5);
  assert.equal(audit.result.changed, 1);
  assert.equal(audit.result.changedFrom10m, 1);
  const staged = run('--output', output);
  assert.equal(staged.status, 0, staged.stderr);
  const bytes = readFileSync(output);
  const expected = structuredClone(background);
  expected.buildings[0][0] = 18.75;
  assert.deepEqual(JSON.parse(bytes), expected);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), audit.result.preview.sha256);
  assert.deepEqual(readFileSync(backgroundPath), original);
  assert.notEqual(run('--output', output).status, 0);
  assert.notEqual(run('--output', backgroundPath).status, 0);
  assert.deepEqual(readFileSync(output), bytes);
  assert.deepEqual(readFileSync(backgroundPath), original);
});

test('duplicates, split and merged footprints, hole, and weak overlap preserve original heights', (t) => {
  const holed = feature('holed', box(90, 0), 33);
  holed.geometry.coordinates.push(close(box(92, 2, 4, 4)));
  const { run, output } = fixture(t,
    [box(0, 0), box(30, 0), box(60, 0), box(70, 0), box(90, 0), box(120, 0), box(150, 0), box(180, 0)], [
      feature('duplicate', box(0, 0), 25), feature('duplicate', box(999, 0), 12),
      feature('part-one', box(30, 0, 5), 12), feature('part-two', box(35, 0, 5), null),
      feature('merged', box(60, 0, 20), 44), holed, feature('partial', box(120, 0, 8, 8), 20),
      feature('shifted', box(154, 0), 20), feature(null, box(180, 0), 21),
    ]);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const audit = JSON.parse(result.stdout);
  assert.deepEqual(audit.rows.map(({ status }) => status), [
    'missing-or-duplicate-source-id', 'multiple-source-footprints', 'multiple-local-footprints',
    'multiple-local-footprints', 'unsupported-source-footprint', 'below-iou-threshold', 'below-iou-threshold',
    'missing-or-duplicate-source-id',
  ]);
  assert.ok(Math.abs(audit.rows[5].candidates[0].iou - 0.64) < 1e-5);
  assert.ok(Math.abs(audit.rows[6].candidates[0].iou - 3 / 7) < 1e-5);
  assert.equal(audit.result.changed, 0);
  assert.notEqual(run('--output', output).status, 0);
  assert.equal(existsSync(output), false);
});

test('nonrectangular footprints use polygon overlap with intersections between vertex latitudes', (t) => {
  const rotated = [[5, -1], [11, 5], [5, 11], [-1, 5]].map(point);
  const { run } = fixture(t, [box(0, 0)], [feature('diamond', rotated, 21)]);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const [row] = JSON.parse(result.stdout).rows;
  assert.equal(row.status, 'below-iou-threshold');
  assert.ok(Math.abs(row.candidates[0].iou - 68 / 104) < 1e-6);
});

test('CRS, axis order, and source field errors fail before writing a preview', (t) => {
  const projected = fixture(t, [box(0, 0)], [feature('x', box(0, 0), 21)], { crs: { type: 'name' } });
  const swapped = fixture(t, [box(0, 0)], [feature('x', box(0, 0).map(([x, y]) => [y, x]), 21)]);
  const schema = fixture(t, [box(0, 0)], [feature('x', box(0, 0), 21)]);
  const props = JSON.parse(readFileSync(schema.sourcePath));
  delete props.features[0].properties.A16;
  writeFileSync(schema.sourcePath, JSON.stringify(props));
  for (const [f, message] of [[projected, /RFC 7946/], [swapped, /longitude, latitude/], [schema, /Field A16/]]) {
    const result = f.run('--output', f.output);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
    assert.equal(existsSync(f.output), false);
  }
});
