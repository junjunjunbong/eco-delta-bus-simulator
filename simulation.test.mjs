import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRuns } from './simulation.mjs';

function fixture() {
  const stops = Array.from({ length: 14 }, (_, index) => ({
    id: `fixture-${index}`, name: `Stop ${index}`, lon: 128.9 + index * 0.005, lat: 35.1,
  }));
  const legs = stops.slice(1).map(({ lon, lat }, index) =>
    [[stops[index].lon, stops[index].lat], [lon, lat]],
  );
  const outbound = Array.from({ length: 14 }, (_, index) => 384 + 20 * index);
  const inbound = outbound.map((time) => time + 10);
  return { stops, legs, schedules: { before: { outbound, inbound }, after: { outbound, inbound } } };
}

function assertRunInvariants(run, firstStop) {
  const { trips, queues, dispatches, metrics, assumptions } = run;
  const physical = new Map();
  const boardingsByStop = Array(14).fill(0);
  let boarded = 0;
  let alighted = 0;

  assert.equal(run.routeId, '15-1');
  assert.equal(new Set(dispatches.map(({ id }) => id)).size, dispatches.length);
  assert.equal(new Set(trips.map(({ id }) => id)).size, trips.length);
  assert.equal(dispatches.length, metrics.plannedDepartures);
  assert.equal(dispatches.length, trips.length + metrics.skippedDepartures);
  const tripById = new Map(trips.map((trip) => [trip.id, trip]));
  for (const dispatch of dispatches) {
    assert.match(dispatch.id, new RegExp(`^${run.id}:15-1:${dispatch.direction}:[1-9][0-9]*$`));
    const trip = tripById.get(dispatch.id);
    if (dispatch.status === 'operated') {
      assert.ok(trip);
      assert.equal(trip.scheduled, dispatch.scheduled);
      assert.equal(trip.vehicleId, dispatch.vehicleId);
    } else {
      assert.equal(dispatch.status, 'cancelled_no_vehicle');
      assert.equal(dispatch.vehicleId, null);
      assert.equal(trip, undefined);
    }
  }

  for (const { direction, vehicleId, scheduled, readyAt, visits } of trips) {
    const outbound = direction === 'outbound';
    const entry = outbound ? firstStop : 13;
    const exit = outbound ? 13 : firstStop;
    assert.match(vehicleId, /^bus-[1-3]$/);
    assert.equal(visits.length, 14 - firstStop);
    assert.equal(visits[0].stop, entry);
    assert.equal(visits[0].depart, scheduled);
    assert.equal(visits.at(-1).stop, exit);
    assert.equal(visits.at(-1).onboard, 0);
    assert.ok(readyAt > visits.at(-1).depart && readyAt <= assumptions.simulationEnd);

    const previous = physical.get(vehicleId);
    if (previous) {
      assert.notEqual(direction, previous.direction);
      assert.ok(previous.readyAt <= visits[0].at);
    } else {
      const index = Number(vehicleId.split('-')[1]);
      assert.equal(direction, index <= assumptions.initialOutboundVehicles ? 'outbound' : 'inbound');
    }
    physical.set(vehicleId, { direction, readyAt });

    for (const [index, visit] of visits.entries()) {
      const prev = visits[index - 1];
      assert.equal(visit.stop, entry + (outbound ? index : -index));
      assert.ok(Number.isFinite(visit.at) && visit.at <= visit.depart);
      assert.ok(!prev || prev.depart < visit.at);
      assert.ok(Number.isInteger(visit.onboard) && visit.onboard >= 0
        && visit.onboard <= assumptions.capacity);
      if (!outbound) assert.equal(visit.onboard, 0);
      assert.equal(visit.boardingStarts.length, visit.boarded);
      assert.ok(visit.boardingStarts.every((start, i) => start >= (visit.boardingStarts[i - 1] ?? visit.at)
        && start + assumptions.boardingMinutes <= visit.depart + 1e-8));
      assert.equal(visit.onboard, (prev?.onboard ?? 0) + visit.boarded - visit.alighted);
      boarded += visit.boarded;
      alighted += visit.alighted;
      boardingsByStop[visit.stop] += visit.boarded;
    }
  }

  const queued = Array(14).fill(0);
  const queuedByGroup = { new: 0, existing: 0 };
  let lastTime = -Infinity;
  let entries = 0;
  for (const { time, stop, delta, group } of queues) {
    assert.ok(time >= lastTime && time <= assumptions.boardingCutoff);
    assert.ok(stop >= firstStop && stop < 13);
    assert.ok(delta === 1 || delta === -1);
    lastTime = time;
    queued[stop] += delta;
    queuedByGroup[group] += delta;
    assert.ok(queued[stop] >= 0);
    assert.ok(queuedByGroup[group] >= 0);
    if (delta === 1) entries += 1;
    else boardingsByStop[stop] -= 1;
  }
  assert.deepEqual(boardingsByStop, Array(14).fill(0));
  assert.equal(entries, metrics.total);
  assert.equal(boarded, metrics.boarded);
  assert.equal(alighted, metrics.arrived);
  assert.equal(boarded, alighted);
  assert.equal(metrics.unserved, queued.reduce((sum, value) => sum + value, 0));
  for (const group of ['new', 'existing']) {
    assert.equal(metrics.groups[group].unserved, queuedByGroup[group]);
  }
  assert.equal(metrics.firstBoardRate, metrics.total ? metrics.firstBoarded / metrics.total : null);
  assert.equal(metrics.firstBoardOpportunityRate, metrics.firstBoardOpportunities
    ? metrics.firstBoarded / metrics.firstBoardOpportunities : null);
}

