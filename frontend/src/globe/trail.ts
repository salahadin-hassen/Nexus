/**
 * A glowing trail behind the selected satellite: where it was over the last
 * twelfth of an orbit (about 8 minutes for the ISS), fading towards the tail,
 * so its motion and direction show even at real-time speed.
 *
 * One ribbon of triangles, turned to face the camera and a constant number
 * of pixels wide. The shader draws a hot core and a soft halo across the
 * ribbon and fades both along it; additive blending makes it glow. Being one
 * continuous strip, nothing overlaps, so the glow is even along its length.
 * Points are recomputed every frame with SGP4 in the Earth-fixed frame: the
 * path as seen against the turning Earth.
 */
import * as THREE from "three";
import { propagate } from "satellite.js";
import { gmstAt, temeToScene } from "../orbit/frames";
import type { Satellite } from "../orbit/satellite";

const POINTS = 96;
const ORBIT_FRACTION = 1 / 12;
// Long orbits would trail for hours; keep the tail to a readable length of time.
const MAX_SPAN_MS = 45 * 60_000;
const WIDTH_PX = 14;

const vertexShader = /* glsl */ `
  attribute float along;   // 0 at the tail, 1 at the satellite
  attribute float across;  // −1 … 1 across the ribbon
  varying float vAlong;
  varying float vAcross;
  void main() {
    vAlong = along;
    vAcross = across;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const fragmentShader = /* glsl */ `
  uniform vec3 tint;
  varying float vAlong;
  varying float vAcross;
  void main() {
    float fade = pow(vAlong, 1.8);
    float core = exp(-pow(vAcross * 4.0, 2.0));
    float halo = exp(-pow(vAcross * 1.6, 2.0)) * 0.4;
    vec3 color = tint * (core + halo) * fade + vec3(1.0) * core * pow(vAlong, 10.0) * 0.6;
    gl_FragColor = vec4(color, 1.0);
  }
`;

export class Trail {
  readonly mesh: THREE.Mesh;
  private positions = new Float32Array(POINTS * 2 * 3);
  private centers = Array.from({ length: POINTS }, () => new THREE.Vector3());
  private out = new Float32Array(3);
  private material: THREE.ShaderMaterial;
  private viewportHeight = 1;
  private tangent = new THREE.Vector3();
  private toCamera = new THREE.Vector3();
  private side = new THREE.Vector3();

  constructor() {
    const geometry = new THREE.BufferGeometry();
    const along = new Float32Array(POINTS * 2);
    const across = new Float32Array(POINTS * 2);
    const index: number[] = [];
    for (let k = 0; k < POINTS; k++) {
      along[2 * k] = along[2 * k + 1] = k / (POINTS - 1);
      across[2 * k] = -1;
      across[2 * k + 1] = 1;
      if (k < POINTS - 1) {
        const a = 2 * k;
        index.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
    }
    geometry.setAttribute("position", new THREE.BufferAttribute(this.positions, 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute("along", new THREE.BufferAttribute(along, 1));
    geometry.setAttribute("across", new THREE.BufferAttribute(across, 1));
    geometry.setIndex(index);
    this.material = new THREE.ShaderMaterial({
      uniforms: { tint: { value: new THREE.Color("#ffffff") } },
      vertexShader,
      fragmentShader,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(geometry, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2;
    this.mesh.visible = false;
  }

  setColor(color: THREE.Color): void {
    this.material.uniforms.tint.value.copy(color);
  }

  setViewportHeight(px: number): void {
    this.viewportHeight = Math.max(1, px);
  }

  update(sat: Satellite, ms: number, camera: THREE.PerspectiveCamera): void {
    const span = Math.min(MAX_SPAN_MS, sat.facts.periodMin * 60_000 * ORBIT_FRACTION);
    let last = -1;
    for (let k = 0; k < POINTS; k++) {
      const t = ms - span * (1 - k / (POINTS - 1));
      const pv = propagate(sat.satrec, new Date(t));
      if (pv && typeof pv.position === "object") {
        temeToScene(pv.position.x, pv.position.y, pv.position.z, gmstAt(t), this.out, 0);
        this.centers[k].set(this.out[0], this.out[1], this.out[2]);
        last = k;
      } else {
        this.centers[k].copy(last >= 0 ? this.centers[last] : this.centers[k].set(0, 0, 0));
      }
    }

    // Constant width on screen: world units per pixel grow with distance from the camera.
    const unitsPerPx = (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2)) / this.viewportHeight;
    for (let k = 0; k < POINTS; k++) {
      const c = this.centers[k];
      const prev = this.centers[Math.max(0, k - 1)];
      const next = this.centers[Math.min(POINTS - 1, k + 1)];
      this.tangent.subVectors(next, prev);
      this.toCamera.subVectors(camera.position, c);
      const halfWidth = (WIDTH_PX / 2) * unitsPerPx * this.toCamera.length();
      this.side.crossVectors(this.tangent, this.toCamera);
      if (this.side.lengthSq() < 1e-20) this.side.set(0, 0, 0);
      else this.side.normalize().multiplyScalar(halfWidth);
      const i = k * 6;
      this.positions[i] = c.x - this.side.x;
      this.positions[i + 1] = c.y - this.side.y;
      this.positions[i + 2] = c.z - this.side.z;
      this.positions[i + 3] = c.x + this.side.x;
      this.positions[i + 4] = c.y + this.side.y;
      this.positions[i + 5] = c.z + this.side.z;
    }
    this.mesh.geometry.getAttribute("position").needsUpdate = true;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}
