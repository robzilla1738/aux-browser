// The lanyard's physics (Lanyard.tsx), with no DOM. The badge is one rigid body, the card with its clip, hung by a strap
// from a fixed point: a strap that never stretches but goes slack, so the card falls freely until it catches. Gravity,
// a little air, the strap, a hand holding the card at the point it was taken, and a pointer brushing it all act on the
// body, through its centre or at a point on it, so a push low on the card turns it as well as moving it. It is stepped as
// small extended position-based steps (Müller et al., "Detailed Rigid Body Simulation with Extended Position Based
// Dynamics", 2020): fixed steps, one constraint pass each, velocities read from the positions, which is stable at any
// frame rate and never jitters.
//
// Coordinates are CSS px with y down, relative to the strap's top; angles are radians, clockwise positive (as CSS rotate).

export type Vec = {x: number; y: number};

export const STEP = 1 / 240;
export const GRAVITY = 2200;
/** Air on the body's motion and on its turning, per second. */
const AIR = 0.34;
const SPIN_AIR = 1.6;
/** How fast the held point follows the hand: a firm grip, not a rigid one, so a fast pull carries some lag. */
const GRIP = 38;
/** How strongly a pointer brushing across the card drags it along, per second. */
const BRUSH = 1.5;
/** The fastest the body moves or turns, so a throw stays in the window. */
const MAX_SPEED = 3800;
const MAX_SPIN = 14;

export type Body = {
  /** The card's centre, its velocity, its angle and its turning speed. */
  c: Vec;
  v: Vec;
  angle: number;
  spin: number;
};

export type Rig = {
  /** The strap's length, from its top to the clip's ring. */
  length: number;
  /** The clip's ring sits this far above the card's centre, on its middle line. */
  reach: number;
  /** The card's size, for its inertia. */
  width: number;
  height: number;
};

export type Hand = {
  /** The point held, in the card's own frame from its centre, and where the hand is now. */
  grip: Vec;
  at: Vec;
};

const rotate = ({x, y}: Vec, angle: number): Vec => ({x: x * Math.cos(angle) - y * Math.sin(angle), y: x * Math.sin(angle) + y * Math.cos(angle)});
const cross = (a: Vec, b: Vec) => a.x * b.y - a.y * b.x;
const inertia = (rig: Rig) => (rig.width * rig.width + rig.height * rig.height) / 12;

/** The clip's ring, where the strap holds the body, in the world. */
export const ringOf = (body: Body, rig: Rig): Vec => {
  const offset = rotate({x: 0, y: -rig.reach}, body.angle);
  return {x: body.c.x + offset.x, y: body.c.y + offset.y};
};

/** A point on the card, from its own frame (from the centre) to the world, and back. */
export const toWorld = (body: Body, local: Vec): Vec => {
  const offset = rotate(local, body.angle);
  return {x: body.c.x + offset.x, y: body.c.y + offset.y};
};
export const toLocal = (body: Body, world: Vec): Vec => rotate({x: world.x - body.c.x, y: world.y - body.c.y}, -body.angle);

/** The body hanging still, the strap taut and straight down. */
export const atRest = (rig: Rig): Body => ({c: {x: 0, y: rig.length + rig.reach}, v: {x: 0, y: 0}, angle: 0, spin: 0});

/** Moves a point of the body (`r` from its centre, in the world's directions) along `n` by `amount`, the body's mass and
 * inertia sharing the move: the correction for one constraint. */
function correct(body: Body, rig: Rig, r: Vec, n: Vec, amount: number) {
  const turn = cross(r, n), weight = 1 + (turn * turn) / inertia(rig);
  const lambda = amount / weight;
  body.c.x += n.x * lambda;
  body.c.y += n.y * lambda;
  body.angle += (turn * lambda) / inertia(rig);
}

