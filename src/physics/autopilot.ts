import { adhesionLimit, engine, engineContext } from "./cylinder.js";
import { temperature } from "./heat.js";
import { clamp } from "./math.js";
import { resistance } from "./motion.js";
import { ATM, vaporTakeoff } from "./thermo.js";
import { DESIGN, type Controls, type Diagnostics, type State } from "./types.js";

type Drive = Pick<Controls, "throttle" | "reverser">;
type Commands = Pick<Controls, keyof Drive | "pump" | "stoker">;
type ForceAt = (drive: Drive) => number;
type ForceSample = { setting: number; force: number };

export interface Autopilot {
  targets: { speed: number; pressure: number; level: number };
  integrals: { speed: number; pressure: number; level: number; coal: number };
  automatic: Commands;
  elapsed: number;
  limit: string;
}

// Evaluate the actuator map at a slower cadence than the thermodynamic model.
const CONTROL_PERIOD = 0.25;
const MIN_FORWARD_GEAR = 0.01;
const COAST: Drive = { throttle: 0, reverser: 0 };
const SPEED_KP = 48_000; // N/(m/s)
const SPEED_KI = 2_500;
const PRESSURE_KP = 32; // kg/bar
const COAL_KP = 0.018; // fraction of stoker capacity per kg

function pressureCeiling(state: State): number {
  const relief = state.specs.reliefPressure;
  return relief - Math.min(25_000, (relief - ATM) * 0.05);
}

export function autopilotBlockReason(
  state: State,
  d: Diagnostics,
  targets?: Autopilot["targets"],
): string {
  if (!state.specs.automaticStoker) return "Enable Automatic coal stoker in Specifications.";
  if (state.controls.brake > 0) return "Release the train brake.";
  if (state.speed < 0 || state.controls.reverser < 0) return "Autopilot is unavailable in reverse.";
  if (state.speed === 0) return "Get the locomotive moving forward.";
  if (d.level === null || d.level <= 0 || d.level >= 1)
    return "Autopilot requires a boiler water level between empty and full.";
  if (targets && targets.pressure > pressureCeiling(state))
    return "The relief setting is too low for the captured pressure target.";
  return "";
}

function driveForce(state: State, d: Diagnostics, dt: number): ForceAt {
  const { speed, superheaterEnergy } = state;
  const adhesion = adhesionLimit(state.controls.sand);
  const context = engineContext(
    vaporTakeoff(d.boiler),
    temperature(superheaterEnergy, DESIGN.superheaterCapacity),
    superheaterEnergy,
    1,
    MIN_FORWARD_GEAR,
    dt,
  );
  return ({ throttle, reverser }) => {
    if (throttle === 0 || reverser <= 0) return 0;
    return Math.min(adhesion, engine({ ...context, throttle, reverser }, speed).force);
  };
}

function pullFeedforward(state: State, d: Diagnostics): number {
  const grade = d.trainMass * 9.80665 * Math.sin(d.trackAngle);
  return clamp(resistance(state.speed, state.specs) + grade, 0, adhesionLimit(state.controls.sand));
}

/** Sample the increasing branch of full-throttle effort up to demand or its first peak. */
function driveRange(forceAt: ForceAt, adhesion: number, fullThrottleDemand: number) {
  const fullThrottle = (reverser: number): number => forceAt({ throttle: 1, reverser });
  const points = [{ setting: MIN_FORWARD_GEAR, force: fullThrottle(MIN_FORWARD_GEAR) }];
  for (let i = 1; i <= 10; i++) {
    const previous = points[points.length - 1]!;
    if (previous.force >= adhesion || previous.force >= fullThrottleDemand) break;
    const gear = i / 10;
    const force = fullThrottle(gear);
    if (force < previous.force) {
      const lo = points[points.length - 2];
      // Estimate the peak of a parabola through the three samples and verify it once.
      const left = lo ? (previous.force - lo.force) / (previous.setting - lo.setting) : 0;
      const right = (force - previous.force) / (gear - previous.setting);
      const peak = lo
        ? clamp(
            (lo.setting + previous.setting) / 2 +
              (left * (gear - lo.setting)) / (2 * (left - right)),
            lo.setting,
            gear,
          )
        : (previous.setting + gear) / 2;
      if (peak > (lo?.setting ?? previous.setting) && peak < gear && peak !== previous.setting) {
        const peakForce = fullThrottle(peak);
        if (peakForce > previous.force)
          points[points.length - 1] = { setting: peak, force: peakForce };
      }
      break;
    }
    points.push({ setting: gear, force });
  }
  return points;
}

