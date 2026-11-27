import * as THREE from "./vendor/three.module.js";
import { OrbitControls } from "./vendor/OrbitControls.js";

const COLOR = {
  land: 0xecefe6, water: 0xc8d8d8, park: 0xe0e9d9, drive: 0xe3e6d9,
  main: 0xf6f6ee, road: 0xe8ebe0, building: 0xe8e9df, edge: 0xaab5a3,
  route: 0x3c886e, branch: 0xbf743c, stop: 0x587754, bus: 0x2b6c60, white: 0xfafbf1,
};
export const WAITING_LEVELS = [
  { min: 0, label: "0-4", color: "#7f9571", ink: "#3e5738", tint: "#eaf1e5" },
  { min: 5, label: "5-9", color: "#c2942b", ink: "#754e11", tint: "#fbefc9" },
  { min: 10, label: "10-19", color: "#d37435", ink: "#863c19", tint: "#f8e2d3" },
  { min: 20, label: "20+", color: "#c85143", ink: "#8a362c", tint: "#f9dfd8" },
];

function basic(color, settings = {}) {
  return new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide, toneMapped: false, ...settings });
}

function shapeOf(points) {
  return new THREE.Shape(points.map(point => new THREE.Vector2(point.x, -point.z)));
}

function surface(ring, project, y, material) {
  const mesh = new THREE.Mesh(new THREE.ShapeGeometry(shapeOf(ring.map(project))), material);
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.y = y;
  return mesh;
}