export type Forces = {
  hand?: Hand | undefined;
  /** A pointer passing over the card: where, and how fast it moves. */
  brush?: {at: Vec; v: Vec} | undefined;
  /** A slow drift of air, px/s². */
  breeze?: Vec | undefined;
  /** Lifted away: the strap no longer holds it, and the hand draws it up out of the window. */
  isLifted?: boolean;
};

/** One fixed step. */
export function step(body: Body, rig: Rig, forces: Forces, h = STEP): void {
  const before = {c: {...body.c}, angle: body.angle};
  const inert = inertia(rig);
  // The pointer brushing past drags the card where it touches it: towards the pointer's speed, at that point.
  if (forces.brush) {
    const r = {x: forces.brush.at.x - body.c.x, y: forces.brush.at.y - body.c.y};
    const pointV = {x: body.v.x - body.spin * r.y, y: body.v.y + body.spin * r.x};
    const hand = {x: Math.max(-1800, Math.min(1800, forces.brush.v.x)), y: Math.max(-1800, Math.min(1800, forces.brush.v.y))};
    const push = {x: (hand.x - pointV.x) * BRUSH * h, y: (hand.y - pointV.y) * BRUSH * 0.4 * h};
    body.v.x += push.x;
    body.v.y += push.y;
    body.spin += (cross(r, push) / inert) * 0.35;
  }
  // Free motion: gravity and the breeze, then the air.
  body.v.y += GRAVITY * h;
  if (forces.breeze) {
    body.v.x += forces.breeze.x * h;
    body.v.y += forces.breeze.y * h;
  }
  body.c.x += body.v.x * h;
  body.c.y += body.v.y * h;
  body.angle += body.spin * h;
  // The hand: the held point is drawn to it, firmly but not rigidly.
  if (forces.hand) {
    const r = rotate(forces.hand.grip, body.angle);
    const held = {x: body.c.x + r.x, y: body.c.y + r.y};
    const gap = {x: forces.hand.at.x - held.x, y: forces.hand.at.y - held.y}, distance = Math.hypot(gap.x, gap.y);
    if (distance > 1e-6) correct(body, rig, r, {x: gap.x / distance, y: gap.y / distance}, distance * (1 - Math.exp(-GRIP * h)));
  }
  // The strap: never longer than its length; slack is free.
  if (!forces.isLifted) {
    const r = rotate({x: 0, y: -rig.reach}, body.angle);
    const ring = {x: body.c.x + r.x, y: body.c.y + r.y}, distance = Math.hypot(ring.x, ring.y);
    if (distance > rig.length) correct(body, rig, r, {x: -ring.x / distance, y: -ring.y / distance}, distance - rig.length);
  }
  // Velocities from where the step left it, less the air; capped.
  const air = Math.exp(-AIR * h), spinAir = Math.exp(-SPIN_AIR * h);
  body.v = {x: ((body.c.x - before.c.x) / h) * air, y: ((body.c.y - before.c.y) / h) * air};
  body.spin = ((body.angle - before.angle) / h) * spinAir;
  const speed = Math.hypot(body.v.x, body.v.y);
  if (speed > MAX_SPEED) body.v = {x: (body.v.x / speed) * MAX_SPEED, y: (body.v.y / speed) * MAX_SPEED};
  body.spin = Math.max(-MAX_SPIN, Math.min(MAX_SPIN, body.spin));
}

/** A spring toward a target, critically damped or a little under (`ratio` below 1), stepped with the body: the card's 3D tilt. */
export function spring(state: {value: number; speed: number}, target: number, frequency: number, ratio: number, h = STEP): void {
  const omega = 2 * Math.PI * frequency;
  state.speed += (omega * omega * (target - state.value) - 2 * ratio * omega * state.speed) * h;
  state.value += state.speed * h;
}

/** How far the strap sags while slack: a parabola of its length over the straight line between its ends. */
export const sagOf = (length: number, chord: number): number => (chord >= length ? 0 : Math.sqrt((3 * chord * (length - chord)) / 8 + Math.max(0, length - chord) ** 2 / 16));
