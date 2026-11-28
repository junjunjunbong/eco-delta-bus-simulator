// All times use the service-day clock (minutes since midnight).
const COHORT_START = 420;
const COHORT_END = 540;
const BOARDING_CUTOFF = 720;
const BEFORE_START = 2;
const DEFAULT_BEFORE_WALK_MINUTES = 9;
const DIRECTIONS = ['outbound', 'inbound'];
const MODEL = Object.freeze({
  routeId: '15-1',
  fleetSize: 3,
  // The first scheduled outbound trip can reach Hadan for the first inbound
  // departure in both supplied timetables under the assumed running time.
  initialOutboundVehicles: 3,
  capacity: 32,
  cruiseKmh: 25,
  minimumLegMinutes: 0.35,
  terminalRecoveryMinutes: 1.5,
  originBoardingMinutes: 1.5,
  minimumStopDwellMinutes: 0.15,
  maximumStopDwellMinutes: 1.5,
  boardingMinutes: 2.5 / 60,
  alightingMinutes: 1.2 / 60,
  longWaitMinutes: 15,
});

// Synthetic rider counts by original stop, excluding the Hadan destination.
// Demand is generated once and the source rider/arrival pairs survive all variants.
const BASE_RIDERS = [15, 12, 12, 8, 8, 7, 7, 6, 6, 5, 5, 5, 4];
const ARRIVAL_BANDS = [
  { from: 420, to: 450, share: 0.15 },
  { from: 450, to: 470, share: 0.26 },
  { from: 470, to: 495, share: 0.35 },
  { from: 495, to: 520, share: 0.17 },
  { from: 520, to: 540, share: 0.07 },
];

function sourceArrival(fraction) {
  for (const { from, to, share } of ARRIVAL_BANDS) {
    if (fraction < share || to === COHORT_END) {
      return from + (to - from) * fraction / share;
    }
    fraction -= share;
  }
}

function makeDemand(factor) {
  return BASE_RIDERS.flatMap((count, origin) =>
    Array.from({ length: Math.round(count * factor) }, (_, index) => ({
      origin,
      // An irrational step gives even coverage as each origin adds more riders.
      sourceAt: sourceArrival(((index + 1) * 0.61803398875 + origin * 0.41421356237) % 1),
    })),
  );
}

function segmentKm([lonA, latA], [lonB, latB]) {
  const radians = Math.PI / 180;
  const haversine = Math.sin((latB - latA) * radians / 2) ** 2
    + Math.cos(latA * radians) * Math.cos(latB * radians)
      * Math.sin((lonB - lonA) * radians / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(Math.min(1, haversine)));
}

function legTimes(network) {
  if (!Array.isArray(network?.stops) || !Array.isArray(network.legs)
      || network.stops.length !== BASE_RIDERS.length + 1
      || network.legs.length !== network.stops.length - 1) {
    throw new RangeError('Expected 14 ordered stops and 13 connecting legs.');
  }
  const speeds = network.legCruiseKmh;
  if (speeds !== undefined && (!Array.isArray(speeds) || speeds.length !== network.legs.length)) {
    throw new RangeError('Expected one cruise speed entry per leg.');
  }
  return network.legs.map((points, index) => {
    if (!Array.isArray(points) || points.length < 2 || !points.every((point) =>
      Array.isArray(point) && point.length === 2 && point.every(Number.isFinite))) {
      throw new TypeError('Each leg needs at least two finite [lon, lat] points.');
    }
    const speed = speeds?.[index] ?? MODEL.cruiseKmh;
    if (!Number.isFinite(speed) || speed <= 0) {
      throw new RangeError(`Expected a positive cruise speed for leg ${index + 1}.`);
    }
    const distance = points.slice(1).reduce(
      (km, point, pointIndex) => km + segmentKm(points[pointIndex], point), 0,
    );
    return Math.max(MODEL.minimumLegMinutes, 60 * distance / speed);
  });
}