test('all three variants reuse a deterministic cohort and conserve riders and buses', () => {
  const network = fixture();
  const original = structuredClone(network);
  const low = buildRuns(network, 0.7);
  const normal = buildRuns(network);
  const high = buildRuns(network, 1.3);
  assert.deepEqual(network, original);
  assert.deepEqual(normal, buildRuns(network));
  assert.ok(low.after.metrics.total < normal.after.metrics.total);
  assert.ok(normal.after.metrics.total < high.after.metrics.total);
  for (const scenarios of [low, normal, high]) {
    const { before, after, tuned } = scenarios;
    for (const variant of Object.values(scenarios)) {
      assert.equal(variant.metrics.total, before.metrics.total);
      for (const group of ['new', 'existing']) {
        assert.equal(variant.metrics.groups[group].total, before.metrics.groups[group].total);
      }
      assertRunInvariants(variant, variant.id === 'before' ? 2 : 0);
    }
    assert.ok(after.trips[0].scheduled < 420);
    assert.ok(after.trips.some((trip) => trip.visits.at(-1).at > 540));

    const entries = (run, stop) => run.queues.filter(({ delta, stop: index }) =>
      delta === 1 && index === stop,
    ).map(({ time }) => time);
    const expected = [
      ...entries(after, 0).map((time) => time + 9),
      ...entries(after, 1).map((time) => time + 9),
      ...entries(after, 2),
    ].sort((a, b) => a - b);
    assert.deepEqual(entries(before, 2), expected);
    assert.deepEqual(entries(tuned, 0), entries(after, 0));
    assert.equal(before.metrics.groups.new.averageWalk, 9);
    assert.equal(after.metrics.groups.new.averageWalk, 0);
  }
  assert.equal(buildRuns(network, 1, { beforeWalkMinutes: 4 }).before.metrics.groups.new.averageWalk, 4);
});

test('per-stop walks shift the same cohort and an explicit walk time overrides both estimates', () => {
  const network = fixture();
  network.stops[0].beforeWalk = { minutes: 6 };
  network.stops[1].beforeWalk = { minutes: 12 };
  const { before, after } = buildRuns(network);
  const entries = (run, stop) => run.queues.filter(({ delta, stop: index }) =>
    delta === 1 && index === stop,
  ).map(({ time }) => time);
  assert.deepEqual(entries(before, 2), [
    ...entries(after, 0).map((time) => time + 6),
    ...entries(after, 1).map((time) => time + 12),
    ...entries(after, 2),
  ].sort((a, b) => a - b));
  assert.equal(after.metrics.averageWalk, 0);
  assertRunInvariants(before, 2);
  assert.equal(buildRuns(network, 1, { beforeWalkMinutes: 4 }).before.metrics.groups.new.averageWalk, 4);
  delete network.stops[1].beforeWalk;
  assert.deepEqual(buildRuns(network).before.assumptions.beforeWalkMinutesByOrigin, [6, 9]);
});

