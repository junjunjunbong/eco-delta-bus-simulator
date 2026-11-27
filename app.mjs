import { TransitMap, WAITING_LEVELS } from "./map.mjs";
import { buildRuns } from "./simulation.mjs";

const byId = id => document.getElementById(id);
const state = { run: "after", group: "all", selection: null, time: Number(byId("time").value), playing: false };
const scenarioName = { before: "개편 전", after: "3월 20일 개편", tuned: "오전 배차 조정" };
const range = byId("time");
const timeLabel = byId("time-display");
const play = byId("play");
const integer = new Intl.NumberFormat("ko-KR");
const decimal = new Intl.NumberFormat("ko-KR", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const emptyMap = { parks: [], water: [], local: [], main: [], buildings: [] };
let network, runs, map, lastTick, animationFrame, lastPanelKey;

function clock(time) {
  const minute = Math.floor(time + 0.00001);
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

function makeElement(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function replayAt(run, time) {
  const active = [];
  const { boardingMinutes, alightingMinutes } = run.assumptions;
  let arrived = 0;
  for (const trip of run.trips) {
    const { visits } = trip;
    const end = visits.at(-1);
    if (time < visits[0].at) continue;
    const alighted = time < end.at ? 0 : Math.min(end.alighted,
      Math.floor((time - end.at + 1e-8) / alightingMinutes));
    arrived += alighted;
    if (time > end.depart) continue;
    const index = visits.findLastIndex(visit => visit.at <= time);
    const visit = visits[index], next = visits[index + 1];
    const moving = next && time > visit.depart;
    const boarded = visit.boardingStarts.filter(start => start + boardingMinutes <= time + 1e-8).length;
    const onboard = visit.onboard - visit.boarded + boarded + visit.alighted - (visit === end ? alighted : 0);
    active.push({ id: trip.vehicleId, direction: trip.direction, from: visit.stop,
      to: moving ? next.stop : visit.stop, next: next?.stop,
      progress: moving ? (time - visit.depart) / (next.at - visit.depart) : 0,
      onboard, scheduled: trip.scheduled });
  }
  return { active, arrived };
}

function waitingAt(run, time) {
  const counts = network.stops.map(() => 0);
  for (const event of run.queues) {
    if (event.time > time) break;
    counts[event.stop] += event.delta;
  }
  return counts;
}

function viewMetrics({ metrics }) {
  return state.group === "all" ? metrics : metrics.groups[state.group];
}

function renderMetrics() {
  const run = runs[state.run];
  const reference = state.run === "after" ? "before" : "after";
  const m = viewMetrics(run), b = viewMetrics(runs[reference]);
  const percent = value => value === null ? null : value * 100;
  const entries = [
    ["정류장까지 추가 도보", m.averageWalk, b.averageWalk, "분", false],
    ["탑승 승객 평균 대기", m.averageWait, b.averageWait, "분", false],
    ["첫 버스 탑승률", percent(m.firstBoardRate), percent(b.firstBoardRate), "%", true],
    ["하단역까지 평균 이동", m.averageTotal, b.averageTotal, "분", false],
  ];
  const items = entries.map(([label, value, old, unit, higherIsBetter]) => {
    const row = makeElement("div", undefined, "metric");
    const main = makeElement("div", undefined, "metric-main");
    const num = makeElement("strong", Number.isFinite(value) ? decimal.format(value) : "—");
    if (Number.isFinite(value)) num.append(makeElement("small", unit));
    main.append(makeElement("span", label), num);
    const detail = makeElement("div", undefined, "metric-compare");
    if (Number.isFinite(value) && Number.isFinite(old)) {
      const delta = Math.round((value - old) * 10) / 10;
      detail.append(`${scenarioName[reference]} 대비`);
      const suffix = unit === "%" ? "%p" : unit;
      detail.append(makeElement("b", delta === 0 ? "차이 없음" : `${delta > 0 ? "+" : "−"}${decimal.format(Math.abs(delta))}${suffix}`,
        (higherIsBetter ? delta < 0 : delta > 0) ? "worse" : ""));
    } else detail.textContent = "해당 지표의 표본 없음";
    row.append(main, detail);
    return row;
  });
  byId("metrics").replaceChildren(...items);
  byId("comparison-note").textContent = `07:00–09:00 출발 수요 · 하단역 도착 ${integer.format(m.arrived)} / ${integer.format(m.total)}명`;
  const notes = [];
  if (state.run === "tuned" && run.tuning) {
    notes.push(typeof run.tuning === "string" ? run.tuning : run.tuning.label ?? "같은 편수로 오전 출발 시각을 비교했습니다.");
  }
  if (run.metrics.skippedDepartures > 0) notes.push(`가정한 차량 수와 운행시간에서 미출발 ${run.metrics.skippedDepartures}편`);
  byId("dispatch-note").textContent = notes.join(" · ");
}

function stopDetails(run, counts, time, index) {
  const serves = state.run !== "before" || index >= 2;
  let next = Infinity;
  for (const trip of run.trips) {
    if (trip.direction !== "outbound") continue;
    for (const visit of trip.visits) {
      if (visit.stop === index && visit.at >= time) next = Math.min(next, visit.at);
    }
  }
  if (!serves) return ["개편 전 노선에서는 정차하지 않습니다."];
  const lines = [`현재 대기 ${integer.format(counts[index])}명`];
  if (index !== network.stops.length - 1) {
    lines.push(Number.isFinite(next) ? `하단역 방면 다음 차량 ${clock(next)}` : "모의 구간 내 후속 차량 없음");
  }
  return lines;
}

function renderDetail(run, counts, active, time) {
  const panel = byId("detail-panel");
  const selection = state.selection;
  panel.hidden = !selection;
  if (!selection) return;
  const { kind, id } = selection;
  const isStop = kind === "stop";
  const title = isStop ? network.stops[id].name : `${Number(id.split("-").at(-1))}호차`;
  const vehicle = isStop ? null : active.find(item => item.id === id);
  const lines = isStop ? stopDetails(run, counts, time, id) : [];
  if (vehicle) {
    const toHadan = vehicle.direction === "outbound";
    lines.push(`${toHadan ? "하단역 방면" : "에코델타시티 방면"} · ${clock(vehicle.scheduled)} 출발`);
    lines.push(`차내 ${vehicle.onboard}명 / 가정 정원 ${run.assumptions.capacity}명`);
    if (vehicle.next !== undefined) lines.push(`다음 정류장 ${network.stops[vehicle.next].name}`);
  } else if (!isStop) lines.push("이 시각에는 운행 중이 아닙니다.");
  const key = [title, ...lines].join("|");
  if (key === lastPanelKey) return;
  lastPanelKey = key;
  byId("detail-title").textContent = title;
  byId("detail-body").replaceChildren(...lines.map((line, index) => makeElement("p", line, index ? "next" : "")));
}

function renderTime() {
  const run = runs[state.run];
  const time = state.time;
  const display = clock(time);
  range.value = String(time);
  range.setAttribute("aria-valuetext", display);
  timeLabel.textContent = display;
  const { active, arrived } = replayAt(run, time);
  const counts = waitingAt(run, time);
  byId("vehicle-count").textContent = active.length;
  byId("onboard-count").textContent = integer.format(active.reduce((sum, vehicle) => sum + vehicle.onboard, 0));
  byId("arrived-count").textContent = integer.format(arrived);
  byId("waiting-count").textContent = integer.format(counts.reduce((sum, count) => sum + count, 0));
  renderDetail(run, counts, active, time);
  map?.update({ before: state.run === "before", selection: state.selection, active, counts });
}

function selectMapItem(selection) {
  state.selection = selection;
  byId("stop-select").value = selection?.kind === "stop" ? String(selection.id) : "";
  renderTime();
}

function setPressed(container, key, value) {
  for (const button of container.querySelectorAll(`button[data-${key}]`)) {
    button.setAttribute("aria-pressed", String(button.dataset[key] === value));
  }
}

function setPlaying(playing) {
  state.playing = playing;
  if (!playing) cancelAnimationFrame(animationFrame);
  play.setAttribute("aria-pressed", String(playing));
  play.setAttribute("aria-label", playing ? "일시정지" : "재생");
  play.firstElementChild.textContent = playing ? "Ⅱ" : "▶";
}

function tick(now) {
  if (!state.playing) return;
  const minutesPerSecond = Number(byId("speed").value) / 60;
  const elapsed = lastTick === undefined ? 0 : Math.min((now - lastTick) / 1000, 0.2);
  lastTick = now;
  state.time = Math.min(Number(range.max), state.time + elapsed * minutesPerSecond);
  renderTime();
  if (state.time < Number(range.max)) animationFrame = requestAnimationFrame(tick);
  else setPlaying(false);
}

function populatedDialog() {
  const assumptions = [
    "노선의 정류장 순서와 종점 시간표는 실제 공고 자료입니다. 지도는 공개 공간 데이터를 사용합니다. 높이 자료가 없으면 기본값을 적용하고, 버스 위치는 구간별 주행시간으로 보간합니다.",
    "정류장별 도착 수요, 차량 배치·정원, 보행과 주행시간은 가정입니다. 오전 하단역 방면의 같은 가상 승객을 세 운행안에 적용합니다. 추가 도보는 개편 전 연장 구간 주민에게 가정한 9분입니다.",
    "첫 버스 탑승률은 집단 전체 승객 중 첫 승차 기회에 탄 비율입니다. 평균 대기는 탑승 승객, 평균 이동은 하단역 도착 승객을 기준으로 계산합니다.",
    "재생은 07:00–09:00 구간을 보여주며, 지표는 이 시간대에 출발한 승객의 정오까지 탑승 및 하단역 도착 결과를 집계합니다.",
  ];
  const body = byId("sources-body");
  body.append(makeElement("h3", "데이터 해석"));
  const ul = makeElement("ul");
  for (const note of assumptions) ul.append(makeElement("li", note));
  body.append(ul, makeElement("h3", "노선·지도 자료"));
  if (network.notes?.length) {
    const notes = makeElement("ul");
    network.notes.forEach(note => notes.append(makeElement("li", note)));
    body.append(notes);
  }
  const sources = makeElement("ul");
  for (const { label, url } of network.sources ?? []) {
    if (!url.startsWith("https://")) continue;
    const link = makeElement("a", label);
    link.href = url;
    link.target = "_blank";
    link.rel = "noreferrer";
    const item = makeElement("li");
    item.append(link);
    sources.append(item);
  }
  body.append(sources);
}

async function readJson(path) {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response.json();
}

async function start() {
  const mapStatus = byId("map-status");
  const [networkData, background] = await Promise.all([
    readJson("data/network.json"),
    readJson("data/background.json").catch(error => {
      console.warn("Background map unavailable", error);
      return emptyMap;
    }),
  ]);
  network = networkData;
  runs = buildRuns(network);
  try {
    map = new TransitMap(byId("map"), byId("map-labels"), network, background, selectMapItem);
    mapStatus.hidden = true;
  } catch (error) {
    mapStatus.textContent = "이 브라우저에서 3D 지도를 열 수 없습니다. WebGL을 지원하는 브라우저에서 다시 열어 주세요.";
    console.error(error);
  }
  for (const level of WAITING_LEVELS) {
    const item = makeElement("span");
    const dot = makeElement("i", undefined, "dot");
    dot.style.setProperty("--dot", level.color);
    item.append(dot, `${level.label}명`);
    byId("queue-legend").append(item);
  }
  byId("close-detail").addEventListener("click", () => selectMapItem(null));
  byId("sources-open").addEventListener("click", () => byId("sources-dialog").showModal());
  populatedDialog();

  byId("scenario-select").addEventListener("change", ({ target }) => {
    state.run = target.value;
    byId("extension-key").hidden = state.run === "before";
    renderMetrics();
    renderTime();
  });
  byId("groups").addEventListener("click", ({ target }) => {
    if (!target.dataset.group) return;
    state.group = target.dataset.group;
    setPressed(byId("groups"), "group", state.group);
    renderMetrics();
  });
  byId("demand").addEventListener("change", ({ target }) => {
    runs = buildRuns(network, Number(target.value));
    renderMetrics();
    renderTime();
  });
  range.addEventListener("input", () => {
    state.time = Number(range.value);
    renderTime();
  });
  byId("restart").addEventListener("click", () => {
    state.time = Number(range.min);
    renderTime();
  });
  play.addEventListener("click", () => {
    if (state.playing) {
      setPlaying(false);
      return;
    }
    if (state.time >= Number(range.max)) state.time = Number(range.min);
    lastTick = undefined;
    setPlaying(true);
    animationFrame = requestAnimationFrame(tick);
  });
  byId("zoom-in").addEventListener("click", () => map?.zoom(1.25));
  byId("zoom-out").addEventListener("click", () => map?.zoom(0.8));
  const switchView = view => {
    map?.focus(view);
    byId("home-view").setAttribute("aria-pressed", String(view === "full"));
    byId("extension-view").setAttribute("aria-pressed", String(view === "extension"));
    byId("map-area").textContent = view === "extension" ? "에코델타시티" : "에코델타시티 · 하단역";
  };
  const switchMode = mode => {
    map?.setMode(mode);
    byId("view-3d").setAttribute("aria-pressed", String(mode === "3d"));
    byId("view-2d").setAttribute("aria-pressed", String(mode === "2d"));
  };
  const stopSelect = byId("stop-select");
  network.stops.forEach((stop, index) => stopSelect.append(new Option(stop.name, String(index))));
  stopSelect.addEventListener("change", ({ target }) => {
    if (target.value === "") {
      selectMapItem(null);
      return;
    }
    const id = Number(target.value);
    switchView(id <= 6 ? "extension" : "full");
    selectMapItem({ kind: "stop", id });
  });
  byId("home-view").addEventListener("click", () => switchView("full"));
  byId("extension-view").addEventListener("click", () => switchView("extension"));
  byId("view-3d").addEventListener("click", () => switchMode("3d"));
  byId("view-2d").addEventListener("click", () => switchMode("2d"));
  document.addEventListener("keydown", event => {
    if (event.code === "Space" && event.target === document.body) {
      event.preventDefault();
      play.click();
    }
  });
  renderMetrics();
  renderTime();
}

start().catch(error => {
  byId("map-status").textContent = location.protocol === "file:"
    ? "로컬 서버에서 앱을 열어 주세요. 실행 방법은 README에 있습니다."
    : "운행 데이터를 불러오지 못했습니다.";
  console.error(error);
});
