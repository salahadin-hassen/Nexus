/**
 * Where the phone's back camera points, from the W3C device-orientation
 * angles, and how to turn it toward a target in the sky.
 *
 * The angles are intrinsic Z-X'-Y'' rotations (alpha, beta, gamma) from the
 * Earth frame (x east, y north, z up) to the device frame (x right, y up the
 * screen, z out of the screen). The back camera looks along the device's −z.
 */

const RAD = Math.PI / 180;

export interface Aim {
  azimuth: number; // degrees clockwise from north
  elevation: number; // degrees above the horizon
}

export function aimFromOrientation(alpha: number, beta: number, gamma: number): Aim {
  const a = alpha * RAD;
  const b = beta * RAD;
  const g = gamma * RAD;
  const ca = Math.cos(a), sa = Math.sin(a);
  const cb = Math.cos(b), sb = Math.sin(b);
  const cg = Math.cos(g), sg = Math.sin(g);
  // −(third column of Rz(α)·Rx(β)·Ry(γ))
  const east = -(ca * sg + sa * sb * cg);
  const north = -(sa * sg - ca * sb * cg);
  const up = -(cb * cg);
  return {
    azimuth: ((Math.atan2(east, north) / RAD) + 360) % 360,
    elevation: Math.asin(Math.max(-1, Math.min(1, up))) / RAD,
  };
}

export interface Guidance {
  onTarget: boolean;
  turn: number; // degrees, + is right (clockwise)
  tilt: number; // degrees, + is up
  text: string;
}

export const ON_TARGET_DEG = 8;

export function guide(aim: Aim, target: Aim): Guidance {
  const turn = ((target.azimuth - aim.azimuth + 540) % 360) - 180;
  const tilt = target.elevation - aim.elevation;
  // Turning matters less near the zenith, where azimuth changes fast.
  const turnWeight = Math.cos(Math.max(aim.elevation, target.elevation) * RAD);
  const onTarget = Math.abs(turn * turnWeight) < ON_TARGET_DEG && Math.abs(tilt) < ON_TARGET_DEG;
  if (onTarget) return { onTarget, turn, tilt, text: "You're pointing at it. Look along the back of your phone." };
  const parts: string[] = [];
  if (Math.abs(turn * turnWeight) >= ON_TARGET_DEG) parts.push(`Turn ${turn > 0 ? "right" : "left"} ${Math.round(Math.abs(turn))}°`);
  if (Math.abs(tilt) >= ON_TARGET_DEG) parts.push(`tilt ${tilt > 0 ? "up" : "down"} ${Math.round(Math.abs(tilt))}°`);
  const text = parts.join(" and ");
  return { onTarget, turn, tilt, text: text.charAt(0).toUpperCase() + text.slice(1) + "." };
}

type OrientationListener = (aim: Aim | null) => void;

interface IosOrientationEvent extends DeviceOrientationEvent {
  webkitCompassHeading?: number;
}

/**
 * Listens to the compass and tilt sensors. Android Chrome gives absolute
 * angles in `deviceorientationabsolute`; iOS Safari needs a permission prompt
 * and gives the heading separately as `webkitCompassHeading`.
 */
export class PhoneCompass {
  private smoothed: { x: number; y: number; z: number } | null = null;
  private handler = (e: Event) => this.onEvent(e as IosOrientationEvent);
  private eventName: "deviceorientationabsolute" | "deviceorientation" | null = null;

  constructor(private listener: OrientationListener) {}

  static supported(): boolean {
    return typeof window !== "undefined" && "DeviceOrientationEvent" in window && matchMedia("(pointer: coarse)").matches;
  }

  /** Must be called from a tap (iOS asks for permission). */
  async start(): Promise<void> {
    const DOE = DeviceOrientationEvent as unknown as { requestPermission?: () => Promise<"granted" | "denied"> };
    if (typeof DOE.requestPermission === "function") {
      const answer = await DOE.requestPermission();
      if (answer !== "granted") throw new Error("Motion and orientation access was refused. Allow it in your browser's settings for this site, then try again.");
    }
    // Recent Chrome has requestPermission too, so the event is chosen separately.
    this.eventName = "ondeviceorientationabsolute" in window ? "deviceorientationabsolute" : "deviceorientation";
    window.addEventListener(this.eventName, this.handler);
  }

  stop(): void {
    if (this.eventName) window.removeEventListener(this.eventName, this.handler);
    this.eventName = null;
    this.smoothed = null;
  }

  private onEvent(e: IosOrientationEvent): void {
    if (e.beta === null || e.gamma === null) return this.listener(null);
    let alpha: number | null;
    if (typeof e.webkitCompassHeading === "number") alpha = 360 - e.webkitCompassHeading;
    else alpha = e.absolute || this.eventName === "deviceorientationabsolute" ? e.alpha : null;
    if (alpha === null) return this.listener(null);
    const aim = aimFromOrientation(alpha, e.beta, e.gamma);
    // Smooth as a unit vector, so 359° and 1° average to north.
    const el = aim.elevation * RAD;
    const az = aim.azimuth * RAD;
    const v = { x: Math.cos(el) * Math.sin(az), y: Math.cos(el) * Math.cos(az), z: Math.sin(el) };
    const s = this.smoothed;
    this.smoothed = s ? { x: s.x * 0.75 + v.x * 0.25, y: s.y * 0.75 + v.y * 0.25, z: s.z * 0.75 + v.z * 0.25 } : v;
    const m = this.smoothed;
    const len = Math.hypot(m.x, m.y, m.z) || 1;
    this.listener({
      azimuth: ((Math.atan2(m.x, m.y) / RAD) + 360) % 360,
      elevation: Math.asin(m.z / len) / RAD,
    });
  }
}