test('leg profiles apply in both directions and an unset entry keeps the default speed', () => {
  const network = fixture();
  network.schedules.after = { outbound: [400], inbound: [500] };
  const baseline = buildRuns(network, 0);
  network.legCruiseKmh = [12.5, ...Array(12).fill(null)];
  const runs = buildRuns(network, 0);
  assert.deepEqual(runs.before, baseline.before);
  const duration = (trip, index) => trip.visits[index + 1].at - trip.visits[index].depart;
  for (const [tripIndex, legIndex] of [[0, 0], [1, 12]]) {
    const modeled = runs.after.trips[tripIndex];
    const original = baseline.after.trips[tripIndex];
    assert.ok(Math.abs(duration(modeled, legIndex) - 2 * duration(original, legIndex)) < 1e-9);
    assert.ok(Math.abs(duration(modeled, 1) - duration(original, 1)) < 1e-9);
  }
  network.legCruiseKmh[0] = 0;
  assert.throws(() => buildRuns(network), /positive cruise speed/);
});

test('impossible departures are canceled at their scheduled terminal and time', () => {
  const network = fixture();
  const schedule = { outbound: [400, 401, 402, 403, 450], inbound: [404, 425] };
  network.schedules.before = schedule;
  network.schedules.after = schedule;

  const { after } = buildRuns(network);
  assertRunInvariants(after, 0);
  assert.deepEqual(after.dispatches.map(({ scheduled, status }) => [scheduled, status]), [
    [400, 'operated'], [401, 'operated'], [402, 'operated'],
    [403, 'cancelled_no_vehicle'], [404, 'cancelled_no_vehicle'], [425, 'operated'],
    [450, 'operated'],
  ]);
  assert.equal(after.metrics.skippedByDirection.outbound, 1);
  assert.equal(after.metrics.skippedByDirection.inbound, 1);
  assert.equal(after.trips.find(({ scheduled }) => scheduled === 450).vehicleId, 'bus-1');
});

test('tuning preserves the number of planned trips and only claims model improvements', () => {
  const { after, tuned } = buildRuns(fixture());
  const planned = (run, direction) =>
    run.dispatches.filter((trip) => direction === trip.direction).map((trip) => trip.scheduled);
  assert.deepEqual(planned(tuned, 'inbound'), planned(after, 'inbound'));
  assert.equal(tuned.metrics.plannedDepartures, after.metrics.plannedDepartures);
  assert.equal(tuned.tuning.status, 'modeled_improvement');
  const { from, to, slot } = tuned.tuning.shift;
  const outbound = planned(after, 'outbound');
  assert.equal(outbound[slot], from);
  assert.ok([2, 4, 6].includes(Math.abs(to - from)));
  outbound[slot] = to;
  assert.deepEqual(planned(tuned, 'outbound'), outbound);
  assert.ok(tuned.metrics.missedOrLongWait < after.metrics.missedOrLongWait);
  for (const group of ['new', 'existing']) {
    assert.ok(tuned.metrics.groups[group].arrived >= after.metrics.groups[group].arrived);
  }
  for (const direction of ['outbound', 'inbound']) {
    assert.ok(tuned.metrics.skippedByDirection[direction] <= after.metrics.skippedByDirection[direction]);
  }
  assert.equal(buildRuns(fixture(), 0).tuned.tuning.status, 'keep_schedule');
});

test('no available outbound visit produces censored waits and no first-bus opportunities', () => {
  const network = fixture();
  network.schedules.before = { outbound: [], inbound: [434] };
  const { before, after } = buildRuns(network, 1, { beforeWalkMinutes: 300 });
  assert.equal(before.metrics.firstBoardRate, 0);
  assert.equal(before.metrics.firstBoardOpportunityRate, null);
  assert.equal(before.metrics.firstBoardOpportunities, 0);
  assert.equal(before.metrics.averageTotal, null);
  assert.equal(before.metrics.boarded, 0);
  assert.equal(before.metrics.unserved, after.metrics.total);
  assert.equal(before.metrics.averageWait, null);
  assert.equal(before.metrics.groups.new.averageWaitAll, 0);
  assert.ok(before.metrics.groups.existing.averageWaitAll > 0);
  assert.ok(before.queues.every(({ stop, delta }) => stop > 1 && delta === 1));
});
