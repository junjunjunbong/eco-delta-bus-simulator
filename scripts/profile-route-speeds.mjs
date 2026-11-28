import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const classKmh = { main: 28, local: 18, unmatched: 25 };
const classes = Object.keys(classKmh);
const matchDistanceM = 20;
const sampleSpacingM = 8;
const maxAngleDeg = 35;
const earthRadiusM = 6_371_000;
const radians = Math.PI / 180;

// Match the constants in the original simulator at main 48bebcb.
const baselineBackgroundRef = '48bebcb7e14269638c0660810e41c83301d05bec:data/background.json';
const baselineKmh = 25;
const minLegMinutes = 0.35;
const minStopDwellMinutes = 0.15;
const terminalRecoveryMinutes = 1.5;

const trafficFiles = {
  links: '15041723_busan_links',
  detail: '15041721_busan_detail_speed',
  corridor: '15041717_busan_vds_speed',
  linked: '15041720_busan_linked_speed',
};
const roadColumns = ['구간명', '시점', '종점'];
const trafficColumns = {
  links: ['링크번호', '링크명', '시점', '종점'],
  detail: ['가공일시', ...roadColumns, '속도(시속)'],
  corridor: ['가공일시', '구간명', '속도(시속)'],
  linked: ['가공일시', ...roadColumns, '수집기관', '속도(시속)', '통행량(대수)'],
};
const checkedRoads = [
  '에코대로', '에코서로', '에코중앙대로', '에코델타1로', '에코델타2로', '에코델타3로', '에코델타4로',
  '에코델타5로', '에코델타6로', '제도로', '공항로', '낙동남로', '낙동대로', '을숙도대로',
];
const directionalSections = [
  { source: 'detail', direction: 'towardHadan', fields: ['낙동남로', '낙동강하구둑교량', '한주아파트'] },
  { source: 'detail', direction: 'towardHadan', fields: ['낙동남로', '한주아파트', '하단교차로'] },
  { source: 'detail', direction: 'fromHadan', fields: ['낙동남로', '하단교차로', '한주아파트'] },
  { source: 'detail', direction: 'fromHadan', fields: ['낙동남로', '한주아파트', '낙동강하구둑교량'] },
  { source: 'detail', direction: 'towardHadan', fields: ['낙동대로', '하단교차로', '하단역11번출구'] },
  { source: 'detail', direction: 'fromHadan', fields: ['낙동대로', '하단역11번출구', '하단교차로'] },
  { source: 'corridor', direction: 'towardHadan', fields: ['낙동강하구둑(동측)-하단교차로'] },
  { source: 'corridor', direction: 'fromHadan', fields: ['하단교차로 - 낙동강하구둑(동측)'] },
];

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function* csvRecords(csv) {
  // A quoted field can contain commas, escaped quotes, and line breaks.
  const fieldPattern = /("(?:[^"]|"")*"|[^,"\r\n"]*)(,|\r\n?|\n|$)/gy;
  let row = [];
  let offset = 0;
  while (offset < csv.length) {
    const match = fieldPattern.exec(csv);
    assert(match, `Invalid CSV at character ${offset}.`);
    const [, field, delimiter] = match;
    offset = fieldPattern.lastIndex;
    row.push((field.startsWith('"') ? field.slice(1, -1).replaceAll('""', '"') : field).trim());
    if (delimiter === ',' && offset < csv.length) continue;
    if (delimiter === ',') row.push('');
    if (row.length > 1 || row[0]) yield row;
    row = [];
  }
}

function speedSummary(observations) {
  if (!observations.length) return { count: 0 };
  const speeds = observations.map(([, speed]) => speed).sort((a, b) => a - b);
  const middle = Math.floor(speeds.length / 2);
  return {
    count: speeds.length,
    minKmh: speeds[0],
    medianKmh: speeds.length % 2 ? speeds[middle] : (speeds[middle - 1] + speeds[middle]) / 2,
    maxKmh: speeds.at(-1),
    below28Count: speeds.filter((speed) => speed < classKmh.main).length,
  };
}