function readSchedule(network, variant) {
  return Object.fromEntries(DIRECTIONS.map((direction) => {
    const minutes = network.schedules?.[variant]?.[direction];
    if (!Array.isArray(minutes) || !minutes.every((time) => Number.isFinite(time) && time >= 0)) {
      throw new TypeError(`Expected nonnegative departure minutes for ${variant}.${direction}.`);
    }
    return [direction, [...minutes].sort((a, b) => a - b)];
  }));
}

function summarize(people) {
  const boarded = people.filter((person) => person.boardAt !== null);
  const completed = boarded.filter((person) => person.arrivedAt !== null);
  const eligible = people.filter((person) => person.firstTrip !== null);
  const firstBoarded = eligible.filter((person) => person.boardTrip === person.firstTrip).length;
  const average = (list, measure) => list.length
    ? list.reduce((sum, person) => sum + measure(person), 0) / list.length
    : null;
  const wait = (person) => Math.max(0, (person.boardAt ?? BOARDING_CUTOFF) - person.queueAt);
  const missedFirst = (person) => person.firstTrip !== null && person.boardTrip !== person.firstTrip;

  return {
    total: people.length,
    boarded: boarded.length,
    arrived: completed.length,
    averageWalk: average(people, (person) => Math.min(person.walk, BOARDING_CUTOFF - person.sourceAt)),
    averageWait: average(boarded, wait),
    averageWaitAll: average(people, wait),
    averageTotal: average(completed, (person) => person.arrivedAt - person.sourceAt),
    firstBoardRate: people.length ? firstBoarded / people.length : null,
    firstBoardOpportunityRate: eligible.length ? firstBoarded / eligible.length : null,
    firstBoarded,
    firstBoardOpportunities: eligible.length,
    missedFirst: eligible.length - firstBoarded,
    longWait: people.filter((person) => wait(person) >= MODEL.longWaitMinutes).length,
    missedOrLongWait: people.filter((person) =>
      missedFirst(person) || wait(person) >= MODEL.longWaitMinutes || person.boardAt === null,
    ).length,
    unserved: people.length - boarded.length,
  };
}