function settingForForce(
  forceAt: (setting: number) => number,
  low: ForceSample,
  high: ForceSample,
  demand: number,
  maxPull: number,
): ForceSample {
  const tolerance = Math.max(100, demand * 0.01);
  let lo = low;
  let hi = high;
  let best = hi.force <= maxPull && hi.force - demand <= demand - lo.force ? hi : lo;
  for (let probe = 0; probe < 4 && Math.abs(best.force - demand) > tolerance; probe++) {
    const fraction = (demand - lo.force) / (hi.force - lo.force);
    // Keep progress through flat regions, such as a regulator setting that starves the cylinders.
    const setting = lo.setting + clamp(fraction, 0.2, 0.8) * (hi.setting - lo.setting);
    const sample = { setting, force: forceAt(setting) };
    if (sample.force <= maxPull && Math.abs(sample.force - demand) < Math.abs(best.force - demand))
      best = sample;
    if (sample.force < demand) lo = sample;
    else hi = sample;
  }
  return best;
}

function allocateDrive(
  forceAt: ForceAt,
  range: ReturnType<typeof driveRange>,
  demand: number,
  maxPull: number,
): Drive {
  demand = clamp(demand, 0, maxPull);
  if (demand === 0) return COAST;
  const first = range[0]!;
  if (demand <= first.force) {
    const throttle = settingForForce(
      (throttle) => forceAt({ throttle, reverser: first.setting }),
      { setting: 0, force: 0 },
      { setting: 1, force: first.force },
      demand,
      maxPull,
    );
    return throttle.force === 0 ? COAST : { throttle: throttle.setting, reverser: first.setting };
  }
  const index = range.findIndex(({ force }) => force >= demand);
  const hi = range[index]!;
  const lo = range[index - 1]!;
  const reverser = settingForForce(
    (reverser) => forceAt({ throttle: 1, reverser }),
    lo,
    hi,
    demand,
    maxPull,
  );
  return reverser.force === 0 ? COAST : { throttle: 1, reverser: reverser.setting };
}

/** Keep the bias bounded and integrate only towards an attainable output. */
function integrate(
  output: number,
  integral: number,
  change: number,
  upper: number,
  bound: number,
  lower = 0,
): number {
  const available = change > 0 ? Math.max(0, upper - output) : Math.min(0, lower - output);
  const increment = change > 0 ? Math.min(change, available) : Math.max(change, available);
  return clamp(integral + increment, -bound, bound);
}

export function engageAutopilot(
  state: State,
  d: Diagnostics,
  dt: number,
  targets?: Autopilot["targets"],
): Autopilot | null {
  if (autopilotBlockReason(state, d, targets) || d.level === null) return null;
  const { throttle, reverser, pump, stoker } = state.controls;
  targets ??= {
    speed: state.speed,
    pressure: Math.min(d.boiler.p, pressureCeiling(state)),
    level: d.level,
  };
  const coal = Math.min(state.fire.coal, DESIGN.activeFireCoal);
  return {
    targets,
    automatic: { throttle, reverser, pump, stoker },
    integrals: {
      speed: driveForce(state, d, dt)({ throttle, reverser }) - pullFeedforward(state, d),
      pressure: Math.min(
        DESIGN.activeFireCoal,
        coal - (PRESSURE_KP * (targets.pressure - d.boiler.p)) / 1e5,
      ),
      level: pump - Math.min(1, d.boilerOutflowRate / DESIGN.maxFeed),
      coal: stoker - d.burnRate / DESIGN.maxStoker,
    },
    elapsed: 0,
    limit: "",
  };
}

