import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const AREA_MIN = 12;
const FLOORS_M = 3.1;
const DEFAULT_M = 10;
const MIN_IOU = 0.75;
const CONFLICT_FRACTION = 0.5;
const ROAD_GAP = 2;
const ROAD_ANGLE = Math.cos(15 * Math.PI / 180);
const MIN_ROAD_LENGTH = 3;
const NEAR_METRES = [250, 500];
const NEAR_STOPS = [
  '강서초등학교', '에코델타더베르힐·중흥', '에코델타e편한세상·푸르지오', '호반써밋', '강서경찰서',
];
const MAIN = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary',
  'motorway_link', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link']);
const LOCAL = new Set(['unclassified', 'residential', 'service', 'living_street', 'road', 'track',
  'footway', 'pedestrian', 'path', 'steps', 'cycleway']);
const WALKWAYS = new Set(['footway', 'pedestrian', 'path', 'steps', 'cycleway']);
const SHA = (bytes) => createHash('sha256').update(bytes).digest('hex');
function count(values) {
  const counts = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

function position(lon, lat) {
  if (!Number.isFinite(lon) || !Number.isFinite(lat) || lon < 128.5 || lon > 129.5 || lat < 34.8 || lat > 35.6) {
    throw new Error(`Expected Busan WGS84 [longitude, latitude], got ${lon}, ${lat}`);
  }
  return [lon, lat];
}

function validatePoint(point) {
  if (!Array.isArray(point) || point.length !== 2) throw new Error('Expected a two-dimensional Busan position');
  return position(...point);
}

// Local equirectangular projection for distances and areas within the extracts.
const METRES_LAT = 111195.08;
const METRES_LON = METRES_LAT * Math.cos(35.135 * Math.PI / 180);
const project = ([lon, lat]) => [(lon - 128.92) * METRES_LON, (lat - 35.135) * METRES_LAT];
const minus = (a, b) => [a[0] - b[0], a[1] - b[1]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
const cross = (a, b) => a[0] * b[1] - a[1] * b[0];
const length = (v) => Math.hypot(...v);
const pointAt = (a, b, t) => a.map((value, axis) => value + (b[axis] - value) * t);
const samePoint = (a, b) => a[0] === b[0] && a[1] === b[1];
const consecutive = (points) => points.filter((p, i) => i === 0 || !samePoint(p, points[i - 1]));
const lineEdges = (points) => points.slice(1).map((point, i) => [points[i], point]);
const boxesMeet = (a, b) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
const expand = ([x0, y0, x1, y1], m) => [x0 - m, y0 - m, x1 + m, y1 + m];

function bounds(points) {
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of points) {
    box[0] = Math.min(box[0], x);
    box[1] = Math.min(box[1], y);
    box[2] = Math.max(box[2], x);
    box[3] = Math.max(box[3], y);
  }
  return box;
}

function xmlValue(value) {
  return value.replace(/&([^;]+);/g, (_, entity) => {
    const known = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    if (Object.hasOwn(known, entity)) return known[entity];
    if (/^#(?:x[0-9a-f]+|[0-9]+)$/i.test(entity)) {
      return String.fromCodePoint(entity[1] === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1)));
    }
    throw new Error(`Unsupported XML entity &${entity};`);
  });
}