function simulate(id, startStop, schedule, durations, sourceDemand, walkTimes) {
  const hadan = durations.length;
  const people = sourceDemand.map(({ origin, sourceAt }) => {
    const walk = origin < startStop ? walkTimes.byOrigin[origin] : 0;
    return {
      group: origin < BEFORE_START ? 'new' : 'existing',
      sourceAt, walk, stop: Math.max(startStop, origin), queueAt: sourceAt + walk,
      firstTrip: null, boardTrip: null, boardAt: null, arrivedAt: null,
    };
  });
  const lines = Array.from({ length: hadan }, () => []);
  const active = Array.from({ length: hadan }, () => []);
  const vehicles = Array.from({ length: MODEL.fleetSize }, (_, index) => ({
    id: `bus-${index + 1}`,
    terminal: index < MODEL.initialOutboundVehicles ? 'outbound' : 'inbound',
    readyAt: 0,
  }));
  const pending = { outbound: [], inbound: [] };
  const trips = [];
  const queues = [];
  const dispatches = DIRECTIONS.flatMap((direction) =>
    schedule[direction].map((scheduled, slot) => ({
      id: `${id}:${MODEL.routeId}:${direction}:${slot + 1}`,
      direction, slot, scheduled, vehicleId: null, status: null,
    })).filter(({ scheduled }) => scheduled <= BOARDING_CUTOFF),
  ).sort((a, b) => a.scheduled - b.scheduled);
  const events = [];
  const PRIORITY = { boarded: 0, queue: 1, ready: 2, open: 2, visit: 2, dispatch: 3, close: 3 };
  let simulationStart = COHORT_START;
  let simulationEnd = BOARDING_CUTOFF;

  // The small event calendar is stored in reverse time/priority order for pop().
  // Equal-priority events are processed in insertion order.
  function push(time, type, data) {
    const priority = PRIORITY[type];
    let low = 0;
    let high = events.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      const other = events[middle];
      if (other.time > time || (other.time === time && other.priority > priority)) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    events.splice(low, 0, { time, priority, type, data });
  }

  function serve(stop, time) {
    const line = lines[stop];
    for (const visit of active[stop]) {
      const { trip } = visit;
      const finish = time + MODEL.boardingMinutes;
      if (!line.length || trip.riders.length >= MODEL.capacity || time < visit.busyUntil
          || time > BOARDING_CUTOFF || finish > visit.hardClose + 1e-8) continue;
      // Leaving the queue reserves the physical seat through boarding and the ride.
      const person = line.shift();
      person.boardAt = time;
      person.boardTrip = trip.output.id;
      trip.riders.push(person);
      queues.push({ time, stop, delta: -1, group: person.group });
      visit.row.boardingStarts.push(time);
      visit.busyUntil = Math.min(finish, visit.hardClose);
      push(visit.busyUntil, 'boarded', visit);
    }
  }

  function openVisit(trip, stop, time, origin = false) {
    const { output, riders } = trip;
    const outbound = output.direction === 'outbound';
    const terminal = stop === (outbound ? hadan : startStop);
    const alighted = outbound && terminal ? riders.length : 0;
    const row = { stop, at: time, depart: null, onboard: riders.length, boarded: 0, alighted, boardingStarts: [] };
    output.visits.push(row);

    if (alighted) {
      riders.forEach((person, index) => {
        person.arrivedAt = time + (index + 1) * MODEL.alightingMinutes;
      });
      riders.length = 0;
    }

    const minClose = origin
      ? output.scheduled
      : time + Math.max(MODEL.minimumStopDwellMinutes, alighted * MODEL.alightingMinutes);
    const visit = {
      trip, row, minClose, busyUntil: time,
      hardClose: origin ? output.scheduled : time + MODEL.maximumStopDwellMinutes,
      takesRiders: outbound && !terminal,
      terminal,
      arrivalLoad: row.onboard,
    };
    if (visit.takesRiders) {
      active[stop].push(visit);
      if (time <= BOARDING_CUTOFF) {
        for (const person of lines[stop]) person.firstTrip ??= output.id;
      }
      serve(stop, time);
    }
    if (!origin) push(minClose, 'close', visit);
    return visit;
  }

  function closeVisit(visit, time) {
    const { trip, row } = visit;
    if (row.depart !== null || time < visit.busyUntil) return;
    if (visit.takesRiders) {
      serve(row.stop, time);
      if (time < visit.busyUntil) return;
      const present = active[row.stop];
      present.splice(present.indexOf(visit), 1);
    }
    row.depart = time;
    row.onboard = trip.riders.length;
    row.boarded = row.onboard - visit.arrivalLoad + row.alighted;

    if (visit.terminal) {
      trip.output.readyAt = time + MODEL.terminalRecoveryMinutes;
      push(trip.output.readyAt, 'ready', trip);
      return;
    }
    const step = trip.output.direction === 'outbound' ? 1 : -1;
    const next = row.stop + step;
    push(time + durations[Math.min(row.stop, next)], 'visit', { trip, stop: next });
  }

  function reserveVehicle(direction, time) {
    // Only buses that have finished the previous trip and recovery appear here.
    const waiting = pending[direction];
    while (waiting.length) {
      const plan = waiting[0];
      const available = vehicles.filter((vehicle) => vehicle.terminal === direction)
        .sort((a, b) => a.readyAt - b.readyAt || a.id.localeCompare(b.id));
      const vehicle = available[0];
      if (!vehicle) return;
      waiting.shift();
      vehicle.terminal = null;
      const { dispatch } = plan;
      dispatch.vehicleId = vehicle.id;
      const output = {
        id: dispatch.id, direction, vehicleId: vehicle.id, scheduled: dispatch.scheduled,
        readyAt: null, visits: [],
      };
      plan.visit = openVisit(
        { output, vehicle, riders: [] }, direction === 'outbound' ? startStop : hadan, time, true,
      );
    }
  }

  for (const dispatch of dispatches) {
    const plan = { dispatch, visit: null };
    const opens = dispatch.direction === 'outbound'
      ? Math.max(0, dispatch.scheduled - MODEL.originBoardingMinutes)
      : dispatch.scheduled;
    simulationStart = Math.min(simulationStart, opens);
    push(opens, 'open', plan);
    push(dispatch.scheduled, 'dispatch', plan);
  }
  for (const person of people) {
    if (person.queueAt <= BOARDING_CUTOFF) push(person.queueAt, 'queue', person);
  }

  while (events.length) {
    const { time, type, data } = events.pop();
    simulationEnd = Math.max(simulationEnd, time);
    switch (type) {
      case 'open':
        pending[data.dispatch.direction].push(data);
        reserveVehicle(data.dispatch.direction, time);
        break;
      case 'dispatch': {
        const { dispatch, visit } = data;
        if (visit) {
          dispatch.status = 'operated';
          closeVisit(visit, time);
          trips.push(visit.trip.output);
        } else {
          const waiting = pending[dispatch.direction];
          waiting.splice(waiting.indexOf(data), 1);
          dispatch.status = 'cancelled_no_vehicle';
        }
        break;
      }
      case 'visit':
        openVisit(data.trip, data.stop, time);
        break;
      case 'close':
        closeVisit(data, time);
        break;
      case 'ready': {
        const { output, vehicle } = data;
        vehicle.terminal = output.direction === 'outbound' ? 'inbound' : 'outbound';
        vehicle.readyAt = time;
        reserveVehicle(vehicle.terminal, time);
        break;
      }
      case 'queue': {
        const { stop } = data;
        const first = active[stop][0];
        if (first) data.firstTrip = first.trip.output.id;
        lines[stop].push(data);
        queues.push({ time, stop, delta: 1, group: data.group });
        serve(stop, time);
        break;
      }
      case 'boarded':
        serve(data.row.stop, time);
        if (time >= data.minClose) push(time, 'close', data);
        break;
    }
  }

  const skipped = (direction) => dispatches.filter((dispatch) =>
    dispatch.direction === direction && dispatch.status === 'cancelled_no_vehicle',
  ).length;
  const skippedByDirection = { outbound: skipped('outbound'), inbound: skipped('inbound') };
  return {
    id, routeId: MODEL.routeId, trips, queues, dispatches,
    metrics: {
      ...summarize(people),
      skippedDepartures: skippedByDirection.outbound + skippedByDirection.inbound,
      skippedByDirection,
      plannedDepartures: dispatches.length,
      groups: {
        new: summarize(people.filter(({ group }) => group === 'new')),
        existing: summarize(people.filter(({ group }) => group === 'existing')),
      },
    },
    assumptions: {
      ...MODEL, beforeWalkMinutes: walkTimes.fallback, beforeWalkMinutesByOrigin: [...walkTimes.byOrigin],
      cohortStart: COHORT_START, cohortEnd: COHORT_END,
      boardingCutoff: BOARDING_CUTOFF, simulationStart, simulationEnd,
      syntheticDemand: true, baseRidersByOrigin: [...BASE_RIDERS],
    },
  };
}