export function updateAutopilot(
  pilot: Autopilot,
  state: State,
  d: Diagnostics,
  dt: number,
): Autopilot {
  const elapsed = pilot.elapsed + dt;
  if (elapsed < CONTROL_PERIOD || d.level === null) return { ...pilot, elapsed };

  const { targets, integrals } = pilot;
  const manual = state.controls;
  const pressureError = (targets.pressure - d.boiler.p) / 1e5;
  const pressureGauge = (d.boiler.p - ATM) / 1e5;
  const levelError = targets.level - d.level;
  const speedError = targets.speed - state.speed;
  const adhesion = adhesionLimit(manual.sand);
  const pull = pullFeedforward(state, d) + SPEED_KP * speedError + integrals.speed;
  const pullDelta = SPEED_KI * speedError * elapsed;
  const derate = Math.min(
    clamp((pressureGauge - 2) / 5),
    clamp((d.level - DESIGN.tubeLevel) / 0.12),
  );
  const requestedPull = pull + Math.max(0, pullDelta);
  const driving = derate > 0 && requestedPull > 0;
  const checkOverride = pullDelta < 0 && pull > 0 && manual.throttle > 0 && manual.reverser > 0;
  const forceAt = driving || checkOverride ? driveForce(state, d, dt) : null;
  const range = driving && forceAt ? driveRange(forceAt, adhesion, requestedPull / derate) : [];
  const maxPull = Math.min(range.at(-1)?.force ?? 0, adhesion * 0.995) * derate;
  const manualPull = checkOverride && forceAt ? forceAt(manual) : 0;
  const speed = integrate(
    pull,
    integrals.speed,
    pullDelta,
    maxPull,
    adhesionLimit(true),
    manualPull,
  );
  const drive = forceAt
    ? allocateDrive(forceAt, range, pull + speed - integrals.speed, maxPull)
    : COAST;

  const steamAvailable =
    pressureGauge > (0.02 * ATM) / 1e5 && vaporTakeoff(d.boiler).phase !== "liquid";
  const pumpCapacity = steamAvailable ? Math.min(1, state.tank.mass / (DESIGN.maxFeed * dt)) : 0;
  const feedforward = Math.min(1, d.boilerOutflowRate / DESIGN.maxFeed);
  const feed = feedforward + 22 * levelError + integrals.level;
  const level = integrate(
    feed,
    integrals.level,
    0.032 * levelError * elapsed,
    pumpCapacity,
    1,
    manual.pump,
  );

  const fireLit = d.fireT > DESIGN.ignition;
  const reliefMargin = state.specs.reliefPressure - pressureCeiling(state);
  const nearRelief =
    d.reliefRate > 0 || d.boiler.p >= state.specs.reliefPressure - 0.25 * reliefMargin;
  const stokerCapacity =
    fireLit && !nearRelief
      ? clamp(
          Math.min(state.bunker, DESIGN.maxFireCoal - state.fire.coal) / (DESIGN.maxStoker * dt),
        )
      : 0;
  const bed = PRESSURE_KP * pressureError + integrals.pressure;
  const coalError = clamp(bed, 0, DESIGN.activeFireCoal) - state.fire.coal;
  const stoke = d.burnRate / DESIGN.maxStoker + COAL_KP * coalError + integrals.coal;
  const coal = integrate(
    stoke,
    integrals.coal,
    0.00045 * coalError * elapsed,
    stokerCapacity,
    1,
    manual.stoker,
  );
  const stoker = clamp(stoke + coal - integrals.coal, 0, stokerCapacity);
  // The outer loop also sees limits on increasing the bed and manual firing overrides.
  const pressure = integrate(
    bed,
    integrals.pressure,
    0.42 * pressureError * elapsed,
    fireLit && !nearRelief && state.bunker > 0 ? DESIGN.activeFireCoal : 0,
    DESIGN.activeFireCoal,
    manual.stoker > stoker ? DESIGN.activeFireCoal : 0,
  );

  let limit = "";
  if (!fireLit) limit = "The fire is below ignition temperature.";
  else if (nearRelief) limit = "Automatic firing is paused near the relief setting.";
  else if (state.bunker === 0) limit = "The coal bunker is empty.";
  else if (state.tank.mass === 0) limit = "The water tender is empty.";
  else if (derate < 1 && pull > maxPull)
    limit = "Boiler pressure or water level is limiting automatic pull.";
  else if (d.boilerOutflowRate > DESIGN.maxFeed)
    limit = "Boiler outflow exceeds feedwater capacity.";
  else if (speedError < -0.15 && pull <= 0) limit = "Coasting above the target speed.";
  else if (speedError > 0.15 && requestedPull > 0 && pull >= maxPull)
    limit = "Available pull is below the speed controller’s demand.";
  else if (pressureError > 0.25 && bed >= DESIGN.activeFireCoal)
    limit = "The fire is at its output limit.";
  else if (pressureError < -0.25 && stoker === 0 && coalError < 0)
    limit = "The fire is burning down to reduce boiler pressure.";

  return {
    targets,
    integrals: { speed, pressure, level, coal },
    automatic: {
      ...drive,
      pump: clamp(feed + level - integrals.level, 0, pumpCapacity),
      stoker,
    },
    elapsed: 0,
    limit,
  };
}

export function autopilotControls(
  pilot: Autopilot,
  state: State,
  d: Diagnostics,
  dt: number,
  heldDrive?: Drive,
): Controls {
  const manual = state.controls;
  const auto = pilot.automatic;
  let drive: Drive = heldDrive ?? auto;
  if (
    !heldDrive &&
    manual.throttle > 0 &&
    manual.reverser > 0 &&
    (manual.throttle !== auto.throttle || manual.reverser !== auto.reverser)
  ) {
    const forceAt = driveForce(state, d, dt);
    if (forceAt(manual) > forceAt(auto)) drive = manual;
  }
  return {
    ...manual,
    throttle: drive.throttle,
    reverser: drive.reverser,
    pump: Math.max(manual.pump, auto.pump),
    stoker: Math.max(manual.stoker, auto.stoker),
  };
}