function readAttributes(text) {
  const attrs = Object.create(null);
  const pattern = /\s+([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;
  while (text.slice(pattern.lastIndex).trim()) {
    const match = pattern.exec(text);
    if (!match || Object.hasOwn(attrs, match[1])) throw new Error('Malformed or duplicate OSM XML attribute');
    attrs[match[1]] = xmlValue(match[2] ?? match[3]);
  }
  return attrs;
}

// Parse the OSM map API's element-only XML, with no DTD, external references or executable content.
export function parseOsm(xml) {
  const records = { node: new Map(), way: new Map(), relation: new Map() };
  const stack = [];
  let element;
  let box;
  let rootSeen = false;
  const tokens = /\s+|<\?xml[^?]*\?>|<!--[\s\S]*?-->|<(\/)?([a-z]+)((?:"[^"]*"|'[^']*'|[^'"<>])*)>/gy;
  let end = 0;
  for (let token = tokens.exec(xml); token; token = tokens.exec(xml)) {
    end = tokens.lastIndex;
    const [, closing, type, rest] = token;
    if (!type) continue;
    if (closing) {
      if (rest.trim() || stack.pop() !== type) throw new Error('Unbalanced OSM XML');
      continue;
    }
    const selfClosing = rest.endsWith('/');
    const attrs = readAttributes(selfClosing ? rest.slice(0, -1) : rest);
    const parent = stack.at(-1);
    if (type === 'osm' && !parent && !rootSeen && attrs.version === '0.6') {
      rootSeen = true;
    } else if (type === 'bounds' && parent === 'osm' && !box) {
      const lower = position(Number(attrs.minlon), Number(attrs.minlat));
      const upper = position(Number(attrs.maxlon), Number(attrs.maxlat));
      if (upper[0] <= lower[0] || upper[1] <= lower[1]) throw new Error('Invalid OSM request bounds');
      box = [...lower, ...upper];
    } else if (Object.hasOwn(records, type) && parent === 'osm') {
      const version = Number(attrs.version);
      if (!/^[1-9]\d*$/.test(attrs.id) || !Number.isSafeInteger(version) || version < 1
        || records[type].has(attrs.id)) throw new Error(`Invalid or repeated OSM ${type} ID/version`);
      element = { id: attrs.id, version, timestamp: attrs.timestamp ?? null, refs: [], tags: Object.create(null) };
      if (type === 'node') element.point = position(Number(attrs.lon), Number(attrs.lat));
      records[type].set(attrs.id, element);
    } else if (type === 'nd' && parent === 'way' && /^[1-9]\d*$/.test(attrs.ref)) {
      element.refs.push(attrs.ref);
    } else if (type === 'tag' && Object.hasOwn(records, parent) && attrs.k && attrs.v !== undefined
      && !Object.hasOwn(element.tags, attrs.k)) {
      element.tags[attrs.k] = attrs.v;
    } else if (type === 'member' && parent === 'relation' && Object.hasOwn(records, attrs.type)
      && /^[1-9]\d*$/.test(attrs.ref)) {
      element.refs.push([attrs.type, attrs.ref, attrs.role ?? '']);
    } else {
      throw new Error(`Unexpected OSM XML element: ${type}`);
    }
    if (!selfClosing) stack.push(type);
  }
  if (end !== xml.length || stack.length || !rootSeen || !box) throw new Error('Invalid or incomplete OSM XML');
  return { ...records, box };
}

const building = (row) => row.tags.building && !['no', 'construction', 'proposed'].includes(row.tags.building)
  && !row.tags['building:part'];
const byId = (a, b) => a.id.length - b.id.length || a.id.localeCompare(b.id, 'en');

function latest(records) {
  const selected = new Map();
  for (const feature of records) {
    const prior = selected.get(feature.id);
    if (prior?.version === feature.version) {
      const sameVersionContent = JSON.stringify([prior.point, prior.refs, Object.entries(prior.tags).sort()])
        === JSON.stringify([feature.point, feature.refs, Object.entries(feature.tags).sort()]);
      if (!sameVersionContent) throw new Error(`Conflicting content for one OSM object version: ${feature.id}`);
    }
    if (!prior || feature.version > prior.version) selected.set(feature.id, feature);
  }
  return [...selected.values()].sort(byId);
}

function wayPoints(way, nodes) {
  return way.refs.map((id) => {
    if (!nodes.has(id)) throw new Error(`OSM way ${way.id} references missing node ${id}`);
    return nodes.get(id).point;
  });
}

function strictNumber(raw, unitPattern) {
  const match = raw?.trim().match(unitPattern);
  return match ? Number(match[1]) : null;
}

