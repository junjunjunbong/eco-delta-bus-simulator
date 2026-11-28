import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';

const ROUTE_ID = '2100051191';
const ROUTE_LABELS = new Set([ROUTE_ID, '강서구15-1', '강서15-1']);
const CORE_COLUMNS = ['노선번호', '정류장순서', '정류장코드', '정류장명',
  '선탑건수합계', '후탑건수합계', '승차합계', '하차합계'];
const AMBIGUOUS_COLUMN = '오전1시30분_승차합계';
const EXTENSION_STOPS = ['BSB518980000', 'BSB519000000'];
const HALF_HOURS = Array.from({ length: 48 }, (_, index) => {
  const startMinute = index * 30;
  const hour = Math.floor(startMinute / 60);
  const period = hour < 12 ? '오전' : '오후';
  const label = `${period}${hour % 12 || 12}시${index % 2 ? '30' : '00'}분`;
  return {
    startMinute,
    board: `${label}_승차건수(선탑_후탑)`,
    alight: `${label}_하차건수`,
  };
});

function parseCsv(csv) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  let closedQuote = false;

  for (let offset = 0; offset < csv.length; offset += 1) {
    const ch = csv[offset];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (csv[offset + 1] === '"') {
        cell += ch;
        offset += 1;
      } else {
        quoted = false;
        closedQuote = true;
      }
    } else if (ch === ',' || ch === '\r' || ch === '\n') {
      row.push(cell.trim());
      cell = '';
      closedQuote = false;
      if (ch === ',') continue;
      if (row.some(Boolean) || row.length > 1) rows.push(row);
      row = [];
      if (ch === '\r' && csv[offset + 1] === '\n') offset += 1;
    } else if (closedQuote || (ch === '"' && cell !== '')) {
      throw new Error(`CSV ${rows.length + 1}번째 레코드의 따옴표 형식이 잘못되었습니다.`);
    } else if (ch === '"') {
      quoted = true;
    } else {
      cell += ch;
    }
  }
  if (quoted) throw new Error('CSV에 닫히지 않은 따옴표가 있습니다.');
  if (row.length || cell || closedQuote) rows.push([...row, cell.trim()]);
  return rows;
}

function parseCount(value, column, record) {
  if (value === undefined || value === '') return null;
  const parsed = Number(value.replaceAll(',', ''));
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(value) || !Number.isSafeInteger(parsed)) {
    throw new Error(`CSV ${record}번째 레코드의 ${column}은 0 이상의 정수여야 합니다.`);
  }
  return parsed;
}

function normalize(csv, stopIds, stopMap) {
  const [header = [], ...rows] = parseCsv(csv.replace(/^\uFEFF/, ''));
  const columns = new Map(header.map((column, index) => [column, index]));
  if (columns.size !== header.length) throw new Error('CSV에 중복 컬럼이 있습니다.');

  const required = [...CORE_COLUMNS, ...HALF_HOURS.flatMap(({ startMinute, board, alight }) =>
    startMinute === 90 && columns.has(AMBIGUOUS_COLUMN) ? [board] : [board, alight])];
  for (const column of required) {
    if (!columns.has(column)) throw new Error(`필수 컬럼이 없습니다. ${column}`);
  }

  const seenSequences = new Set();
  const stops = [];
  for (const [index, row] of rows.entries()) {
    const record = index + 2;
    if (row.length !== header.length) throw new Error(`CSV ${record}번째 레코드의 컬럼 수가 다릅니다.`);
    const value = (column) => row[columns.get(column)];
    const routeLabel = value('노선번호');
    if (!ROUTE_LABELS.has(routeLabel.replace(/\s/g, ''))) continue;

    const count = (column) => parseCount(value(column), column, record);
    const sequence = count('정류장순서');
    const sourceStopCode = value('정류장코드');
    const sourceStopName = value('정류장명');
    if (sequence === null || !sourceStopCode || !sourceStopName) {
      throw new Error(`CSV ${record}번째 레코드의 정류장 식별 정보가 비어 있습니다.`);
    }
    if (seenSequences.has(sequence)) throw new Error(`대상 노선의 정류장순서 ${sequence}가 중복됩니다.`);
    seenSequences.add(sequence);
    stops.push({
      routeLabel, sequence, sourceStopCode, sourceStopName,
      stopId: stopIds.has(sourceStopCode) ? sourceStopCode : stopMap.get(sourceStopCode) ?? null,
      totals: {
        boardings: count('승차합계'), alightings: count('하차합계'),
        '선탑건수합계': count('선탑건수합계'), '후탑건수합계': count('후탑건수합계'),
      },
      halfHours: HALF_HOURS.map(({ startMinute, board, alight }) => ({
        startMinute, boardings: count(board), alightings: count(alight),
      })),
      ...(columns.has(AMBIGUOUS_COLUMN) && {
        unclassified: { [AMBIGUOUS_COLUMN]: value(AMBIGUOUS_COLUMN) || null },
      }),
    });
  }
  if (!stops.length) throw new Error(`대상 노선 ${ROUTE_ID}(강서구15-1) 행을 찾지 못했습니다.`);
  stops.sort((a, b) => a.sequence - b.sequence);

  const matchedIds = new Set(stops.map(({ stopId }) => stopId));
  return {
    schema: 'data.go.kr:15123610', routeId: ROUTE_ID, timeZone: 'Asia/Seoul', binMinutes: 30,
    coverage: {
      sourceStopRows: stops.length,
      unmappedSequences: stops.filter(({ stopId }) => stopId === null).map(({ sequence }) => sequence),
      missingNetworkStopIds: [...stopIds].filter((id) => !matchedIds.has(id)),
      missingExtensionStopIds: EXTENSION_STOPS.filter((id) => !matchedIds.has(id)),
    },
    stops,
  };
}

