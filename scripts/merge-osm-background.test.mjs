import assert from 'node:assert/strict';
import { test } from 'node:test';
import { heightFromTags, mergeBackground, parseOsm } from './merge-osm-background.mjs';

const E = (x, y) => [128.92 + x / 100000, 35.135 + y / 100000];
const ring = (x, y, size = 10) => [E(x, y), E(x + size, y), E(x + size, y + size), E(x, y + size)];
const line = (...vertices) => vertices.map(([x, y]) => E(x, y));
const empty = () => ({ water: [], parks: [], main: [], local: [], buildings: [], riverLines: [] });

function extract(filename, inputs) {
  const box = '<bounds minlon="128.91" minlat="35.13" maxlon="128.93" maxlat="35.14"/>';
  const records = inputs.map(({ id, points, tags, polygon, version = 1 }) => {
    const refs = points.map(([x, y], i) => ({ id: (Number(id) * 100 + i + 1), x, y }));
    const nodes = refs.map(({ id, x, y }) => `<node id="${id}" version="1" lon="${x}" lat="${y}"/>`);
    const nd = [...refs, ...(polygon ? [refs[0]] : [])].map(({ id }) => `<nd ref="${id}"/>`);
    const tagged = Object.entries(tags).map(([k, v]) => `<tag k="${k}" v="${v}"/>`);
    return `${nodes.join('')}<way id="${id}" version="${version}">${nd.join('')}${tagged.join('')}</way>`;
  });
  return { filename, sha256: filename, osm: parseOsm(`<osm version="0.6">${box}${records.join('')}</osm>`) };
}

const building = (id, points, height = {}, version = 1) =>
  ({ id, points, tags: { building: 'yes', ...height }, polygon: true, version });
const road = (id, points, highway = 'residential') => ({ id, points, tags: { highway } });

test('height provenance keeps the explicit tag, estimated levels and defaults distinct', () => {
  assert.deepEqual(heightFromTags({ height: '12.5 m', 'building:levels': '6' }),
    { kind: 'osm-height-tag', metres: 12.5, tag: '12.5 m' });
  assert.deepEqual(heightFromTags({ height: '40 ft' }),
    { kind: 'osm-height-tag', metres: 12.192, tag: '40 ft' });
  assert.deepEqual(heightFromTags({ height: 'unknown', 'building:levels': '2' }),
    { kind: 'osm-levels-model', metres: 6.2, tag: '2' });
  assert.deepEqual(heightFromTags({ 'building:levels': '2;3' }), { kind: 'default', metres: 10 });
});

test('repeat IDs, reversed shared footprints, default updates, and tiny source rings', () => {
  const baseline = { ...empty(), buildings: [[10, ring(0, 0)], [27, ring(80, 0)]] };
  const shared = building(10, ring(0, 0).reverse(), { 'building:levels': '3' });
  const other = [
    building(11, ring(40, 0)),
    building(12, ring(40.2, 0), { height: '22' }),
    building(13, ring(60, 0, 2)),
    building(14, ring(80, 0), { 'building:levels': '4' }),
  ];
  const a = extract('one.osm', [shared, ...other]);
  const b = extract('two.osm', [shared]);
  const { background, audit } = mergeBackground(baseline, [a, b]);
  assert.deepEqual(background.buildings.map(([h]) => h), [9.3, 27, 22]);
  assert.deepEqual(audit.buildingActions,
    { 'small-source-footprint': 1, 'duplicate-source-footprint': 1, 'height-updated': 1, 'matched': 1, 'added': 1 });
  assert.deepEqual(Object.values(background.source.osmOverlay.heights).map(({ kind }) => kind),
    ['osm-levels-model', 'legacy-height', 'osm-height-tag']);
  assert.deepEqual(background.buildings[0][1], baseline.buildings[0][1]);
  assert.deepEqual(mergeBackground(background, [b, a]).background, background);

  const unrelated = [15, ring(120, 0)];
  const rebased = { ...baseline, buildings: [unrelated, ...baseline.buildings], parks: [ring(150, 0)] };
  const preview = mergeBackground(rebased, [a, b]).background;
  assert.deepEqual(preview.buildings.slice(1), background.buildings);
  assert.deepEqual(preview.buildings[0], unrelated);
  assert.deepEqual(preview.parks, rebased.parks);
  assert.equal(preview.source.osmOverlay.heights[1].osmId, '10');
});

test('overlapping split rings and conflicting equal-rank source heights remain unresolved', () => {
  const baseline = { ...empty(), buildings: [[10, ring(0, 0, 20)]] };
  const source = extract('one.osm', [
    building(10, ring(0, 0, 12), { height: '22' }),
    building(11, ring(8, 8, 12), { height: '18' }),
    building(12, ring(40, 0), { height: '25' }),
    building(13, ring(40, 0).reverse(), { height: '20' }),
  ]);
  const { background, audit } = mergeBackground(baseline, [source]);
  assert.deepEqual(background.buildings, baseline.buildings);
  assert.deepEqual(audit.buildingActions, { 'ambiguous-footprint': 4 });
});

test('road overlap trims an already represented shared span but preserves a parallel or crossing road', () => {
  const baseline = { ...empty(), main: [line([0, 0], [10, 0], [30, 0])] };
  const source = extract('roads.osm', [
    road(10, line([40, 0.2], [15, 0.2])),
    road(11, line([0, 4], [30, 4])),
    road(12, line([10, -10], [10, 10]), 'footway'),
    road(13, line([10, 20], [30, 20]), 'construction'),
    road(14, line([25, 0], [5, 0])),
  ]);
  const { background, audit } = mergeBackground(baseline, [source]);
  assert.deepEqual(background.main, baseline.main);
  assert.equal(background.local.length, 3);
  assert.deepEqual(background.local[0], line([40, 0.2], [30, 0.2]));
  assert.equal(audit.roadRows.find(({ osmId }) => osmId === '14').pathsAdded, 0);
  assert.deepEqual(mergeBackground(background, [source]).background, background);
});

test('OSM versions are resolved, same-version conflicts and malformed coordinates fail', () => {
  const a = extract('one.osm', [building(10, ring(0, 0), { height: '15' })]);
  const b = extract('two.osm', [building(10, ring(0, 0), { height: '16' }, 2)]);
  const conflict = extract('three.osm', [building(10, ring(0, 0), { height: '20' }, 2)]);
  assert.equal(mergeBackground(empty(), [b, a]).background.buildings[0][0], 16);
  assert.throws(() => mergeBackground(empty(), [a, b, conflict]), /Conflicting content/);
  assert.throws(() => extract('bad.osm', [building(10, ring(0, 0).map((p) => [...p].reverse()))]), /Busan WGS84/);
  assert.throws(() => parseOsm('<!DOCTYPE osm SYSTEM "file:///somewhere"><osm version="0.6"/>'), /Invalid/);
});