export function heightFromTags(tags) {
  const value = strictNumber(tags.height, /^(\d+(?:\.\d+)?)\s*(m|ft|feet|')?$/i);
  const unit = tags.height?.trim().match(/(?:ft|feet|')$/i);
  const explicit = unit ? value * 0.3048 : value;
  if (explicit > 0 && explicit <= 1000) {
    return { kind: 'osm-height-tag', metres: Math.round(explicit * 1000) / 1000, tag: tags.height };
  }
  const levels = strictNumber(tags['building:levels'], /^(\d+(?:\.\d+)?)$/);
  if (levels > 0 && levels * FLOORS_M <= 1000) {
    return { kind: 'osm-levels-model', metres: Math.round(levels * FLOORS_M * 1000) / 1000,
      tag: tags['building:levels'] };
  }
  return { kind: 'default', metres: DEFAULT_M };
}

function crosses(a, b, c, d) {
  const p = minus(b, a), q = minus(d, c), delta = minus(c, a);
  const denominator = cross(p, q);
  const epsilon = 1e-8;
  if (Math.abs(denominator) < epsilon) {
    if (Math.abs(cross(delta, p)) >= epsilon) return false;
    return boxesMeet(bounds([a, b]), bounds([c, d]));
  }
  const t = cross(delta, q) / denominator, u = cross(delta, p) / denominator;
  return t >= -epsilon && t <= 1 + epsilon && u >= -epsilon && u <= 1 + epsilon;
}

function polygon(coords) {
  const ring = consecutive(coords);
  if (ring.length > 1 && samePoint(ring[0], ring.at(-1))) ring.pop();
  if (ring.length < 3) return null;
  const xy = ring.map(project);
  const box = bounds(xy);
  const edges = lineEdges([...xy, xy[0]]);
  const area = Math.abs(edges.reduce((sum, [a, b]) => sum + cross(minus(a, xy[0]), minus(b, xy[0])), 0)) / 2;
  if (area <= 1e-6) return null;
  for (let i = 0; i < edges.length; i++) {
    for (let j = i + 2; j < edges.length; j++) {
      if (i === 0 && j === edges.length - 1) continue;
      if (crosses(...edges[i], ...edges[j])) return null;
    }
  }
  return { ring, xy, box, edges, area };
}

function interiorCrossingY(a, b, c, d) {
  const p = minus(b, a), q = minus(d, c), delta = minus(c, a);
  const denominator = cross(p, q);
  if (Math.abs(denominator) < 1e-8) return null;
  const t = cross(delta, q) / denominator, u = cross(delta, p) / denominator;
  return t > 0 && t < 1 && u > 0 && u < 1 ? a[1] + p[1] * t : null;
}

function cutAtY(edges, y) {
  return edges.filter(([a, b]) => (a[1] > y) !== (b[1] > y))
    .map(([a, b]) => a[0] + (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]))
    .sort((a, b) => a - b);
}

function intersection(a, b) {
  if (!boxesMeet(a.box, b.box)) return 0;
  const levels = new Set([...a.xy, ...b.xy].map((p) => p[1]));
  for (const edgeA of a.edges) {
    for (const edgeB of b.edges) {
      const y = interiorCrossingY(...edgeA, ...edgeB);
      if (y !== null) levels.add(y);
    }
  }
  // Between vertex/edge-crossing ordinates the overlap width is affine.
  const sorted = [...levels].sort((a, b) => a - b);
  let area = 0;
  for (let i = 1; i < sorted.length; i++) {
    const height = sorted[i] - sorted[i - 1];
    if (height < 1e-8) continue;
    const y = sorted[i - 1] + height / 2;
    const one = cutAtY(a.edges, y), two = cutAtY(b.edges, y);
    for (let j = 0, k = 0; j < one.length && k < two.length;) {
      area += height * Math.max(0, Math.min(one[j + 1], two[k + 1]) - Math.max(one[j], two[k]));
      if (one[j + 1] < two[k + 1]) j += 2;
      else k += 2;
    }
  }
  return Math.min(area, a.area, b.area);
}

function overlap(a, b) {
  const shared = intersection(a, b);
  return { iou: shared / (a.area + b.area - shared), fraction: shared / Math.min(a.area, b.area) };
}

function mergeBuildings(baseline, candidates) {
  const buildings = baseline.slice();
  const old = baseline.map(([height, ring], index) => ({ height, index, ...polygon(ring) }));
  const audit = [];
  const retained = sourceBuildings(candidates, audit);

  const matches = retained.map((way) => old.flatMap((prior) => {
    if (!prior.box) return [];
    const { iou, fraction } = overlap(way, prior);
    return iou >= MIN_IOU || fraction >= CONFLICT_FRACTION ? [{ ...prior, iou }] : [];
  }));
  const claims = new Map();
  for (const peers of matches) {
    for (const { index } of peers) claims.set(index, (claims.get(index) ?? 0) + 1);
  }
  const provenance = {};
  for (const [i, way] of retained.entries()) {
    const [peer] = matches[i];
    const competingSource = retained.some((other) => other !== way && (
      overlap(way, other).fraction >= CONFLICT_FRACTION));
    if (way.conflicted || competingSource || matches[i].length > 1
      || (peer && (peer.iou < MIN_IOU || claims.get(peer.index) !== 1))) {
      audit.push({ osmId: way.id, action: 'ambiguous-footprint', baselineIndices: matches[i].map((entry) => entry.index) });
      continue;
    }

    const prior = peer?.height;
    const index = peer?.index ?? buildings.length;
    const { kind, metres, tag } = way.height;
    const preserveLegacy = prior !== undefined && prior !== DEFAULT_M
      && (kind === 'default' || (kind === 'osm-levels-model' && prior !== metres));
    const height = preserveLegacy ? prior : metres;
    const actualKind = preserveLegacy ? 'legacy-height' : kind;
    buildings[index] = [height, peer ? baseline[index][1] : way.ring];
    provenance[index] = { osmId: way.id, kind: actualKind, ...(tag ? { tag } : {}) };
    audit.push({ osmId: way.id, index, action: !peer ? 'added' : prior === height ? 'matched' : 'height-updated',
      ...(peer ? { previousHeightM: prior, iou: Number(peer.iou.toFixed(6)) } : {}), heightM: height,
      kind: actualKind, areaM2: Number(way.area.toFixed(1)) });
  }
  return { buildings, provenance, audit };
}

function sourceBuildings(candidates, audit) {
  const retained = [], seen = new Set();
  const rank = { 'osm-height-tag': 2, 'osm-levels-model': 1, default: 0 };
  const duplicates = (a, b) => a === b || overlap(a, b).iou >= MIN_IOU;
  for (const first of candidates) {
    if (seen.has(first)) continue;
    const group = [first];
    seen.add(first);
    for (const current of group) {
      for (const other of candidates) {
        if (!seen.has(other) && duplicates(current, other)) {
          group.push(other);
          seen.add(other);
        }
      }
    }
    const ordered = group.sort((a, b) => rank[b.height.kind] - rank[a.height.kind] || byId(a, b));
    const [best] = ordered;
    const conflicting = !group.every((one) => group.every((two) => duplicates(one, two)))
      || group.some(({ height }) => height.kind === best.height.kind && height.metres !== best.height.metres);
    if (conflicting) {
      retained.push(...group.map((way) => ({ ...way, conflicted: true })));
      continue;
    }
    retained.push(best);
    for (const { id } of ordered.slice(1)) {
      audit.push({ osmId: id, action: 'duplicate-source-footprint', retainedOsmId: best.id });
    }
  }
  return retained.sort(byId);
}

function segmentIndex(lines) {
  const cells = new Map();
  function* keys(box) {
    const [x0, y0, x1, y1] = box.map((v) => Math.floor(v / 60));
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) yield `${x},${y}`;
    }
  }
  const add = (line) => {
    for (const [a, b] of lineEdges(line.map(project))) {
      const delta = minus(b, a);
      const size = length(delta);
      if (size < 0.01) continue;
      const edge = { a, unit: delta.map((v) => v / size), size, box: bounds([a, b]) };
      for (const key of keys(edge.box)) {
        if (!cells.has(key)) cells.set(key, []);
        cells.get(key).push(edge);
      }
    }
  };
  lines.forEach(add);
  const nearby = (box) => [...new Set([...keys(box)].flatMap((key) => cells.get(key) ?? []))]
    .filter((edge) => boxesMeet(edge.box, box));
  return { add, nearby };
}

function restrict(span, start, change, min, max) {
  if (!span) return null;
  if (Math.abs(change) < 1e-10) return start >= min && start <= max ? span : null;
  const [a, b] = [(min - start) / change, (max - start) / change].sort((x, y) => x - y);
  const low = Math.max(span[0], a), high = Math.min(span[1], b);
  return high - low > 1e-10 ? [low, high] : null;
}

function unite(spans) {
  const out = [];
  for (const span of spans.filter(Boolean).sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && span[0] <= last[1] + 1e-8) last[1] = Math.max(last[1], span[1]);
    else out.push([...span]);
  }
  return out;
}

