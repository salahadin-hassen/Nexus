import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { jday, sunPos } from "satellite.js";
import { categoryColor, categorySize } from "../categories";
import type { Fleet } from "../orbit/fleet";
import { EARTH_RADIUS_KM, geodeticToScene, gmstAt, temeToScene } from "../orbit/frames";
import type { Satellite } from "../orbit/satellite";
import type { Observer } from "../types";
import { createEarth, type Earth } from "./earth";
import { Trail } from "./trail";

const ACCENT = new THREE.Color("#f2b640");
const PICK_RADIUS_PX = 12;

const pointsVertex = /* glsl */ `
  attribute vec3 color;
  attribute float size;
  uniform float pixelRatio;
  uniform vec3 sunDir;
  varying vec3 vColor;
  varying float vLit;
  void main() {
    vColor = color;
    // In Earth's shadow? (cylindrical shadow, one Earth radius wide)
    float along = dot(position, sunDir);
    float off = length(position - along * sunDir);
    vLit = (along < 0.0 && off < 1.0) ? 0.0 : 1.0;
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    float zoom = clamp(3.2 / -mv.z, 0.75, 1.8);
    gl_PointSize = size * pixelRatio * zoom;
  }
`;

const pointsFragment = /* glsl */ `
  varying vec3 vColor;
  varying float vLit;
  void main() {
    float d = length(gl_PointCoord - 0.5);
    if (d > 0.5) discard;
    float alpha = 1.0 - smoothstep(0.32, 0.5, d);
    // Satellites in Earth's shadow are drawn dimmer, as they are in the sky.
    vec3 c = vColor * mix(0.38, 1.0, vLit);
    gl_FragColor = vec4(c, alpha);
    #include <colorspace_fragment>
  }
`;

const ringFragment = /* glsl */ `
  uniform vec3 tint;
  void main() {
    float d = length(gl_PointCoord - 0.5);
    float ring = smoothstep(0.30, 0.36, d) * (1.0 - smoothstep(0.44, 0.5, d));
    float dot_ = 1.0 - smoothstep(0.12, 0.18, d);
    float a = max(ring, dot_);
    if (a < 0.01) discard;
    gl_FragColor = vec4(tint, a);
    #include <colorspace_fragment>
  }
`;

const ringVertex = /* glsl */ `
  uniform float pixelRatio;
  uniform float size;
  void main() {
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = size * pixelRatio;
  }
`;

function marker(color: THREE.Color, size: number, depthTest: boolean): THREE.Points {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute([0, 0, 0], 3));
  const mat = new THREE.ShaderMaterial({
    uniforms: { tint: { value: color }, pixelRatio: { value: 1 }, size: { value: size } },
    vertexShader: ringVertex,
    fragmentShader: ringFragment,
    transparent: true,
    depthTest,
    depthWrite: false,
  });
  const pts = new THREE.Points(geo, mat);
  pts.frustumCulled = false;
  pts.renderOrder = 3;
  return pts;
}

function line(points: number, color: string, opacity: number): THREE.Line {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(points * 3), 3));
  const l = new THREE.Line(
    geo,
    new THREE.LineBasicMaterial({ color, transparent: true, opacity, depthWrite: false }),
  );
  l.frustumCulled = false;
  l.visible = false;
  return l;
}

export interface CameraView {
  lat: number;
  lon: number;
  distance: number;
}

export class GlobeScene {
  readonly renderer: THREE.WebGLRenderer;
  readonly camera: THREE.PerspectiveCamera;
  readonly controls: OrbitControls;
  private scene = new THREE.Scene();
  private earth: Earth;
  private points: THREE.Points;
  private positionAttr: THREE.BufferAttribute;
  private sizeAttr: THREE.BufferAttribute;
  private baseSizes: Float32Array;
  private visible: Uint8Array;
  private pointsMaterial: THREE.ShaderMaterial;
  private selectedMarker = marker(new THREE.Color("#ffffff"), 22, true);
  private observerMarker = marker(ACCENT, 16, true);
  private orbit = line(361, "#ffffff", 0.22);
  private trackFuture = line(241, "#ffffff", 0.85);
  private trackPast = line(121, "#ffffff", 0.22);
  private footprint = line(129, "#f2b640", 0.65);
  private trail = new Trail();
  private selected: number | null = null;
  private trackComputedAt = -Infinity;
  private follow = false;
  private sunDir = new THREE.Vector3();
  private tmp = new Float32Array(3);
  private viewProj = new THREE.Matrix4();
  private resizeObserver: ResizeObserver;
  onUserMove: () => void = () => {};