function collectTraffic(rawDir, source, observationDate) {
  const stem = trafficFiles[source];
  const csv = `${stem}.csv`;
  const catalog = `${stem}.catalog.json`;
  const bytes = readFileSync(join(rawDir, csv));
  const catalogBytes = readFileSync(join(rawDir, catalog));
  const metadata = JSON.parse(catalogBytes.toString('utf8'));
  const columns = trafficColumns[source];
  assert.equal(String(metadata.identifier), stem.slice(0, 8), `Wrong catalog ID for ${csv}.`);
  assert.deepEqual(metadata.variableMeasured.map(({ name }) => name), columns, `Unexpected catalog schema for ${csv}.`);
  const catalogDate = metadata.alternateName.replace(/^.*_(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
  assert(/^\d{4}-\d{2}-\d{2}$/.test(catalogDate), `Missing catalog edition date for ${csv}.`);
  const date = observationDate ?? catalogDate;
  const hasTime = source !== 'links';
  const speedIndex = columns.indexOf('속도(시속)');
  const records = csvRecords(new TextDecoder('euc-kr', { fatal: true }).decode(bytes));
  const header = records.next().value;
  assert.deepEqual(header, columns, `Unexpected CSV columns for ${csv}.`);

  const rowKeys = new Set();
  const fullRows = new Set();
  const linkIds = new Map();
  const uniqueLinkIds = new Set();
  const times = new Set();
  const morningTimes = new Set();
  const rowsByDate = {};
  const checkedRoadRows = Object.fromEntries(checkedRoads.map((name) => [name, 0]));
  const sections = directionalSections.filter((section) => section.source === source)
    .map((section) => ({ ...section, observations: new Map() }));
  const selected = new Map(sections.map((section) => [JSON.stringify(section.fields), section]));
  let count = 0;
  let morningRows = 0;
  let invalidOrNonpositiveSpeeds = 0;

  for (const row of records) {
    count += 1;
    assert.equal(row.length, columns.length, `Unexpected field count in ${csv} at record ${count + 1}.`);
    fullRows.add(JSON.stringify(row));
    const name = row[1];
    if (Object.hasOwn(checkedRoadRows, name)) checkedRoadRows[name] += 1;
    if (!hasTime) {
      const id = row[0];
      const key = JSON.stringify(row.slice(1));
      rowKeys.add(key);
      uniqueLinkIds.add(id);
      if (!linkIds.has(key)) linkIds.set(key, []);
      linkIds.get(key).push(id);
      continue;
    }

    const [timestamp] = row;
    assert(/^\d{4}-\d{2}-\d{2} (?:[01]\d|2[0-3]):[0-5]\d$/.test(timestamp), `Unexpected timestamp in ${csv}.`);
    const day = timestamp.slice(0, 10);
    const clock = timestamp.slice(11);
    rowsByDate[day] = (rowsByDate[day] ?? 0) + 1;
    times.add(timestamp);
    const isMorning = day === date && clock >= '07:00' && clock < '09:00';
    if (isMorning) {
      morningRows += 1;
      morningTimes.add(timestamp);
    }
    const speed = Number(row[speedIndex]);
    rowKeys.add(JSON.stringify(row.slice(0, speedIndex)));
    if (!Number.isFinite(speed) || speed <= 0) {
      invalidOrNonpositiveSpeeds += 1;
      continue;
    }
    if (!isMorning) continue;
    const section = selected.get(JSON.stringify(row.slice(1, speedIndex)));
    if (!section) continue;
    const previous = section.observations.get(timestamp);
    assert(previous === undefined || previous === speed, `Conflicting selected speeds in ${csv} at ${timestamp}.`);
    section.observations.set(timestamp, speed);
  }

  const sortedTimes = [...times].sort();
  const editionWeekday = new Intl.DateTimeFormat('en', { weekday: 'long', timeZone: 'UTC' })
    .format(new Date(`${catalogDate}T00:00:00Z`));
  return {
    file: {
      csv, csvSha256: sha256(bytes), bytes: bytes.length,
      catalog, catalogSha256: sha256(catalogBytes), url: metadata.url, title: metadata.name,
      catalogDate, editionWeekday, published: metadata.datePublished,
      updateFrequency: metadata.additionalProperty.find(({ name }) => name === '업데이트 주기')?.value,
      columns, rows: count, duplicateRows: count - fullRows.size, duplicateKeys: count - rowKeys.size,
      checkedRoadRows,
      ...(hasTime ? {
        rowsByDate, firstTimestamp: sortedTimes[0], lastTimestamp: sortedTimes.at(-1), timestamps: times.size,
        morningRows, morningTimestamps: morningTimes.size, invalidOrNonpositiveSpeeds,
      } : { uniqueLinkIds: uniqueLinkIds.size }),
    },
    linkIds,
    sections,
  };
}

function trafficAudit(rawDir, observationDate) {
  const datasets = Object.fromEntries(Object.keys(trafficFiles).map((source) =>
    [source, collectTraffic(rawDir, source, observationDate)]));
  const date = observationDate ?? datasets.detail.file.catalogDate;
  if (!observationDate) {
    assert(Object.values(datasets).every(({ file }) => file.catalogDate === date), 'Catalog editions differ.');
  }
  const candidates = Object.values(datasets).flatMap(({ sections }) =>
    sections.map(({ source, direction, fields, observations }) => {
      const series = [...observations].sort(([a], [b]) => a.localeCompare(b));
      return {
        source, direction, fields,
        linkIds: source === 'detail' ? datasets.links.linkIds.get(JSON.stringify(fields)) ?? [] : [],
        combined: speedSummary(series),
        byHour: Object.fromEntries(['07', '08'].map((hour) => [hour,
          speedSummary(series.filter(([timestamp]) => timestamp.slice(11, 13) === hour))])),
        series,
      };
    }));
  const repeatedSeries = candidates.flatMap((section, index) => candidates.slice(0, index)
    .filter((other) => section.source === other.source && section.direction === other.direction
      && section.series.length > 0 && JSON.stringify(section.series) === JSON.stringify(other.series))
    .map((other) => ({ source: section.source, direction: section.direction, first: other.fields, second: section.fields })));
  return {
    observationDate: date,
    timeZone: 'Asia/Seoul',
    window: '07:00-09:00 (end exclusive)',
    files: Object.fromEntries(Object.entries(datasets).map(([source, { file }]) => [source, file])),
    candidates,
    repeatedSeries,
  };
}

function distanceM([lonA, latA], [lonB, latB]) {
  const haversine = Math.sin((latB - latA) * radians / 2) ** 2
    + Math.cos(latA * radians) * Math.cos(latB * radians)
    * Math.sin((lonB - lonA) * radians / 2) ** 2;
  return 2 * earthRadiusM * Math.asin(Math.sqrt(Math.min(1, haversine)));
}

function makeProjection([originLon, originLat]) {
  const metersPerDegree = earthRadiusM * radians;
  const lonScale = metersPerDegree * Math.cos(originLat * radians);
  return ([lon, lat]) => [(lon - originLon) * lonScale, (lat - originLat) * metersPerDegree];
}

function segments(points, project) {
  const projected = points.map(project);
  return projected.slice(1).flatMap(([endX, endY], index) => {
    const [startX, startY] = projected[index];
    const dx = endX - startX;
    const dy = endY - startY;
    const lengthM = Math.hypot(dx, dy);
    return lengthM > 0 ? [{ startX, startY, endX, endY, dx, dy, lengthM, index }] : [];
  });
}

function roadSegments(background, project) {
  return ['main', 'local'].flatMap((kind) => background[kind].flatMap((line) =>
    segments(line, project).map((segment) => ({
      ...segment,
      kind,
      minX: Math.min(segment.startX, segment.endX),
      maxX: Math.max(segment.startX, segment.endX),
      minY: Math.min(segment.startY, segment.endY),
      maxY: Math.max(segment.startY, segment.endY),
    }))));
}

function roadAt(x, y, route, roads, radiusM) {
  let kind = 'unmatched';
  let bestDistance2 = radiusM ** 2;
  const minCosine = Math.cos(maxAngleDeg * radians);
  for (const road of roads) {
    if (x < road.minX - radiusM || x > road.maxX + radiusM
        || y < road.minY - radiusM || y > road.maxY + radiusM) continue;
    const parallel = Math.abs(route.dx * road.dx + route.dy * road.dy)
      / (route.lengthM * road.lengthM);
    if (parallel < minCosine) continue;
    const fraction = ((x - road.startX) * road.dx + (y - road.startY) * road.dy)
      / road.lengthM ** 2;
    const nearest = Math.min(1, Math.max(0, fraction));
    const distance2 = (x - road.startX - nearest * road.dx) ** 2
      + (y - road.startY - nearest * road.dy) ** 2;
    // If both classes have the exact same distance, keep main (indexed first).
    if (distance2 < bestDistance2 || (distance2 === bestDistance2 && kind === 'unmatched')) {
      bestDistance2 = distance2;
      kind = road.kind;
    }
  }
  return kind;
}

function runMinutes(distance, kmh) {
  return Math.max(minLegMinutes, 60 * distance / 1000 / kmh);
}

function profileLeg(points, project, roads, radiusM) {
  const classMeters = { main: 0, local: 0, unmatched: 0 };
  let meters = 0;
  for (const route of segments(points, project)) {
    const length = distanceM(points[route.index], points[route.index + 1]);
    const samples = Math.ceil(length / sampleSpacingM);
    meters += length;
    for (let sample = 0; sample < samples; sample += 1) {
      const fraction = (sample + 0.5) / samples;
      const x = route.startX + fraction * route.dx;
      const y = route.startY + fraction * route.dy;
      classMeters[roadAt(x, y, route, roads, radiusM)] += length / samples;
    }
  }
  assert(meters > 0, 'Each route leg must have positive length.');
  const weightedTime = classes.reduce((total, kind) => total + classMeters[kind] / classKmh[kind], 0);
  const cruiseKmh = Math.round(10 * meters / weightedTime) / 10;
  return {
    meters,
    classMeters,
    cruiseKmh,
    baselineMinutes: runMinutes(meters, baselineKmh),
    modeledMinutes: runMinutes(meters, cruiseKmh),
  };
}

function scheduleCheck(schedule, legs) {
  assert.equal(schedule.outbound.length, schedule.inbound.length);
  // Paired rows are published departure slots, without a common vehicle ID.
  const morningSlots = schedule.outbound.flatMap((outbound, index) =>
    outbound <= 720 ? [{ outbound, inbound: schedule.inbound[index],
      gap: schedule.inbound[index] - outbound }] : []);
  const commuteSlots = morningSlots.filter(({ outbound }) => outbound >= 420 && outbound < 540);
  assert(commuteSlots.length > 0, 'Expected departures in the 07:00–09:00 window.');
  const minDepartureGap = Math.min(...morningSlots.map(({ gap }) => gap));
  const minCommuteGap = Math.min(...commuteSlots.map(({ gap }) => gap));
  const minDwellAndRecovery = legs.length * minStopDwellMinutes + terminalRecoveryMinutes;
  const scenarios = [
    ['baseline', (leg) => leg.baselineMinutes],
    ['modeled', (leg) => leg.modeledMinutes],
    ['allSpeeds15PercentSlower', (leg) => runMinutes(leg.meters, 0.85 * leg.cruiseKmh)],
  ];
  const times = Object.fromEntries(scenarios.map(([name, legDuration]) => {
    const drivingMinutes = legs.reduce((sum, leg) => sum + legDuration(leg), 0);
    const earliestReady = drivingMinutes + minDwellAndRecovery;
    return [name, {
      drivingMinutes,
      earliestReady,
      slackAtShortestGap: minDepartureGap - earliestReady,
      slackAtShortestCommuteGap: minCommuteGap - earliestReady,
    }];
  }));
  return { morningSlots, commuteSlots, minDepartureGap, minCommuteGap, minDwellAndRecovery, times };
}

function selfTest() {
  assert.deepEqual([...csvRecords('id,"시,점","다""음"\r\n2,끝,\n')],
    [['id', '시,점', '다"음'], ['2', '끝', '']]);
  assert.deepEqual(speedSummary([['07:00', 22], ['07:15', 31], ['07:30', 44], ['07:45', 36]]),
    { count: 4, minKmh: 22, medianKmh: 33.5, maxKmh: 44, below28Count: 1 });
  const scale = radians * earthRadiusM;
  const point = (x, y) => [x / scale, y / scale];
  const project = makeProjection(point(0, 0));
  const roadMap = { main: [[point(0, 0), point(120, 0)]], local: [[point(120, 5), point(120, 125)]] };
  const roads = roadSegments(roadMap, project);
  const mixed = profileLeg([point(0, 5), point(120, 5), point(120, 125)], project, roads, 20);
  assert.equal(mixed.cruiseKmh, 21.9);
  assert(Math.abs(mixed.classMeters.main - mixed.classMeters.local) < 1e-6);
  assert.equal(mixed.classMeters.unmatched, 0);
  assert(Math.abs(mixed.modeledMinutes - 60 * 0.24 / mixed.cruiseKmh) < 1e-9);
  const perpendicular = profileLeg([point(40, -10), point(40, 10)], project, roads, 20);
  assert.equal(perpendicular.cruiseKmh, classKmh.unmatched);
  assert.equal(perpendicular.modeledMinutes, minLegMinutes);
  const reverse = profileLeg([point(120, 0), point(0, 0)], project, roads, 20);
  assert.equal(reverse.cruiseKmh, classKmh.main);
}

const { values: options } = parseArgs({
  options: {
    json: { type: 'boolean' },
    'self-test': { type: 'boolean' },
    background: { type: 'string' },
    network: { type: 'string' },
    'raw-dir': { type: 'string' },
    date: { type: 'string' },
  },
});
assert(!options.date || (options['raw-dir'] && /^\d{4}-\d{2}-\d{2}$/.test(options.date)),
  '--date requires --raw-dir and a date in YYYY-MM-DD format.');
selfTest();
if (options['self-test']) {
  console.log('Geometry, CSV, and speed summary smoke tests passed.');
} else {
  const readInput = (path) => readFileSync(path === '-' ? 0 : path);
  assert(!(options.background === '-' && options.network === '-'), 'Only one input may read from stdin.');
  const networkBytes = readInput(options.network ?? new URL('../data/network.json', import.meta.url));
  // The visual background may include pedestrian paths. Profile the original road classes by default.
  const backgroundBytes = options.background === undefined
    ? execFileSync('git', ['show', baselineBackgroundRef], {
      cwd: new URL('../', import.meta.url), maxBuffer: 10 * 1024 ** 2,
    })
    : readInput(options.background);
  const network = JSON.parse(networkBytes);
  const background = JSON.parse(backgroundBytes);
  assert.equal(network.legs.length, 13);
  assert.equal(network.stops.length, network.legs.length + 1);
  const project = makeProjection(network.legs[0][0]);
  const roads = roadSegments(background, project);
  const legs = network.legs.map((points, index) => {
    const leg = profileLeg(points, project, roads, matchDistanceM);
    const classified = Object.values(leg.classMeters).reduce((sum, meters) => sum + meters, 0);
    assert(Math.abs(classified - leg.meters) < 1e-6);
    return {
      index,
      from: network.stops[index].name,
      to: network.stops[index + 1].name,
      ...leg,
      sensitivityKmh: [12, 30].map((radiusM) => profileLeg(points, project, roads, radiusM).cruiseKmh),
    };
  });
  const schedule = {
    before: scheduleCheck(network.schedules.before, legs.slice(2)),
    after: scheduleCheck(network.schedules.after, legs),
  };
  const inputs = {
    backgroundSource: options.background ?? baselineBackgroundRef,
    backgroundSha256: sha256(backgroundBytes),
    networkSha256: sha256(networkBytes),
    roadLines: { main: background.main.length, local: background.local.length },
  };
  const legCruiseKmh = legs.map((leg) => leg.cruiseKmh);
  const traffic = options['raw-dir'] ? trafficAudit(options['raw-dir'], options.date) : undefined;
  if (options.json) {
    console.log(JSON.stringify({
      inputs, classKmh, matchDistanceM, sampleSpacingM, maxAngleDeg, legs, schedule, legCruiseKmh, traffic,
    }, null, 2));
  } else {
    console.table(legs.map((leg) => ({
      leg: leg.index + 1,
      from: leg.from,
      to: leg.to,
      meters: Math.round(leg.meters),
      ...Object.fromEntries(classes.map((kind) => [kind, (100 * leg.classMeters[kind] / leg.meters).toFixed(1)])),
      cruiseKmh: leg.cruiseKmh,
      baselineMinutes: leg.baselineMinutes.toFixed(2),
      modeledMinutes: leg.modeledMinutes.toFixed(2),
      '12m / 30m km/h': leg.sensitivityKmh.join(' / '),
    })));
    for (const [variant, value] of Object.entries(schedule)) {
      console.log(variant, 'paired-slot gaps:', value.morningSlots.map(({ gap }) => gap).join(', '));
      console.log(variant, '07:00–09:00 paired-slot gaps:', value.commuteSlots.map(({ gap }) => gap).join(', '));
      console.table(value.times);
    }
    console.log('legCruiseKmh:', JSON.stringify(legCruiseKmh));
    if (traffic) {
      console.log(`Road vehicle speeds in km/h for ${traffic.observationDate}, ${traffic.window} (${traffic.timeZone})`);
      console.table(Object.values(traffic.files).map((file) => ({
        file: file.csv, rows: file.rows, first: file.firstTimestamp, last: file.lastTimestamp,
        morningRows: file.morningRows,
      })));
      console.table(traffic.candidates.map(({ source, direction, fields, linkIds, combined, byHour }) => ({
        source, direction, section: fields.join(' | '), linkIds: linkIds.join(', '), ...combined,
        '07:00-07:59 median': byHour['07'].medianKmh, '08:00-08:59 median': byHour['08'].medianKmh,
      })));
      for (const { first, second } of traffic.repeatedSeries) {
        console.log('Identical timestamp-speed series:', first.join(' | '), 'and', second.join(' | '));
      }
    }
  }
}