function scopeIntervals(a, delta, boxes) {
  return unite(boxes.map(([x0, y0, x1, y1]) =>
    restrict(restrict([0, 1], a[0], delta[0], x0, x1), a[1], delta[1], y0, y1)));
}

function uncovered(a, b, boxes, index) {
  const delta = minus(b, a);
  const size = length(delta);
  if (size < 0.01) return [];
  const covered = unite(index.nearby(expand(bounds([a, b]), ROAD_GAP)).map((edge) => {
    const parallel = dot(delta, edge.unit);
    if (Math.abs(parallel) / size < ROAD_ANGLE) return null;
    const offset = minus(a, edge.a);
    return restrict(restrict([0, 1], dot(offset, edge.unit), parallel, 0, edge.size),
      cross(offset, edge.unit), cross(delta, edge.unit), -ROAD_GAP, ROAD_GAP);
  }));
  return scopeIntervals(a, delta, boxes).flatMap(([low, high]) => {
    const gaps = [];
    let cursor = low;
    for (const [start, end] of covered) {
      if (end <= cursor || start >= high) continue;
      if (start > cursor) gaps.push([cursor, start]);
      cursor = Math.max(cursor, end);
    }
    if (cursor < high) gaps.push([cursor, high]);
    return gaps;
  });
}

