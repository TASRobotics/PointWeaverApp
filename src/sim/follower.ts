/**
 * 1:1 port of pointweaver.core.PathMath (github.com/TASRobotics/pointweaver-lib).
 * If you change the logic there, change it here too, or the ghost lies.
 */
import type { PathDefinition, PathParams, PathPoint, TurnDirection } from '../types.ts';

export const EPS = 1e-9;
/** Braking is planned with this share of the acceleration limit; the rest is left for steering. */
export const BRAKE_MARGIN = 0.9;

/** signed shortest delta from start to end, in [-180, 180) */
export const shortestAngleDeg = (startDeg: number, endDeg: number) =>
  ((((endDeg - startDeg) % 360) + 540) % 360) - 180;

export const dist = (x1: number, y1: number, x2: number, y2: number) => Math.hypot(x2 - x1, y2 - y1);

export const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export function prefixDistances(points: PathPoint[]): number[] {
  const prefix = new Array<number>(points.length).fill(0);
  for (let i = 1; i < points.length; i++) {
    prefix[i] = prefix[i - 1] + dist(points[i - 1].x, points[i - 1].y, points[i].x, points[i].y);
  }
  return prefix;
}

/** first index >= from that has a theta, or -1 */
export function nextHeadingIndex(points: PathPoint[], from: number): number {
  for (let j = Math.max(0, from); j < points.length; j++) if (points[j].theta != null) return j;
  return -1;
}

/** last index < before that has a theta, or -1 */
export function prevHeadingIndex(points: PathPoint[], before: number): number {
  for (let j = Math.min(before, points.length) - 1; j >= 0; j--) if (points[j].theta != null) return j;
  return -1;
}

export interface ResolvedParams {
  minSpeed: number; // 0 when unset
  maxSpeed: number; // Infinity when unset
  maxAccel: number; // Infinity when unset
  earlyExitRange: number; // NaN when unset
  timeout: number; // Infinity when unset
  interpolate: boolean; // path OR point (on for the path can't be turned off per point)
  turnDirection: TurnDirection; // the point's own ('auto' when unset); there's no path-wide one
}

/** cw / ccw from params; anything else counts as auto */
export const turnOf =(p: PathParams | null | undefined): TurnDirection =>
  p?.turnDirection === 'cw' || p?.turnDirection === 'ccw' ? p.turnDirection : 'auto';

export function resolve(path: PathParams | null | undefined, point: PathParams | null | undefined): ResolvedParams {
  return {
    minSpeed: point?.minSpeed ?? path?.minSpeed ?? 0,
    maxSpeed: point?.maxSpeed ?? path?.maxSpeed ?? Infinity,
    maxAccel: point?.maxAccel ?? path?.maxAccel ?? Infinity,
    earlyExitRange: point?.earlyExitRange ?? path?.earlyExitRange ?? NaN,
    timeout: point?.timeout ?? path?.timeout ?? Infinity,
    interpolate: path?.interpolate === true || point?.interpolate === true,
    turnDirection: turnOf(point),
  };
}

/**
 * How far to turn (deg) from fromDeg to toDeg going round dir: auto the shorter way, in [-180, 180);
 * ccw in [0, 360); cw in (-360, 0]. Already facing it = 0 either way.
 */
export function turnDeltaDeg(fromDeg: number, toDeg: number, dir: TurnDirection): number {
  const d = shortestAngleDeg(fromDeg, toDeg);
  if (dir === 'ccw' && d < 0) return d + 360;
  if (dir === 'cw' && d > 0) return d - 360;
  return d;
}

export const resolveAll = (def: PathDefinition) => (def.points ?? []).map(p => resolve(def.params, p.params));

/** The last point ignores minSpeed so the robot settles instead of orbiting the target. */
export function clampSpeed(raw: number, p: ResolvedParams, isLast: boolean, robotMax: number): number {
  const max = Math.min(p.maxSpeed, robotMax);
  const min = isLast ? 0 : Math.min(p.minSpeed, max);
  if (raw <= EPS) return 0;
  return clamp(raw, min, max);
}

/**
 * Fastest speed toward a point that can still slow to vEnd by the time it gets there:
 * sqrt(vEnd² + 2·0.9·a·(d − vNow·(dt + lag))). The margin and the look-ahead (one loop plus the drivetrain's
 * response lag) prevent overshoot.
 */
