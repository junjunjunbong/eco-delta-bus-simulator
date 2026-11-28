import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const MIN_IOU = 0.75;
const CONFLICT_OVERLAP = 0.5;
const MAX_HEIGHT_M = 1000;
const EPSILON = 1e-8;

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const samePoint = (a, b) => a[0] === b[0] && a[1] === b[1];
const cross = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

function bounds(points) {
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const point of points) {
    if (!Array.isArray(point) || !Number.isFinite(point[0]) || !Number.isFinite(point[1])
      || Math.abs(point[0]) > 180 || Math.abs(point[1]) > 90) {
      throw new Error('Expected WGS84 positions in [longitude, latitude] order');
    }
    const [x, y] = point;
    box[0] = Math.min(box[0], x);
    box[1] = Math.min(box[1], y);
    box[2] = Math.max(box[2], x);
    box[3] = Math.max(box[3], y);
  }
  if (box.some((n) => !Number.isFinite(n))) throw new Error('Empty building geometry');
  return box;
}

function overlaps(a, b) {
  return a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
}

function unionBounds(a, b) {
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}

function touchesSegment(a, b, p) {
  return Math.abs(cross(a, b, p)) < EPSILON
    && p[0] >= Math.min(a[0], b[0]) - EPSILON && p[0] <= Math.max(a[0], b[0]) + EPSILON
    && p[1] >= Math.min(a[1], b[1]) - EPSILON && p[1] <= Math.max(a[1], b[1]) + EPSILON;
}

function crossingY(a, b, c, d) {
  const abC = cross(a, b, c);
  const abD = cross(a, b, d);
  const cdA = cross(c, d, a);
  const cdB = cross(c, d, b);
  if (abC * abD >= 0 || cdA * cdB >= 0) return null;
  return a[1] + (b[1] - a[1]) * cdA / (cdA - cdB);
}

function describeRing(ring, origin) {
  const points = [];
  for (const point of ring) {
    if (points.length === 0 || !samePoint(points.at(-1), point)) points.push(point);
  }
  if (points.length > 1 && samePoint(points[0], points.at(-1))) points.pop();
  const xy = points.map(([x, y]) => [(x - origin[0]) * 100000, (y - origin[1]) * 100000]);
  if (xy.length < 3) return null;
  const edges = xy.map((point, i) => [point, xy[(i + 1) % xy.length]]);
  const area = Math.abs(edges.reduce((sum, [a, b]) => sum + cross(xy[0], a, b), 0)) / 2;
  if (area <= EPSILON) return null;
  for (let i = 0; i < edges.length; i++) {
    const [a, b] = edges[i];
    for (let j = i + 2; j < edges.length; j++) {
      if (i === 0 && j === edges.length - 1) continue;
      const [c, d] = edges[j];
      if (crossingY(a, b, c, d) !== null || touchesSegment(a, b, c) || touchesSegment(a, b, d)
        || touchesSegment(c, d, a) || touchesSegment(c, d, b)) return null;
    }
  }
  return { area, edges, y: xy.map((point) => point[1]) };
}

function intervalsAt(edges, y) {
  const intersections = [];
  for (const [a, b] of edges) {
    if ((a[1] > y) !== (b[1] > y)) {
      intersections.push(a[0] + (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]));
    }
  }
  return intersections.sort((a, b) => a - b);
}

function intersectionArea(a, b) {
  const levels = new Set([...a.y, ...b.y]);
  for (const [p, q] of a.edges) {
    for (const [r, s] of b.edges) {
      const y = crossingY(p, q, r, s);
      if (y !== null) levels.add(y);
    }
  }
  // Within each horizontal slab the overlap width varies linearly.
  const sorted = [...levels].sort((x, y) => x - y);
  let area = 0;
  for (let i = 1; i < sorted.length; i++) {
    const height = sorted[i] - sorted[i - 1];
    if (height <= EPSILON) continue;
    const y = (sorted[i] + sorted[i - 1]) / 2;
    const u = intervalsAt(a.edges, y);
    const v = intervalsAt(b.edges, y);
    let j = 0;
    let k = 0;
    while (j + 1 < u.length && k + 1 < v.length) {
      const width = Math.min(u[j + 1], v[k + 1]) - Math.max(u[j], v[k]);
      area += Math.max(0, width) * height;
      if (u[j + 1] <= v[k + 1]) j += 2;
      else k += 2;
    }
  }
  return Math.min(area, a.area, b.area);
}