  constructor(
    private container: HTMLElement,
    private satellites: Satellite[],
    private fleet: Fleet,
    onTexturesLoaded: () => void,
  ) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    container.appendChild(this.renderer.domElement);

    this.camera = new THREE.PerspectiveCamera(38, 1, 0.005, 200);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.enablePan = false;
    this.controls.minDistance = 1.12;
    this.controls.maxDistance = 24;
    this.controls.zoomSpeed = 0.9;
    this.controls.addEventListener("start", () => {
      this.follow = false;
      this.onUserMove();
    });
    this.controls.addEventListener("change", () => {
      // Rotate more slowly when close to the surface.
      const d = this.camera.position.length();
      this.controls.rotateSpeed = Math.min(1, Math.max(0.08, (d - 1) * 0.5));
    });

    this.earth = createEarth(this.renderer, onTexturesLoaded);
    this.scene.add(this.earth.group);

    const n = satellites.length;
    const geo = new THREE.BufferGeometry();
    this.positionAttr = new THREE.BufferAttribute(new Float32Array(n * 3), 3);
    this.positionAttr.setUsage(THREE.DynamicDrawUsage);
    const colors = new Float32Array(n * 3);
    this.baseSizes = new Float32Array(n);
    const c = new THREE.Color();
    satellites.forEach((s, i) => {
      c.set(categoryColor(s.omm.CATEGORY));
      colors.set([c.r, c.g, c.b], i * 3);
      this.baseSizes[i] = categorySize(s.omm.CATEGORY);
    });
    this.sizeAttr = new THREE.BufferAttribute(this.baseSizes.slice(), 1);
    geo.setAttribute("position", this.positionAttr);
    geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    geo.setAttribute("size", this.sizeAttr);
    this.visible = new Uint8Array(n).fill(1);
    this.pointsMaterial = new THREE.ShaderMaterial({
      uniforms: { pixelRatio: { value: this.renderer.getPixelRatio() }, sunDir: { value: this.sunDir } },
      vertexShader: pointsVertex,
      fragmentShader: pointsFragment,
      transparent: true,
      depthWrite: false,
    });
    this.points = new THREE.Points(geo, this.pointsMaterial);
    this.points.frustumCulled = false;
    this.points.renderOrder = 2;
    this.scene.add(this.points);