export function brakingSpeed(d: number, vNow: number, vEnd: number, accel: number, dt: number, lag = 0): number {
  const dPlan = Math.max(0, d - vNow * (dt + lag));
  return Math.sqrt(vEnd * vEnd + 2 * BRAKE_MARGIN * accel * dPlan);
}

/**
 * Fastest speed for turning at p, from prev→p onto p→next, inside the radius-r circle where the robot moves on:
 * sqrt(0.9·a·r / tan(θ/2)), or with a drivetrain lag (turn starts v·lag late) v = (√(k²·lag² + 4·k·r) − k·lag) / 2,
 * k = 0.9·a / tan(θ/2). Straight through: no limit. Doubling back, or a zero-length side: 0.
 */
export function cornerSpeed(prev: PathPoint, p: PathPoint, next: PathPoint, r: number, accel: number, lag = 0): number {
  const ax = p.x - prev.x;
  const ay = p.y - prev.y;
  const bx = next.x - p.x;
  const by = next.y - p.y;
  const la = Math.hypot(ax, ay);
  const lb = Math.hypot(bx, by);
  if (la <= EPS || lb <= EPS) return 0;
  const theta = Math.acos(clamp((ax * bx + ay * by) / (la * lb), -1, 1));
  const t = Math.tan(theta / 2);
  if (t <= 1e-6) return Infinity;
  const k = (BRAKE_MARGIN * accel) / t;
  return (Math.sqrt(k * k * lag * lag + 4 * k * r) - k * lag) / 2;
}

/**
 * Speed the robot may still have when it moves on from each point (0 = stop there: first and last points, and
 * heading points without an early exit range). Otherwise the lowest of the corner, what still slows to the next
 * point's speed in the room between them, and this and the next point's max speed.
 */
export function passSpeeds(
  pts: PathPoint[], params: ResolvedParams[], robotMax: number, robotAccel: number, posTolerance: number, lag = 0,
): number[] {
  const n = pts.length;
  const pass = new Array<number>(n).fill(0);
  for (let k = n - 2; k >= 1; k--) {
    const p = pts[k];
    const next = pts[k + 1];
    const here = params[k];
    const after = params[k + 1];
    if (p.theta != null && Number.isNaN(here.earlyExitRange)) continue; // stop and turn
    const accel = Math.min(here.maxAccel, after.maxAccel, robotAccel);
    const r = Number.isNaN(here.earlyExitRange) ? posTolerance : here.earlyExitRange;
    const rNext = k + 1 < n - 1 && !Number.isNaN(after.earlyExitRange) ? after.earlyExitRange : 0;
    const room = Math.max(0, dist(p.x, p.y, next.x, next.y) - r - rNext);
    const reach = Math.sqrt(pass[k + 1] * pass[k + 1] + 2 * BRAKE_MARGIN * accel * room);
    const cap = Math.min(here.maxSpeed, after.maxSpeed, robotMax);
    pass[k] = Math.min(cornerSpeed(pts[k - 1], p, next, r, accel, lag), reach, cap);
  }
  return pass;
}

/** Move velocity (vx, vy) toward (tx, ty), changing it by at most maxDelta as a vector. */
export function slew(vx: number, vy: number, tx: number, ty: number, maxDelta: number): [number, number] {
  const dx = tx - vx;
  const dy = ty - vy;
  const m = Math.hypot(dx, dy);
  if (m <= maxDelta || m <= EPS) return [tx, ty];
  return [vx + (dx / m) * maxDelta, vy + (dy / m) * maxDelta];
}

/**
 * Heading (deg) to face while driving toward pts[k].
 * interpolate on B: turn from heading point A to B in proportion to the distance covered (no snapping).
 * interpolate off on B: aim for B's heading as soon as the robot leaves A.
 */
export function desiredHeadingDeg(
  pts: PathPoint[], prefix: number[], params: ResolvedParams[], k: number,
  poseX: number, poseY: number, startX: number, startY: number, startHeadingDeg: number,
): number {
  return headingCurve(pts, prefix, params, k, poseX, poseY, startX, startY, startHeadingDeg)[0];
}

/**
 * How fast desiredHeadingDeg is turning (deg/s) while the robot drives toward pts[k] at (vx, vy): the heading
 * controller's feedforward. 0 while holding a heading or aiming straight for the next one.
 */