function positiveNumber(value, max = Infinity) {
  const text = typeof value === 'string' ? value.trim() : '';
  const number = /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : value;
  return Number.isFinite(number) && number > 0 && number <= max ? number : null;
}

function sourceFeature(feature, index, fields) {
  const { geometry, properties } = feature ?? {};
  if (feature?.type !== 'Feature' || !['Polygon', 'MultiPolygon'].includes(geometry?.type)) {
    throw new Error(`Source feature ${index} must have Polygon or MultiPolygon geometry`);
  }
  const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
  if (!Array.isArray(polygons) || polygons.length === 0 || polygons.some((polygon) => (
    !Array.isArray(polygon) || polygon.length === 0 || polygon.some((ring) => (
      !Array.isArray(ring) || ring.length < 4 || !Array.isArray(ring[0])
      || !Array.isArray(ring.at(-1)) || !samePoint(ring[0], ring.at(-1))
    ))
  ))) throw new Error(`Source feature ${index} must have closed GeoJSON polygon rings`);
  const extent = bounds(polygons.flat(2));
  const value = properties?.[fields.id];
  const id = typeof value === 'string' || Number.isSafeInteger(value) ? String(value).trim() || null : null;
  const heightM = positiveNumber(properties?.[fields.height], MAX_HEIGHT_M);
  const floorValue = positiveNumber(properties?.[fields.floors]);
  return {
    index, id, heightM, floors: Number.isSafeInteger(floorValue) ? floorValue : null, extent,
    ring: polygons.length === 1 && polygons[0].length === 1 ? polygons[0][0] : null,
  };
}

function matchBuildings(background, source, fields) {
  if (!Array.isArray(background.buildings) || background.buildings.length === 0) {
    throw new Error('Background must contain a nonempty buildings array');
  }
  if (source.type !== 'FeatureCollection' || !Array.isArray(source.features) || 'crs' in source) {
    throw new Error('Source must be RFC 7946 GeoJSON FeatureCollection, without a legacy crs member');
  }
  const targets = background.buildings.map((entry, i) => {
    if (!Array.isArray(entry) || !Number.isFinite(entry[0]) || entry[0] <= 0 || !Array.isArray(entry[1])) {
      throw new Error(`Invalid local building entry ${i}`);
    }
    return { extent: bounds(entry[1]), ring: entry[1] };
  });
  const targetBounds = targets.map(({ extent }) => extent).reduce(unionBounds);
  const origin = targetBounds.slice(0, 2);
  const idCounts = new Map();
  const candidates = [];
  let sourceBounds = null;
  for (const [index, feature] of source.features.entries()) {
    const record = sourceFeature(feature, index, fields);
    sourceBounds = sourceBounds ? unionBounds(sourceBounds, record.extent) : record.extent;
    if (record.id !== null) idCounts.set(record.id, (idCounts.get(record.id) ?? 0) + 1);
    if (overlaps(targetBounds, record.extent)) {
      const shape = record.ring && describeRing(record.ring, origin);
      candidates.push({ ...record, shape, targets: [] });
    }
  }
  for (const field of Object.values(fields)) {
    if (source.features.length && !source.features.some(({ properties }) => properties && Object.hasOwn(properties, field))) {
      throw new Error(`Field ${field} is absent from all source features`);
    }
  }
  const options = targets.map(({ extent, ring }, index) => {
    const shape = describeRing(ring, origin);
    const pairs = [];
    for (const record of candidates) {
      if (!overlaps(extent, record.extent)) continue;
      if (!shape || !record.shape) {
        pairs.push({ record, iou: null });
      } else {
        const overlap = intersectionArea(shape, record.shape);
        if (overlap < CONFLICT_OVERLAP * Math.min(shape.area, record.shape.area)) continue;
        pairs.push({ record, iou: overlap / (shape.area + record.shape.area - overlap) });
      }
      record.targets.push(index);
    }
    return { shape, pairs };
  });
  const rows = options.map(({ shape, pairs }, index) => {
    const beforeHeightM = background.buildings[index][0];
    const candidates = pairs.map(({ record, iou }) => ({
      sourceIndex: record.index, sourceId: record.id, iou: iou === null ? null : Number(iou.toFixed(6)),
      sourceHeightM: record.heightM, sourceFloors: record.floors, localCandidates: record.targets,
    }));
    const row = { index, extent: targets[index].extent, beforeHeightM, afterHeightM: beforeHeightM, candidates };
    if (!shape) return { ...row, status: 'invalid-local-footprint' };
    if (pairs.some(({ iou }) => iou === null)) return { ...row, status: 'unsupported-source-footprint' };
    if (pairs.length > 1) return { ...row, status: 'multiple-source-footprints' };
    if (pairs.length === 0) return { ...row, status: 'no-significant-overlap' };
    const { record, iou } = pairs[0];
    if (record.targets.length > 1) return { ...row, status: 'multiple-local-footprints' };
    if (iou < MIN_IOU) return { ...row, status: 'below-iou-threshold' };
    if (record.id === null || idCounts.get(record.id) !== 1) return { ...row, status: 'missing-or-duplicate-source-id' };
    if (record.heightM === null) return { ...row, status: record.floors === null ? 'missing-height' : 'floors-only' };
    return { ...row, status: 'matched-height', afterHeightM: record.heightM };
  });
  return { targetBounds, sourceBounds, candidates, rows };
}

