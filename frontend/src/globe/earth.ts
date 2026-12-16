/**
 * The Earth, lit by the real Sun: daylight imagery where the Sun is up, city
 * lights where it is down, a twilight band between, and a thin atmosphere
 * at the limb. Textures are NASA Blue Marble / Black Marble.
 */
import * as THREE from "three";

const FLATTENING = 1 / 298.257223563;

const vertex = /* glsl */ `
  varying vec2 vUv;
  varying vec3 vNormal;
  varying vec3 vWorld;
  void main() {
    vUv = uv;
    vNormal = normalize(mat3(modelMatrix) * normal);
    vec4 world = modelMatrix * vec4(position, 1.0);
    vWorld = world.xyz;
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`;

const fragment = /* glsl */ `
  uniform sampler2D dayMap;
  uniform sampler2D nightMap;
  uniform vec3 sunDir;
  uniform float nightGain;
  varying vec2 vUv;
  varying vec3 vNormal;
  varying vec3 vWorld;

  void main() {
    vec3 n = normalize(vNormal);
    vec3 v = normalize(cameraPosition - vWorld);
    float ndl = dot(n, sunDir);

    // Civil twilight ends with the Sun 6° below the horizon (sin 6° ≈ 0.10).
    float day = smoothstep(-0.10, 0.08, ndl);

    vec3 dayTex = texture2D(dayMap, vUv).rgb;
    vec3 dayColor = dayTex * (0.06 + 0.94 * clamp(ndl, 0.0, 1.0));
    // The night image has a blue-tinted ground under grey city lights, so the
    // red channel holds the cities alone. No threshold: it must survive
    // mipmapping, which averages small bright cities into their surroundings.
    // The small floor removes JPEG block noise in the dark ground.
    float city = max(texture2D(nightMap, vUv).r - 0.02, 0.0);
    vec3 lights = vec3(1.0, 0.8, 0.52) * city * nightGain;
    vec3 nightColor = lights + dayTex * 0.025;

    vec3 color = mix(nightColor, dayColor, day);

    float rim = pow(1.0 - max(dot(n, v), 0.0), 3.0);
    float lit = smoothstep(-0.25, 0.35, ndl);
    color += vec3(0.30, 0.55, 1.0) * rim * (0.01 + 0.6 * lit);

    gl_FragColor = vec4(color, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const atmosphereVertex = /* glsl */ `
  varying vec3 vNormal;
  varying vec3 vWorld;
  void main() {
    vNormal = normalize(mat3(modelMatrix) * normal);
    vec4 world = modelMatrix * vec4(position, 1.0);
    vWorld = world.xyz;
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`;

const atmosphereFragment = /* glsl */ `
  uniform vec3 sunDir;
  varying vec3 vNormal;
  varying vec3 vWorld;
  void main() {
    vec3 n = normalize(vNormal);
    vec3 v = normalize(cameraPosition - vWorld);
    float edge = pow(clamp(1.0 + dot(n, v) * 1.0, 0.0, 1.0), 4.0);
    float lit = smoothstep(-0.3, 0.4, dot(n, sunDir));
    gl_FragColor = vec4(vec3(0.35, 0.6, 1.0) * edge * (0.015 + 0.9 * lit), 1.0);
    #include <colorspace_fragment>
  }
`;

export interface Earth {
  group: THREE.Group;
  setSun(dir: THREE.Vector3): void;
  setNightGain(gain: number): void;
}

export function createEarth(renderer: THREE.WebGLRenderer, onLoaded: () => void): Earth {
  const loader = new THREE.TextureLoader();
  let pending = 2;
  const done = () => {
    if (--pending === 0) onLoaded();
  };
  const load = (url: string, srgb: boolean) => {
    const tex = loader.load(url, done, undefined, done);
    tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
    return tex;
  };

  const base = import.meta.env.BASE_URL;
  const uniforms = {
    dayMap: { value: load(`${base}textures/earth-day.jpg`, true) },
    nightMap: { value: load(`${base}textures/earth-night.jpg`, true) },
    sunDir: { value: new THREE.Vector3(1, 0, 0) },
    nightGain: { value: 3.2 },
  };

  const surface = new THREE.Mesh(
    new THREE.SphereGeometry(1, 160, 80),
    new THREE.ShaderMaterial({ uniforms, vertexShader: vertex, fragmentShader: fragment }),
  );
  surface.name = "earth";

  const atmosphere = new THREE.Mesh(
    new THREE.SphereGeometry(1.018, 96, 48),
    new THREE.ShaderMaterial({
      uniforms: { sunDir: uniforms.sunDir },
      vertexShader: atmosphereVertex,
      fragmentShader: atmosphereFragment,
      side: THREE.BackSide,
      blending: THREE.AdditiveBlending,
      transparent: true,
      depthWrite: false,
    }),
  );

  const group = new THREE.Group();
  group.add(surface, atmosphere);
  // The WGS-84 ellipsoid: the polar radius is 21 km shorter.
  group.scale.set(1, 1 - FLATTENING, 1);

  return {
    group,
    setSun(dir) {
      uniforms.sunDir.value.copy(dir).normalize();
    },
    setNightGain(gain) {
      uniforms.nightGain.value = gain;
    },
  };
}