function ribbons(paths, width, y, project, material) {
  const vertices = [];
  for (const path of paths) {
    for (let index = 1; index < path.length; index++) {
      const a = project(path[index - 1]), b = project(path[index]);
      const length = a.distanceTo(b);
      if (length < 0.01) continue;
      const dx = (b.z - a.z) * width / (2 * length);
      const dz = (a.x - b.x) * width / (2 * length);
      vertices.push(a.x + dx, y, a.z + dz, a.x - dx, y, a.z - dz, b.x - dx, y, b.z - dz,
        a.x + dx, y, a.z + dz, b.x - dx, y, b.z - dz, b.x + dx, y, b.z + dz);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(vertices, 3));
  return new THREE.Mesh(geometry, material);
}

function addBuildings(scene, buildings, project) {
  const positions = [], normals = [], outlines = [];
  for (const [height, footprint] of buildings) {
    const points = footprint.map(project);
    const geometry = new THREE.ExtrudeGeometry(shapeOf(points), { depth: height, bevelEnabled: false });
    geometry.rotateX(-Math.PI / 2);
    geometry.translate(0, 2, 0);
    positions.push(...geometry.attributes.position.array);
    normals.push(...geometry.attributes.normal.array);
    geometry.dispose();
    for (const [i, a] of points.entries()) {
      const b = points[(i + 1) % points.length];
      outlines.push(a.x, height + 2.15, a.z, b.x, height + 2.15, b.z);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  const boundary = new THREE.BufferGeometry();
  boundary.setAttribute("position", new THREE.Float32BufferAttribute(outlines, 3));
  scene.add(new THREE.Mesh(geometry, new THREE.MeshLambertMaterial({ color: COLOR.building })),
    new THREE.LineSegments(boundary, new THREE.LineBasicMaterial({
      color: COLOR.edge, transparent: true, opacity: 0.52, toneMapped: false,
    })));
}

function makeBus(id) {
  const object = new THREE.Group();
  const addBox = (w, h, length, color, x, y, z) => {
    const part = new THREE.Mesh(new THREE.BoxGeometry(w, h, length), basic(color));
    part.position.set(x, y, z);
    part.userData.pick = { kind: "vehicle", id };
    object.add(part);
  };
  addBox(10, 8, 27, COLOR.bus, 0, 5, 0);
  addBox(9, 2, 25, COLOR.white, 0, 9.5, 0);
  addBox(9, 3, 0.4, 0x426567, 0, 6.5, 13.6);
  addBox(0.3, 3, 19, 0xbfdbd3, -5.1, 6.3, 0);
  addBox(0.3, 3, 19, 0xbfdbd3, 5.1, 6.3, 0);
  const halo = new THREE.Mesh(new THREE.RingGeometry(16, 18, 28),
    basic(COLOR.bus, { opacity: 0.7, transparent: true, depthWrite: false }));
  halo.rotation.x = -Math.PI / 2;
  halo.position.y = 0.3;
  halo.visible = false;
  object.add(halo);
  object.userData.halo = halo;
  return object;
}

function measurePath(points) {
  const offsets = [0];
  for (let index = 1; index < points.length; index++) {
    offsets.push(offsets[index - 1] + points[index - 1].distanceTo(points[index]));
  }
  return { points, offsets, length: offsets.at(-1) };
}

function pointOnPath(path, ratio) {
  const distance = THREE.MathUtils.clamp(ratio, 0, 1) * path.length;
  const next = path.offsets.findIndex((offset, index) => index > 0 && offset >= distance);
  const index = next < 0 ? path.points.length - 1 : next;
  const a = path.points[index - 1], b = path.points[index];
  const span = path.offsets[index] - path.offsets[index - 1];
  return [a.clone().lerp(b, span > 0 ? (distance - path.offsets[index - 1]) / span : 0),
    Math.atan2(b.x - a.x, b.z - a.z)];
}

const queueLevel = count => WAITING_LEVELS.findLast(level => count >= level.min);
const busLabel = id => `${Number(id.split("-").at(-1))}호차`;

export class TransitMap {
  constructor(stage, labels, network, background, onSelect) {
    this.stage = stage;
    this.labels = labels;
    this.onSelect = onSelect;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(COLOR.land);
    this.camera = new THREE.PerspectiveCamera(36, 1, 10, 52000);
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.6));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.15;
    this.renderer.domElement.setAttribute("aria-label", "에코델타시티의 입체 도로와 버스 이동");
    stage.prepend(this.renderer.domElement);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.minDistance = 130;
    this.controls.maxDistance = 33000;
    this.controls.maxPolarAngle = Math.PI / 2.24;
    this.controls.minPolarAngle = 0.001;
    this.mode = "3d";
    this.view = "extension";

    const sun = new THREE.DirectionalLight(0xfffae9, 2.5);
    sun.position.set(-4000, 6800, 3400);
    this.scene.add(sun, new THREE.HemisphereLight(0xfffcf0, 0x9ba899, 2.25));
    const lons = network.stops.map(stop => stop.lon), lats = network.stops.map(stop => stop.lat);
    const lon = (Math.min(...lons) + Math.max(...lons)) / 2;
    const lat = (Math.min(...lats) + Math.max(...lats)) / 2;
    const metersLon = 111320 * Math.cos(lat * Math.PI / 180);
    this.project = ([x, y]) => new THREE.Vector3((x - lon) * metersLon, 0, (lat - y) * 110540);
    this.positions = network.stops.map(stop => this.project([stop.lon, stop.lat]));
    this.paths = network.legs.map(path => measurePath(path.map(this.project)));

    const groundGrid = new THREE.GridHelper(36000, 108, 0xd2dacd, 0xd2dacd);
    groundGrid.material.transparent = true;
    groundGrid.material.opacity = 0.28;
    groundGrid.material.toneMapped = false;
    this.scene.add(groundGrid);
    const park = basic(COLOR.park), water = basic(COLOR.water);
    for (const ring of background.parks) this.scene.add(surface(ring, this.project, 0.2, park));
    for (const ring of background.water) this.scene.add(surface(ring, this.project, 0.5, water));
    this.scene.add(
      ribbons(background.local, 6, 1, this.project, basic(COLOR.road)),
      ribbons(background.main, 18, 1.1, this.project, basic(COLOR.drive)),
      ribbons(background.main, 11, 1.3, this.project, basic(COLOR.main)),
      ribbons(background.riverLines ?? [], 29, 0.8, this.project, water));
    addBuildings(this.scene, background.buildings, this.project);

    this.branch = this.addRoute(network.legs.slice(0, 2), COLOR.branch);
    this.addRoute(network.legs.slice(2), COLOR.route);
    this.stops = network.stops.map((stop, index) => this.addStop(stop, index));
    this.buses = new Map();
    this.queueDots = new THREE.InstancedMesh(new THREE.CapsuleGeometry(1.7, 2.9, 2, 5),
      basic(0xffffff), 14 * 30);
    this.queueDots.frustumCulled = false;
    this.queueDots.count = 0;
    this.queueDots.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.scene.add(this.queueDots);
    this.dummy = new THREE.Object3D();
    this.snapshot = { before: false, selection: null, active: [], counts: [] };
    this.controls.addEventListener("change", () => this.render());
    this.renderer.domElement.addEventListener("pointerdown", event => {
      this.pointer = [event.clientX, event.clientY];
    });
    this.renderer.domElement.addEventListener("pointerup", event => this.pick(event));
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(stage);
    this.resize();
    this.focus("extension");
  }

  addRoute(legs, color) {
    const group = new THREE.Group();
    group.add(ribbons(legs, 28, 2.1, this.project, basic(COLOR.white)),
      ribbons(legs, 16, 2.3, this.project, basic(color)),
      ribbons(legs, 3, 2.5, this.project, basic(COLOR.white, { opacity: 0.54, transparent: true })));
    this.scene.add(group);
    return group;
  }

  addStop(stop, id) {
    const group = new THREE.Group();
    group.position.copy(this.positions[id]);
    group.position.y = 3;
    const base = new THREE.Mesh(new THREE.CylinderGeometry(10, 10, 1.8, 20),
      basic(id < 2 ? COLOR.branch : COLOR.stop));
    const middle = new THREE.Mesh(new THREE.CylinderGeometry(6.5, 6.5, 2.2, 18), basic(COLOR.white));
    middle.position.y = 0.6;
    const sign = new THREE.Mesh(new THREE.BoxGeometry(4, 5, 1), basic(id < 2 ? COLOR.branch : COLOR.stop));
    sign.position.set(-7, 7.5, 0);
    base.userData.pick = middle.userData.pick = sign.userData.pick = { kind: "stop", id };
    const halo = new THREE.Mesh(new THREE.CircleGeometry(16, 32),
      basic(COLOR.stop, { transparent: true, opacity: 0.25, depthWrite: false }));
    halo.rotation.x = -Math.PI / 2;
    halo.position.y = -0.1;
    halo.visible = false;
    group.add(halo, base, middle, sign);
    this.scene.add(group);
    const label = this.makeLabel("stop", id, id < 2 ? " extension" : "");
    const name = document.createElement("span"), count = document.createElement("span");
    name.className = "stop-name";
    name.textContent = stop.name;
    count.className = "count";
    label.append(name, count);
    return { group, halo, label, count, name: stop.name };
  }

  makeLabel(kind, id, className = "") {
    const label = document.createElement("button");
    label.type = "button";
    label.className = "map-label" + className;
    label.hidden = true;
    label.setAttribute("aria-pressed", "false");
    label.addEventListener("click", () => this.onSelect({ kind, id }));
    this.labels.append(label);
    return label;
  }

  resize() {
    const { clientWidth: width, clientHeight: height } = this.stage;
    if (!width || !height) return;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.focus(this.view);
  }

  focus(view) {
    this.view = view;
    const stops = view === "extension" ? this.positions.slice(0, 7) : this.positions;
    const bounds = new THREE.Box3().setFromPoints(stops);
    const center = bounds.getCenter(new THREE.Vector3());
    const size = bounds.getSize(new THREE.Vector3()).length();
    const overhead = this.mode === "2d";
    const bearing = new THREE.Vector3(overhead ? 0 : 0.37, overhead ? 1 : 0.73, overhead ? 0.002 : 0.59).normalize();
    const screenLimit = this.camera.aspect < 1 ? 0.85 : 0.9;
    let distance = size * 1.45;
    this.controls.target.copy(center);
    for (let attempt = 0; attempt < 12; attempt++) {
      this.camera.position.copy(center).addScaledVector(bearing, distance);
      this.camera.lookAt(center);
      this.camera.updateMatrixWorld();
      const visible = stops.every(point => {
        const projected = point.clone().project(this.camera);
        return Math.abs(projected.x) < screenLimit && projected.y > -0.57 && projected.y < 0.72;
      });
      if (visible) break;
      distance *= 1.11;
    }
    this.controls.enableRotate = !overhead;
    this.controls.screenSpacePanning = overhead;
    this.controls.update();
    this.render();
  }

  setMode(mode) {
    this.mode = mode;
    this.focus(this.view);
  }

  zoom(factor) {
    const offset = this.camera.position.clone().sub(this.controls.target);
    const distance = THREE.MathUtils.clamp(offset.length() / factor, this.controls.minDistance, this.controls.maxDistance);
    this.camera.position.copy(this.controls.target).add(offset.setLength(distance));
    this.controls.update();
    this.render();
  }

  pick(event) {
    if (event.button !== 0 || !this.pointer
      || Math.hypot(this.pointer[0] - event.clientX, this.pointer[1] - event.clientY) > 6) return;
    const bounds = this.renderer.domElement.getBoundingClientRect();
    const screen = new THREE.Vector2((event.clientX - bounds.left) / bounds.width * 2 - 1,
      -(event.clientY - bounds.top) / bounds.height * 2 + 1);
    const ray = new THREE.Raycaster();
    ray.setFromCamera(screen, this.camera);
    const objects = [...this.stops, ...this.buses.values()].filter(item => item.group.visible);
    const hits = ray.intersectObjects(objects.map(item => item.group), true);
    const hit = hits.find(item => item.object.userData.pick);
    if (hit) this.onSelect(hit.object.userData.pick);
  }

  update(snapshot) {
    this.snapshot = snapshot;
    this.render();
  }

  screen(point) {
    const projected = point.clone().project(this.camera);
    return { x: (projected.x + 1) * this.stage.clientWidth / 2,
      y: (1 - projected.y) * this.stage.clientHeight / 2, z: projected.z };
  }

  render() {
    const { clientWidth: width, clientHeight: height } = this.stage;
    if (!width || !height) return;
    const { before, selection, active, counts } = this.snapshot;
    this.branch.visible = !before;
    this.camera.updateMatrixWorld();
    const distance = this.camera.position.distanceTo(this.controls.target);
    const markerScale = THREE.MathUtils.clamp(distance / height * 0.47, 0.85, 5);
    const positions = [];
    let dots = 0;
    for (const [id, stop] of this.stops.entries()) {
      const count = counts[id] ?? 0;
      const selected = selection?.kind === "stop" && selection.id === id;
      const level = queueLevel(count);
      stop.group.visible = !before || id >= 2;
      stop.group.scale.setScalar(markerScale * (selected ? 1.2 : 1));
      stop.halo.visible = count >= 5;
      stop.halo.material.color.set(level.color);
      stop.halo.scale.setScalar(1.1 + Math.min(count, 20) / 16);
      stop.count.hidden = count === 0;
      if (count > 0) stop.count.textContent = String(count);
      stop.label.style.setProperty("--tag-fill", level.tint);
      stop.label.style.setProperty("--tag-ink", level.ink);
      if (stop.group.visible) {
        if (selected || count || id < 3 || id === 6 || id === this.stops.length - 1 || distance < 3500) {
          positions.push({ label: stop.label, point: this.positions[id], name: stop.name,
            offset: 10 * markerScale, selected, priority: selected ? 1000 : count * 3 + (id < 2 ? 18 : 3) });
        }
        for (let i = 0; i < Math.min(count, 30); i++) {
          this.dummy.position.copy(this.positions[id]).add(new THREE.Vector3(
            (12 + i % 6 * 4) * markerScale, 5 * markerScale, (5 + Math.floor(i / 6) * 4) * markerScale));
          this.dummy.scale.setScalar(markerScale);
          this.dummy.updateMatrix();
          this.queueDots.setMatrixAt(dots, this.dummy.matrix);
          this.queueDots.setColorAt(dots++, new THREE.Color(level.color));
        }
      }
    }
    this.queueDots.count = dots;
    this.queueDots.instanceMatrix.needsUpdate = true;
    if (this.queueDots.instanceColor) this.queueDots.instanceColor.needsUpdate = true;

    for (const bus of this.buses.values()) bus.group.visible = false;
    for (const vehicle of active) {
      const { id, direction, from, to, progress } = vehicle;
      if (!this.buses.has(id)) {
        const group = makeBus(id);
        this.scene.add(group);
        this.buses.set(id, { group, label: this.makeLabel("vehicle", id, " vehicle-label") });
      }
      const { group, label } = this.buses.get(id);
      const selected = selection?.kind === "vehicle" && selection.id === id;
      const forward = direction === "outbound";
      const path = this.paths[Math.min(from, to, this.paths.length - 1)];
      const ratio = from === to ? Number(from === this.paths.length) : forward ? progress : 1 - progress;
      const [point, heading] = pointOnPath(path, ratio);
      group.position.copy(point);
      group.position.y = 3;
      group.rotation.y = heading + (forward ? 0 : Math.PI);
      group.scale.setScalar(markerScale);
      group.userData.halo.visible = selected;
      group.visible = true;
      const name = busLabel(id);
      label.textContent = `${name} · ${vehicle.onboard}명`;
      if (selected || this.view === "extension" || distance < 4000) {
        positions.push({ label, point, name: label.textContent, offset: 17 * markerScale,
          selected, vehicle: true, priority: selected ? 1000 : 31 });
      }
    }
    this.renderer.render(this.scene, this.camera);
    this.placeLabels(positions, width, height);
  }

  placeLabels(positions, width, height) {
    const placed = new Set(), boxes = [];
    positions.sort((a, b) => b.priority - a.priority);
    for (const item of positions) {
      const screen = this.screen(item.point.clone().add(new THREE.Vector3(0, item.offset, 0)));
      const { x, y, z } = screen;
      const halfWidth = Math.min(98, 16 + item.name.length * 5);
      if (Math.abs(z) >= 1) continue;
      const candidates = item.vehicle ? [[x, y + 26], [x, y], [x + 42, y + 16], [x - 42, y + 16]] : [[x, y]];
      const box = candidates.map(([center, bottom]) => ({
        center, left: center - halfWidth, right: center + halfWidth, top: bottom - 25, bottom,
      }))
        .find(candidate => candidate.left >= 6 && candidate.right <= width - 6 && candidate.top >= 53
          && candidate.bottom <= height - (width < 660 ? 92 : 138)
          && !boxes.some(other => candidate.left < other.right && candidate.right > other.left
            && candidate.top < other.bottom && candidate.bottom > other.top));
      if (!box) continue;
      const { label, selected } = item;
      label.style.left = `${box.center}px`;
      label.style.top = `${box.bottom}px`;
      label.setAttribute("aria-pressed", String(selected));
      boxes.push(box);
      placed.add(label);
    }
    for (const item of [...this.stops, ...this.buses.values()]) item.label.hidden = !placed.has(item.label);
  }
}