function mergeRoads(baseline, candidates, boxes, nodes) {
  const roads = { main: baseline.main.slice(), local: baseline.local.slice() };
  const index = segmentIndex([...roads.main, ...roads.local]);
  const audit = [];
  for (const { group, way } of candidates) {
    const fragments = [];
    for (const [a, b] of lineEdges(wayPoints(way, nodes))) {
      for (const [start, end] of uncovered(project(a), project(b), boxes, index)) {
        const interpolate = (t) => pointAt(a, b, t).map((value) => Number(value.toFixed(7)));
        const p = interpolate(start), q = interpolate(end);
        if (samePoint(p, q)) continue;
        const last = fragments.at(-1);
        if (last && samePoint(last.at(-1), p)) last.push(q);
        else fragments.push([p, q]);
      }
    }
    let metresAdded = 0, pathsAdded = 0;
    for (const line of fragments) {
      const metres = lineEdges(line.map(project)).reduce((sum, [a, b]) => sum + length(minus(a, b)), 0);
      if (metres < MIN_ROAD_LENGTH) continue;
      roads[group].push(line);
      index.add(line);
      metresAdded += metres;
      pathsAdded++;
    }
    audit.push({ osmId: way.id, highway: way.tags.highway, layer: group, pathsAdded,
      metresAdded: Number(metresAdded.toFixed(1)) });
  }
  return { roads, audit };
}

function pointToEdge(p, a, b) {
  const edge = minus(b, a);
  const fraction = Math.max(0, Math.min(1, dot(minus(p, a), edge) / dot(edge, edge)));
  return length(minus(p, pointAt(a, b, fraction)));
}