export function desiredHeadingRateDegPerSec(
  pts: PathPoint[], prefix: number[], params: ResolvedParams[], k: number,
  poseX: number, poseY: number, vx: number, vy: number, startX: number, startY: number, startHeadingDeg: number,
): number {
  const slope = headingCurve(pts, prefix, params, k, poseX, poseY, startX, startY, startHeadingDeg)[1];
  if (slope === 0) return 0;
  const target = pts[k];
  const d = dist(poseX, poseY, target.x, target.y);
  if (d <= EPS) return 0;
  // the robot moves along the path as fast as it closes on its target
  const closing = ((target.x - poseX) * vx + (target.y - poseY) * vy) / d;
  return slope * closing;
}

/** [heading (deg), its rate along the path (deg/m)] while driving toward pts[k]. */
function headingCurve(
  pts: PathPoint[], prefix: number[], params: ResolvedParams[], k: number,
  poseX: number, poseY: number, startX: number, startY: number, startHeadingDeg: number,
): [number, number] {
  const a = prevHeadingIndex(pts, k);
  const b = nextHeadingIndex(pts, k);
  if (b < 0) return [a >= 0 ? pts[a].theta! : startHeadingDeg, 0]; // nothing ahead, hold what we had
  if (!params[b].interpolate) return [pts[b].theta!, 0];
  // how far along the path the robot is: where its target is, less how far it still has to go to it
  const s = prefix[k] - dist(poseX, poseY, pts[k].x, pts[k].y);
  return turnCurve(pts, prefix, params, a, b, s, dist(startX, startY, pts[0].x, pts[0].y), startHeadingDeg);
}

/**
 * [heading, deg/m] at path position s on the turn from heading point a (-1: the robot's start) to b.
 * The turn is proportional to distance: from A to B along the path, x% of the way there it has turned x% of the way,
 * so the robot faces each heading at its point. Which turn it's on goes by how far along the path the robot is, not by
 * which point it's driving to: after moving on from B early it keeps turning into B until it's level with it, then
 * carries straight on into the next turn. The spin rate follows the robot's speed.
 */
function turnCurve(
  pts: PathPoint[], prefix: number[], params: ResolvedParams[], a: number, b: number, s: number,
  startDist: number, startHeadingDeg: number,
): [number, number] {
  const s0 = a >= 0 ? prefix[a] : -startDist;
  const s1 = prefix[b];
  // moved on from A early but not level with it yet: still on the turn into A (if that one is interpolated)
  if (s < s0 && a >= 0 && params[a].interpolate) {
    return turnCurve(pts, prefix, params, prevHeadingIndex(pts, a), a, s, startDist, startHeadingDeg);
  }
  const y0 = a >= 0 ? pts[a].theta! : startHeadingDeg;
  const y1 = y0 + turnDeltaDeg(y0, pts[b].theta!, params[b].turnDirection);
  const b2 = nextHeadingIndex(pts, b + 1);
  // right at B: carry on into the next turn, so its rate doesn't drop
  if (s >= s1 && b2 >= 0 && params[b2].interpolate) return turnCurve(pts, prefix, params, b, b2, s, startDist, startHeadingDeg);
  const h = s1 - s0;
  if (h <= EPS || s >= s1) return [y1, 0];
  if (s < s0) return [y0, 0];
  const rate = (y1 - y0) / h;
  return [y0 + rate * (s - s0), rate];
}

export function isPointFinished(
  p: PathPoint, params: ResolvedParams, isLast: boolean,
  poseX: number, poseY: number, headingDeg: number, elapsed: number,
  posTolerance: number, headingToleranceDeg: number,
): boolean {
  if (elapsed > params.timeout) return true;

  const d = dist(poseX, poseY, p.x, p.y);
  if (!isLast && !Number.isNaN(params.earlyExitRange) && d < params.earlyExitRange) return true;

  if (d >= posTolerance) return false; // a circle around the point (straight-line distance)
  if (p.theta == null) return true;
  return Math.abs(shortestAngleDeg(headingDeg, p.theta)) < headingToleranceDeg;
}

/** 0..1 projection of (x, y) onto segment a -> b. */
export function segmentProgress(a: PathPoint, b: PathPoint, x: number, y: number): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 <= EPS) return 1;
  return clamp(((x - a.x) * dx + (y - a.y) * dy) / len2, 0, 1);
}