function findTunedRun(after, schedule, simulateAfter) {
  let best = null;
  let shift = null;
  let evaluated = 0;
  for (const [slot, from] of schedule.outbound.entries()) {
    if (from < COHORT_START || from >= COHORT_END) continue;
    const previous = schedule.outbound[slot - 1] ?? -Infinity;
    const next = schedule.outbound[slot + 1] ?? Infinity;
    for (const offset of [-2, 2, -4, 4, -6, 6]) {
      const to = from + offset;
      if (to < COHORT_START || to >= COHORT_END || to <= previous || to >= next) continue;

      const outbound = [...schedule.outbound];
      outbound[slot] = to;
      const candidate = simulateAfter('tuned', { ...schedule, outbound });
      evaluated += 1;
      const result = candidate.metrics;
      const baseline = after.metrics;
      if (result.groups.new.arrived < baseline.groups.new.arrived
          || result.groups.existing.arrived < baseline.groups.existing.arrived
          || DIRECTIONS.some((direction) =>
            result.skippedByDirection[direction] > baseline.skippedByDirection[direction])
          || result.missedOrLongWait >= baseline.missedOrLongWait) continue;

      if (!best || result.missedOrLongWait < best.metrics.missedOrLongWait
          || (result.missedOrLongWait === best.metrics.missedOrLongWait
            && (result.averageWaitAll < best.metrics.averageWaitAll
              || (result.averageWaitAll === best.metrics.averageWaitAll
                && Math.abs(offset) < Math.abs(shift.to - shift.from))))) {
        best = candidate;
        shift = { direction: 'outbound', slot, from, to };
      }
    }
  }
  const tuned = best ?? simulateAfter('tuned', schedule);
  const affectedAfter = after.metrics.missedOrLongWait;
  const affectedTuned = tuned.metrics.missedOrLongWait;
  const clock = (time) => {
    const seconds = Math.round(time * 60);
    const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60];
    if (seconds % 60) parts.push(seconds % 60);
    return parts.map((part) => String(part).padStart(2, '0')).join(':');
  };
  tuned.tuning = {
    status: shift ? 'modeled_improvement' : 'keep_schedule',
    shift, evaluated, affectedAfter, affectedTuned,
    label: shift
      ? `하단역 방면 ${clock(shift.from)} → ${clock(shift.to)} · 모의 불편 승객(미탑승·첫 버스 놓침·15분 이상 대기) ${affectedAfter} → ${affectedTuned}명`
      : '검토한 출발 시각에서 개선 조건을 충족한 편이 없어 개편 시간표를 유지합니다.',
  };
  return tuned;
}