function main() {
  const { values } = parseArgs({ options: {
    background: { type: 'string' }, source: { type: 'string' }, output: { type: 'string' },
    'source-url': { type: 'string' }, 'source-date': { type: 'string' }, 'id-field': { type: 'string' },
    'height-field': { type: 'string' }, 'floors-field': { type: 'string' }, help: { type: 'boolean' },
  } });
  const { background: backgroundPath, source: sourcePath, output, 'source-url': url,
    'source-date': sourceDate, 'id-field': id, 'height-field': height, 'floors-field': floors } = values;
  if (values.help) {
    console.log('Usage: node scripts/apply-building-heights.mjs --background FILE --source FILE --source-url HTTPS_URL --source-date YYYY-MM-DD --id-field FIELD --height-field FIELD --floors-field FIELD [--output NEW_FILE]');
    return;
  }
  if (![backgroundPath, sourcePath, url, sourceDate, id, height, floors].every(Boolean)) {
    throw new Error('Missing required options. Use --help for usage.');
  }
  const catalogUrl = new URL(url);
  if (catalogUrl.protocol !== 'https:' || catalogUrl.username || catalogUrl.password
    || [...catalogUrl.searchParams.keys()].some((key) => /key|token|secret|password|credential/i.test(key))) {
    throw new Error('Use a public HTTPS catalog URL without credentials');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(sourceDate) || !Number.isFinite(Date.parse(sourceDate))
    || new Date(sourceDate).toISOString().slice(0, 10) !== sourceDate) throw new Error('Invalid source date');
  const backgroundBytes = readFileSync(backgroundPath);
  const sourceBytes = readFileSync(sourcePath);
  const background = JSON.parse(backgroundBytes);
  const source = JSON.parse(sourceBytes);
  const fields = { id, height, floors };
  const { targetBounds, sourceBounds, candidates, rows } = matchBuildings(background, source, fields);
  const changed = rows.filter(({ beforeHeightM, afterHeightM }) => beforeHeightM !== afterHeightM).length;
  const buildings = background.buildings.map((entry, i) => [rows[i].afterHeightM, ...entry.slice(1)]);
  const preview = changed ? Buffer.from(`${JSON.stringify({ ...background, buildings })}\n`) : backgroundBytes;
  const statusCounts = {};
  for (const { status } of rows) statusCounts[status] = (statusCounts[status] ?? 0) + 1;
  if (output) {
    if (!changed) throw new Error('No heights would change. Run without --output to inspect the audit.');
    writeFileSync(output, preview, { flag: 'wx' });
  }
  console.log(JSON.stringify({
    source: { url, sourceDate, fields, sha256: sha256(sourceBytes), features: source.features.length, bounds: sourceBounds,
      intersectingTargetBounds: candidates.length,
      validHeightsIntersectingTargetBounds: candidates.filter((r) => r.heightM !== null).length },
    background: { sha256: sha256(backgroundBytes), bytes: backgroundBytes.length,
      buildings: rows.length, bounds: targetBounds, at10m: rows.filter((r) => r.beforeHeightM === 10).length },
    thresholds: { minIou: MIN_IOU, conflictOverlapFractionOfSmaller: CONFLICT_OVERLAP, maxHeightM: MAX_HEIGHT_M },
    result: { statusCounts, changed, changedFrom10m: rows.filter((r) => r.beforeHeightM === 10 && r.afterHeightM !== 10).length,
      preview: { path: output ?? null, sha256: sha256(preview), bytes: preview.length } },
    rows,
  }, null, 2));
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