function summarize(background, stops) {
  const shapes = background.buildings.map(([, ring]) => polygon(ring));
  const exactRings = new Set(shapes.filter(Boolean)
    .map(({ edges }) => edges.map((edge) => edge.map(String).sort().join('/')).sort().join('|')));
  const near = stops.filter(({ name }) => NEAR_STOPS.includes(name)).map(({ name, id, lon, lat }) => {
    const p = project(position(lon, lat));
    const distances = shapes.map((shape, index) => {
      const xy = shape?.xy ?? background.buildings[index][1].map(project);
      const ring = shape?.edges ?? lineEdges([...xy, xy[0]]);
      if (shape) {
        const cuts = cutAtY(ring, p[1]);
        for (let i = 0; i < cuts.length; i += 2) {
          if (cuts[i] <= p[0] && cuts[i + 1] >= p[0]) return 0;
        }
      }
      return Math.min(...ring.filter(([a, b]) => !samePoint(a, b)).map(([a, b]) => pointToEdge(p, a, b)));
    });
    return { name, id, nearestM: Number(Math.min(...distances).toFixed(1)),
      counts: Object.fromEntries(NEAR_METRES.map((radius) => [radius,
        distances.reduce((stats, distance, i) => {
          if (distance <= radius) {
            stats.buildings++;
            if (background.buildings[i][0] === DEFAULT_M) stats.at10m++;
          }
          return stats;
        }, { buildings: 0, at10m: 0 })])),
      roadPathsWithin250m: Object.fromEntries(['main', 'local'].map((layer) => [layer,
        background[layer].filter((line) => lineEdges(line.map(project))
          .some(([a, b]) => !samePoint(a, b) && pointToEdge(p, a, b) <= NEAR_METRES[0])).length])),
    };
  });
  return {
    buildings: background.buildings.length,
    at10m: background.buildings.filter(([height]) => height === DEFAULT_M).length,
    invalidRings: shapes.filter((shape) => !shape).length,
    duplicateRings: shapes.filter(Boolean).length - exactRings.size,
    vertices: background.buildings.reduce((sum, [, ring]) => sum + ring.length, 0),
    buildingBounds: bounds(background.buildings.flatMap(([, ring]) => ring)),
    main: background.main.length, local: background.local.length, near,
  };
}