/**
 * Compare the same synthetic origin cohort across the published before/after
 * schedules and a one-slot after candidate. Source arrivals span [420, 540).
 *
 * Both termini share three buses. A trip leaves on its scheduled minute or is
 * canceled if its origin has no ready bus. Buses change terminals on scheduled
 * trips. A trip's first visit can start with pre-boarding, and each visit shows
 * load at departure. Queue deltas mark joining and starting to board and retain
 * the rider's source group, including walkers who join at stop 2. Trips finish
 * after the 12:00 dispatch and boarding cutoff when needed.
 *
 * firstBoardRate divides first-bus boardings by the whole cohort.
 * firstBoardOpportunityRate uses only riders who saw an outbound bus. Wait is
 * measured among boarded riders in averageWait and includes censored platform
 * wait in averageWaitAll. averageTotal covers completed door-to-Hadan journeys.
 * Empty averages/rates are null. Skipped departures count canceled slots from
 * both directions through 12:00. Tuning scores riders who missed their first
 * bus, waited at least 15 minutes, or never boarded, using the same cohort.
 * For the extension origins, an explicit beforeWalkMinutes overrides stop
 * estimates. Stops without estimates retain the default walk time.
 */
export function buildRuns(network, demandFactor = 1, { beforeWalkMinutes } = {}) {
  if (!Number.isFinite(demandFactor) || demandFactor < 0) {
    throw new RangeError('Demand factor must be finite and nonnegative.');
  }
  if (beforeWalkMinutes !== undefined && (!Number.isFinite(beforeWalkMinutes) || beforeWalkMinutes < 0)) {
    throw new RangeError('Before walk time must be finite and nonnegative.');
  }

  const durations = legTimes(network);
  const fallbackWalkMinutes = beforeWalkMinutes ?? DEFAULT_BEFORE_WALK_MINUTES;
  const walkTimes = {
    fallback: fallbackWalkMinutes,
    byOrigin: network.stops.slice(0, BEFORE_START).map((stop) => {
      const minutes = beforeWalkMinutes ?? stop?.beforeWalk?.minutes ?? fallbackWalkMinutes;
      if (!Number.isFinite(minutes) || minutes < 0) {
        throw new RangeError('Expected a finite, nonnegative stop walk time.');
      }
      return minutes;
    }),
  };
  const beforeSchedule = readSchedule(network, 'before');
  const afterSchedule = readSchedule(network, 'after');
  const demand = makeDemand(demandFactor);
  const simulateAfter = (id, schedule) =>
    simulate(id, 0, schedule, durations, demand, walkTimes);

  const before = simulate('before', BEFORE_START, beforeSchedule, durations, demand, walkTimes);
  const after = simulateAfter('after', afterSchedule);
  const tuned = findTunedRun(after, afterSchedule, simulateAfter);
  return { before, after, tuned };
}