    this.scene.add(this.orbit, this.trackPast, this.trackFuture, this.footprint, this.trail.mesh, this.selectedMarker, this.observerMarker);
    this.selectedMarker.visible = false;
    this.observerMarker.visible = false;
    for (const m of [this.selectedMarker, this.observerMarker]) {
      (m.material as THREE.ShaderMaterial).uniforms.pixelRatio.value = this.renderer.getPixelRatio();
    }

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.resize();
  }

  private resize(): void {
    const { clientWidth: w, clientHeight: h } = this.container;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.trail.setViewportHeight(h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  view(v: CameraView, animate = true): void {
    const [x, y, z] = geodeticToScene(v.lat, v.lon);
    const target = new THREE.Vector3(x, y, z).normalize().multiplyScalar(v.distance);
    if (!animate || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      this.camera.position.copy(target);
      this.controls.update();
      return;
    }
    this.flight = { from: this.camera.position.clone(), to: target, start: performance.now(), duration: 1100 };
  }

  fitDistance(margin: number): number {
    const vfov = THREE.MathUtils.degToRad(this.camera.fov);
    const hfov = 2 * Math.atan(Math.tan(vfov / 2) * this.camera.aspect);
    return Math.min(this.controls.maxDistance, margin / Math.sin(Math.min(vfov, hfov) / 2));
  }

  private flight: { from: THREE.Vector3; to: THREE.Vector3; start: number; duration: number } | null = null;

  setFollow(on: boolean): void {
    this.follow = on;
    if (on) this.flight = null;
  }

  get following(): boolean {
    return this.follow;
  }

  setVisibility(visible: Uint8Array): void {
    this.visible = visible;
    const sizes = this.sizeAttr.array as Float32Array;
    for (let i = 0; i < sizes.length; i++) sizes[i] = visible[i] ? this.baseSizes[i] : 0;
    this.sizeAttr.needsUpdate = true;
  }

  setNightGain(gain: number): void {
    this.earth.setNightGain(gain);
  }

  select(index: number | null): void {
    this.selected = index;
    this.trackComputedAt = -Infinity;
    const on = index !== null;
    this.selectedMarker.visible = on;
    for (const l of [this.orbit, this.trackFuture, this.trackPast, this.footprint]) l.visible = on;
    this.trail.mesh.visible = on;
    if (on) {
      const color = new THREE.Color(categoryColor(this.satellites[index].omm.CATEGORY));
      this.trail.setColor(color);
      (this.orbit.material as THREE.LineBasicMaterial).color = color;
      (this.trackFuture.material as THREE.LineBasicMaterial).color = color;
      (this.trackPast.material as THREE.LineBasicMaterial).color = color;
    } else {
      this.follow = false;
    }
  }

  setObserver(observer: Observer | null): void {
    this.observerMarker.visible = observer !== null;
    if (!observer) return;
    const [x, y, z] = geodeticToScene(observer.latitude, observer.longitude, observer.height);
    this.observerMarker.position.set(x, y, z).multiplyScalar(1.0005);
  }

  /** Advance to simulated time `ms` and draw. */
  frame(ms: number): void {
    const gmst = gmstAt(ms);
    const sun = sunPos(jday(new Date(ms))).rsun;
    temeToScene(sun.x, sun.y, sun.z, gmst, this.tmp, 0);
    this.sunDir.set(this.tmp[0], this.tmp[1], this.tmp[2]).normalize();
    this.earth.setSun(this.sunDir);

    this.fleet.update(ms);
    const src = this.fleet.scenePositions;
    const dst = this.positionAttr.array as Float32Array;
    for (let i = 0; i < src.length; i++) dst[i] = Number.isNaN(src[i]) ? 0 : src[i];
    this.positionAttr.needsUpdate = true;

    if (this.selected !== null) this.updateSelection(ms, gmst);

    if (this.flight) {
      const t = Math.min(1, (performance.now() - this.flight.start) / this.flight.duration);
      const e = t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
      const len = THREE.MathUtils.lerp(this.flight.from.length(), this.flight.to.length(), e);
      this.camera.position.copy(this.flight.from).normalize().lerp(this.flight.to.clone().normalize(), e).normalize().multiplyScalar(len);
      if (t >= 1) this.flight = null;
    }
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }

  private updateSelection(ms: number, gmst: number): void {
    const sat = this.satellites[this.selected!];
    const state = sat.stateAt(ms);
    if (!state) {
      this.selectedMarker.visible = false;
      return;
    }
    this.selectedMarker.visible = true;
    this.trail.update(sat, ms, this.camera);
    temeToScene(state.eci.x, state.eci.y, state.eci.z, gmst, this.tmp, 0);
    const p = new THREE.Vector3(this.tmp[0], this.tmp[1], this.tmp[2]);
    this.selectedMarker.position.copy(p);

    const periodMs = sat.facts.periodMin * 60_000;
    if (Math.abs(ms - this.trackComputedAt) > Math.max(5_000, periodMs / 120)) {
      this.computeTracks(sat, ms, periodMs);
      this.trackComputedAt = ms;
    }
    // The orbit is drawn in the inertial frame and turned with the Earth.
    this.orbit.rotation.y = -gmst + this.orbitGmst;

    this.updateFootprint(p, state.altitudeKm);

    if (this.follow) {
      const dist = this.camera.position.length();
      const want = p.clone().normalize().multiplyScalar(Math.max(dist, p.length() + 0.4));
      this.camera.position.lerp(want, 0.12);
    }
  }

  private orbitGmst = 0;

  private computeTracks(sat: Satellite, ms: number, periodMs: number): void {
    // Orbit: one revolution in TEME, stored as scene coordinates at gmst = 0.
    const orbitArr = this.orbit.geometry.getAttribute("position").array as Float32Array;
    const n = orbitArr.length / 3;
    this.orbitGmst = gmstAt(ms);
    for (let i = 0; i < n; i++) {
      const t = ms + (i / (n - 1) - 0.5) * periodMs;
      const s = sat.stateAt(t);
      if (!s) continue;
      temeToScene(s.eci.x, s.eci.y, s.eci.z, this.orbitGmst, orbitArr, i * 3);
    }
    this.orbit.geometry.getAttribute("position").needsUpdate = true;

    // Ground track: Earth-fixed, so it is drawn as computed.
    const fill = (l: THREE.Line, from: number, to: number) => {
      const arr = l.geometry.getAttribute("position").array as Float32Array;
      const m = arr.length / 3;
      for (let i = 0; i < m; i++) {
        const t = from + ((to - from) * i) / (m - 1);
        const s = sat.stateAt(t);
        if (!s) continue;
        const [x, y, z] = geodeticToScene(s.latitude, s.longitude, 0);
        arr.set([x * 1.002, y * 1.002, z * 1.002], i * 3);
      }
      l.geometry.getAttribute("position").needsUpdate = true;
    };
    // Low orbits: one revolution ahead. Higher ones trace slowly; cap at 12 h.
    const ahead = Math.min(periodMs, 12 * 3_600_000);
    fill(this.trackFuture, ms, ms + ahead);
    fill(this.trackPast, ms - ahead / 2, ms);
  }

  /** The circle on the ground from which the satellite is above the horizon. */
  private updateFootprint(p: THREE.Vector3, altitudeKm: number): void {
    const arr = this.footprint.geometry.getAttribute("position").array as Float32Array;
    const n = arr.length / 3;
    const lambda = Math.acos(EARTH_RADIUS_KM / (EARTH_RADIUS_KM + Math.max(altitudeKm, 1)));
    const c = p.clone().normalize();
    const u = new THREE.Vector3(0, 1, 0).cross(c);
    if (u.lengthSq() < 1e-8) u.set(1, 0, 0);
    u.normalize();
    const w = c.clone().cross(u);
    const cos = Math.cos(lambda);
    const sin = Math.sin(lambda);
    for (let i = 0; i < n; i++) {
      const th = (i / (n - 1)) * Math.PI * 2;
      const x = c.x * cos + (u.x * Math.cos(th) + w.x * Math.sin(th)) * sin;
      const y = c.y * cos + (u.y * Math.cos(th) + w.y * Math.sin(th)) * sin;
      const z = c.z * cos + (u.z * Math.cos(th) + w.z * Math.sin(th)) * sin;
      arr.set([x * 1.003, y * 1.003, z * 1.003], i * 3);
    }
    this.footprint.geometry.getAttribute("position").needsUpdate = true;
  }

  /** Index of the visible satellite nearest the given client point, if any. */
  pick(clientX: number, clientY: number): number | null {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    this.camera.updateMatrixWorld();
    const m = this.viewProj.multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse).elements;
    const pos = this.positionAttr.array as Float32Array;
    const cam = this.camera.position;
    let best: number | null = null;
    let bestD = PICK_RADIUS_PX * PICK_RADIUS_PX;
    for (let i = 0; i < this.satellites.length; i++) {
      if (!this.visible[i]) continue;
      const j = i * 3;
      const x = pos[j], y = pos[j + 1], z = pos[j + 2];
      if (x === 0 && y === 0 && z === 0) continue;
      const w = m[3] * x + m[7] * y + m[11] * z + m[15];
      if (w <= 0) continue;
      const sx = ((m[0] * x + m[4] * y + m[8] * z + m[12]) / w + 1) * 0.5 * rect.width;
      const sy = (1 - (m[1] * x + m[5] * y + m[9] * z + m[13]) / w) * 0.5 * rect.height;
      const d = (sx - px) ** 2 + (sy - py) ** 2;
      if (d < bestD && !this.occluded(cam, x, y, z)) {
        bestD = d;
        best = i;
      }
    }
    return best;
  }

  /** Whether the Earth hides the point from the camera. */
  private occluded(cam: THREE.Vector3, x: number, y: number, z: number): boolean {
    let dx = x - cam.x, dy = y - cam.y, dz = z - cam.z;
    const len = Math.hypot(dx, dy, dz);
    dx /= len; dy /= len; dz /= len;
    const b = cam.x * dx + cam.y * dy + cam.z * dz;
    const c = cam.lengthSq() - 1;
    const disc = b * b - c;
    if (disc < 0) return false;
    const t = -b - Math.sqrt(disc);
    return t > 0 && t < len;
  }

  /** Screen position of a satellite, or null if hidden or off-screen. */
  screenPosition(index: number): { x: number; y: number } | null {
    const j = index * 3;
    const pos = this.positionAttr.array as Float32Array;
    const v = new THREE.Vector3(pos[j], pos[j + 1], pos[j + 2]);
    if (v.lengthSq() === 0 || this.occluded(this.camera.position, v.x, v.y, v.z)) return null;
    v.project(this.camera);
    if (v.z > 1) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    return { x: rect.left + (v.x + 1) * 0.5 * rect.width, y: rect.top + (1 - v.y) * 0.5 * rect.height };
  }

  dispose(): void {
    this.resizeObserver.disconnect();
    this.trail.dispose();
    this.renderer.dispose();
  }
}