function selfTest() {
  const header = [...CORE_COLUMNS, ...HALF_HOURS.flatMap(({ startMinute, board, alight }) =>
    [board, startMinute === 90 ? AMBIGUOUS_COLUMN : alight])];
  const values = (route, sequence, code) => new Map([
    ['노선번호', route], ['정류장순서', sequence], ['정류장코드', code],
    ['정류장명', '가상, "정류장"\nA'], ['승차합계', '1,204'],
    ['오전7시00분_승차건수(선탑_후탑)', '0'], ['오전7시30분_승차건수(선탑_후탑)', '4'],
    ['오전7시30분_하차건수', '2'], ['오전12시00분_하차건수', '5'],
    ['오후12시00분_하차건수', '8'], [AMBIGUOUS_COLUMN, '9'],
  ]);
  const makeCsv = (...lines) => '\uFEFF' + [header.join(','), ...lines.map((line) =>
    header.map((column) => `"${(line.get(column) ?? '').replaceAll('"', '""')}"`).join(','))].join('\r\n');
  const [first, second] = EXTENSION_STOPS;
  const ids = new Set([first, second]);
  const map = new Map([['00123', first]]);
  const original = values('강서구 15-1', '1', '00123');
  const result = normalize(makeCsv(values('15-1', '9', first), values(ROUTE_ID, '2', second), original,
    values('강서15-1', '3', '00124')), ids, map);
  assert.deepEqual(result.stops.map(({ stopId }) => stopId), [first, second, null]);
  assert.deepEqual(result.coverage.unmappedSequences, [3]);
  assert.deepEqual(result.coverage.missingExtensionStopIds, []);
  assert.deepEqual(normalize(makeCsv(original), ids, map).coverage.missingExtensionStopIds, [second]);
  const [stop] = result.stops;
  assert.equal(stop.sourceStopCode, '00123');
  assert.equal(stop.sourceStopName, '가상, "정류장"\nA');
  assert.equal(stop.totals.boardings, 1204);
  assert.deepEqual(stop.halfHours[14], { startMinute: 420, boardings: 0, alightings: null });
  assert.deepEqual(stop.halfHours[15], { startMinute: 450, boardings: 4, alightings: 2 });
  assert.equal(stop.halfHours[0].alightings, 5);
  assert.equal(stop.halfHours[24].alightings, 8);
  assert.equal(stop.halfHours[3].alightings, null);
  assert.equal(stop.unclassified[AMBIGUOUS_COLUMN], '9');
  assert.throws(() => normalize(makeCsv(values('15-1', '1', first)), ids, map), /행을 찾지/);
  assert.throws(() => normalize(makeCsv(original, original), ids, map), /중복/);
  assert.throws(() => normalize(makeCsv(new Map(original).set('승차합계', '-1')), ids, map), /정수/);
  assert.throws(() => normalize('노선,교통카드건수합계\n15-1,42', ids, map), /필수 컬럼/);
  console.log('승하차 변환 합성 스모크 테스트 통과');
}

function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    'self-test': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    encoding: { type: 'string', default: 'utf-8' }, 'stop-map': { type: 'string' },
  } });
  if (values.help) {
    console.log('사용법: node scripts/import-ridership.mjs [--encoding utf-8|euc-kr] [--stop-map stops.json] <원본.csv>');
    console.log('합성 테스트: node scripts/import-ridership.mjs --self-test');
    return;
  }
  if (values['self-test'] && !positionals.length) return selfTest();
  if (positionals.length !== 1 || values['self-test']) throw new Error('입력 CSV를 하나 지정하십시오.');
  if (!['utf-8', 'euc-kr'].includes(values.encoding)) throw new Error('인코딩은 utf-8 또는 euc-kr입니다.');

  const network = JSON.parse(readFileSync(new URL('../data/network.json', import.meta.url), 'utf8'));
  const stopIds = new Set(network.stops.map(({ id }) => id));
  const stopMap = new Map();
  if (values['stop-map']) {
    const sourceMap = JSON.parse(readFileSync(values['stop-map'], 'utf8'));
    if (!sourceMap || Array.isArray(sourceMap) || typeof sourceMap !== 'object') {
      throw new Error('정류장 대조표는 원본 코드에서 시뮬레이터 ID로 연결하는 JSON 객체여야 합니다.');
    }
    for (const [code, id] of Object.entries(sourceMap)) {
      if (!code || !stopIds.has(id) || (stopIds.has(code) && code !== id)) {
        throw new Error(`정류장 대조표의 원본 코드 ${code}에 대응하는 시뮬레이터 ID가 잘못되었습니다.`);
      }
      stopMap.set(code, id);
    }
  }

  const [file] = positionals;
  const bytes = readFileSync(file);
  const csv = new TextDecoder(values.encoding, { fatal: true }).decode(bytes);
  const result = normalize(csv, stopIds, stopMap);
  const source = { file: basename(file), sha256: createHash('sha256').update(bytes).digest('hex'),
    encoding: values.encoding };
  console.log(JSON.stringify({ source, ...result }, null, 2));
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