export function mergeBackground(baseline, extracts, stops = []) {
  for (const key of ['water', 'parks', 'riverLines', 'main', 'local']) {
    if (key === 'riverLines' && baseline[key] === undefined) continue;
    if (!Array.isArray(baseline[key])) throw new Error(`Expected background.${key} array`);
    for (const line of baseline[key]) {
      if (!Array.isArray(line) || line.length < 2) throw new Error(`Invalid background.${key} geometry`);
      line.forEach(validatePoint);
    }
  }
  for (const [height, ring] of baseline.buildings) {
    if (!Number.isFinite(height) || height <= 0 || !Array.isArray(ring) || ring.length < 3) {
      throw new Error('Invalid background.buildings entry');
    }
    ring.forEach(validatePoint);
  }

  const nodes = new Map(latest(extracts.flatMap(({ osm }) => [...osm.node.values()])).map((row) => [row.id, row]));
  const ways = latest(extracts.flatMap(({ osm }) => [...osm.way.values()]));
  const relations = latest(extracts.flatMap(({ osm }) => [...osm.relation.values()]));
  const boxes = extracts.map(({ osm: { box } }) => [...project(box.slice(0, 2)), ...project(box.slice(2))]);
  const rejected = relations.filter(building).map(({ id }) => ({ osmId: id, action: 'unsupported-building-relation' }));
  const candidates = ways.filter(building).flatMap((way) => {
    const points = wayPoints(way, nodes);
    const shape = way.refs.length >= 4 && way.refs[0] === way.refs.at(-1) ? polygon(points) : null;
    const action = !shape ? 'invalid-source-footprint' : shape.area < AREA_MIN ? 'small-source-footprint'
      : !boxes.some((box) => boxesMeet(box, shape.box)) ? 'outside-request-bounds' : null;
    if (action) {
      rejected.push({ osmId: way.id, action, areaM2: shape?.area ?? null });
      return [];
    }
    return [{ ...shape, id: way.id, height: heightFromTags(way.tags) }];
  });
  const roadWays = ways.flatMap((way) => {
    const highway = way.tags.highway;
    if (way.tags.area === 'yes' || !highway || (!MAIN.has(highway) && !LOCAL.has(highway))) return [];
    return [{ group: MAIN.has(highway) ? 'main' : 'local', way }];
  }).sort((a, b) => Number(a.group === 'local') - Number(b.group === 'local')
    || Number(WALKWAYS.has(a.way.tags.highway)) - Number(WALKWAYS.has(b.way.tags.highway))
    || byId(a.way, b.way));
  const merged = mergeBuildings(baseline.buildings, candidates);
  const { roads, audit } = mergeRoads(baseline, roadWays, boxes, nodes);
  const sources = extracts.map(({ filename, sha256, osm }) => ({
    filename, sha256, bounds: osm.box,
    url: `https://api.openstreetmap.org/api/0.6/map?bbox=${osm.box.join(',')}`,
  })).sort((a, b) => a.filename.localeCompare(b.filename, 'en'));
  const background = { ...baseline, ...roads, buildings: merged.buildings,
    source: { ...baseline.source, osmOverlay: { sources, floorsMetres: FLOORS_M, defaultMetres: DEFAULT_M,
      heights: merged.provenance } } };
  const before = summarize(baseline, stops), after = summarize(background, stops);
  if (after.invalidRings > before.invalidRings || after.duplicateRings > before.duplicateRings) {
    throw new Error('Merge introduced invalid or duplicate building outlines');
  }
  return { background, audit: { before, after, sources,
    thresholds: { footprintM2: AREA_MIN, minIou: MIN_IOU, ambiguousFractionOfSmaller: CONFLICT_FRACTION,
      roadToleranceM: ROAD_GAP, roadAngleDegrees: 15, minRoadFragmentM: MIN_ROAD_LENGTH,
      floorHeightM: FLOORS_M, defaultHeightM: DEFAULT_M },
    uniqueOsmWays: ways.length, uniqueOsmHighwayWays: ways.filter(({ tags }) => tags.highway).length,
    uniqueBuildingWays: ways.filter(building).length, uniqueBuildingHeightKinds: count(ways.filter(building)
      .map(({ tags }) => heightFromTags(tags).kind)),
    sourceCounts: extracts.map(({ filename, osm }) => ({
      filename, nodes: osm.node.size, ways: osm.way.size, relations: osm.relation.size,
      buildingWays: [...osm.way.values()].filter(building).length,
      buildingHeightKinds: count([...osm.way.values()].filter(building).map(({ tags }) => heightFromTags(tags).kind)),
      highwayWays: [...osm.way.values()].filter(({ tags }) => tags.highway).length,
      lastBuildingEditUTC: [...osm.way.values()].filter(building).map(({ timestamp }) => timestamp).sort().at(-1) ?? null,
      lastEditUTC: [osm.node, osm.way, osm.relation].flatMap((records) => [...records.values()])
        .map(({ timestamp }) => timestamp).sort().at(-1) ?? null,
    })),
    buildingActions: count([...rejected, ...merged.audit].map(({ action }) => action)),
    provenanceCounts: count(Object.values(merged.provenance).map(({ kind }) => kind)),
    roadCandidates: roadWays.length, roadWaysAddingPaths: audit.filter(({ pathsAdded }) => pathsAdded > 0).length,
    roadMetresAdded: Number(audit.reduce((sum, { metresAdded }) => sum + metresAdded, 0).toFixed(1)),
    buildingRows: [...rejected, ...merged.audit], roadRows: audit } };
}

function main() {
  const { values } = parseArgs({ options: {
    background: { type: 'string' }, network: { type: 'string' },
    osm: { type: 'string', multiple: true }, output: { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('Usage: node scripts/merge-osm-background.mjs --background FILE [--network FILE] --osm MAP.osm ... [--output NEW_FILE]');
    return;
  }
  if (!values.background || !values.osm?.length) throw new Error('Supply --background and at least one --osm file');
  const baseline = readFileSync(values.background);
  const extracts = values.osm.map((file) => {
    const bytes = readFileSync(file);
    return { filename: basename(file), sha256: SHA(bytes), osm: parseOsm(bytes.toString('utf8')) };
  });
  const stops = values.network ? JSON.parse(readFileSync(values.network)).stops : [];
  if (!Array.isArray(stops)) throw new Error('Expected network.stops array');
  const { background, audit } = mergeBackground(JSON.parse(baseline), extracts, stops);
  const bytes = Buffer.from(`${JSON.stringify(background)}\n`);
  if (values.output) writeFileSync(values.output, bytes, { flag: 'wx' });
  console.log(JSON.stringify({ ...audit,
    input: { sha256: SHA(baseline), bytes: baseline.length },
    output: { sha256: SHA(bytes), bytes: bytes.length, path: values.output ?? null },
  }, null, 2));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
