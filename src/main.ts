import { LocomotiveAudio } from "./audio.js";
import { DEFAULT_SOUND, SOUND_STORAGE_KEY, soundPlan, soundPreferences } from "./sound-model.js";
import { draw } from "./canvas.js";
import { encode, readSave, STORAGE_KEY } from "./persistence.js";
import {
  autopilotBlockReason,
  autopilotControls,
  engageAutopilot,
  updateAutopilot,
  type Autopilot,
} from "./physics/autopilot.js";
import { cutoffPercent } from "./physics/cylinder.js";
import {
  addCoal,
  changeTerrain,
  initialState,
  inspect,
  manage,
  step,
  validateState,
  type Management,
} from "./physics/simulation.js";
import { ATM } from "./physics/thermo.js";
import { DT, type Alert, type Controls, type Specs } from "./physics/types.js";

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing interface element: ${id}`);
  return found as T;
}
let state = initialState(),
  diagnostics = inspect(state),
  running = false,
  dirty = true;
let playbackSpeed = 1;
let ashChuteOpen = false;
let autopilot: Autopilot | null = null;
let rememberedTargets: Autopilot["targets"] | undefined;
let appliedControls: Controls | null = null;
let efficiencyTipDismissed = false;
let lastSave = 0,
  toastTimer = 0;
const canvas = element<HTMLCanvasElement>("schematic");
const setText = (id: string, text: string): void => {
  const e = element(id);
  if (e.textContent !== text) e.textContent = text;
};
let sound = { ...DEFAULT_SOUND };
try {
  sound = soundPreferences(localStorage.getItem(SOUND_STORAGE_KEY));
} catch {
  /* Session-only audio preferences. */
}
let whistleHeld = false;
function soundStatus(message: string, retry: boolean): void {
  setText("sound-status", message);
  element("sound-status").hidden = !message;
  element("sound-retry").hidden = !retry;
}
const audio = new LocomotiveAudio(soundStatus);
function updateSound(): void {
  audio.update(
    soundPlan(cabState(), diagnostics, playbackSpeed, running, document.hidden, whistleHeld, sound),
  );
}
function holdWhistle(held: boolean): void {
  whistleHeld = held;
  element("whistle").setAttribute("aria-pressed", String(held));
  element("whistle").classList.toggle("held", held);
  updateSound();
}
function syncSoundSettings(): void {
  element<HTMLInputElement>("sound-enabled").checked = sound.enabled;
  element<HTMLInputElement>("sound-volume").value = String(Math.round(sound.volume * 100));
  setText("sound-volume-value", `${Math.round(sound.volume * 100)}%`);
  element<HTMLButtonElement>("whistle").disabled = !sound.enabled || sound.volume === 0;
}
function saveSoundSettings(): void {
  if (!sound.enabled || sound.volume === 0) holdWhistle(false);
  try {
    localStorage.setItem(SOUND_STORAGE_KEY, JSON.stringify(sound));
  } catch {
    soundStatus("Sound preferences apply to this session only.", false);
  }
  syncSoundSettings();
  updateSound();
  void audio.unlock(sound);
}
element("sound-enabled").addEventListener("change", () => {
  sound.enabled = element<HTMLInputElement>("sound-enabled").checked;
  saveSoundSettings();
});
element("sound-volume").addEventListener("input", () => {
  sound.volume = Number(element<HTMLInputElement>("sound-volume").value) / 100;
  saveSoundSettings();
});
element("sound-retry").addEventListener("click", () => void audio.unlock(sound));
for (const event of ["pointerdown", "keydown"] as const)
  document.addEventListener(
    event,
    () => {
      void audio.unlock(sound);
    },
    { capture: true },
  );
const whistleButton = element<HTMLButtonElement>("whistle");
whistleButton.addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || whistleButton.disabled) return;
  whistleButton.setPointerCapture(event.pointerId);
  holdWhistle(true);
});
for (const event of ["pointerup", "pointercancel", "lostpointercapture", "blur"] as const)
  whistleButton.addEventListener(event, () => holdWhistle(false));
whistleButton.addEventListener("keydown", (event) => {
  if (event.key === " " || event.key === "Enter") {
    event.preventDefault();
    holdWhistle(true);
  }
});
whistleButton.addEventListener("keyup", (event) => {
  if (event.key === " " || event.key === "Enter") {
    event.preventDefault();
    holdWhistle(false);
  }
});
syncSoundSettings();

function toast(message: string): void {
  const e = element("toast");
  e.textContent = message;
  e.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    e.hidden = true;
  }, 4500);
}
function save(): void {
  try {
    localStorage.setItem(STORAGE_KEY, encode(state, false, efficiencyTipDismissed));
    setText("save-status", "Your data: Saved on this device");
  } catch {
    setText("save-status", "Your data: Storage unavailable · session only");
  }
  lastSave = performance.now();
}
function setRunning(value: boolean): void {
  running = value;
  element("canvas-paused").hidden = running;
  if (!running) releaseHeldControls();
  const button = element<HTMLButtonElement>("run");
  const label = running ? "Pause simulation" : "Resume simulation";
  button.setAttribute("aria-label", label);
  button.title = label;
  button.setAttribute("aria-pressed", String(running));
  button.innerHTML = `<span aria-hidden="true">${running ? "Ⅱ" : "▶"}</span>`;
  sync();
  dirty = true;
  updateSound();
  if (!running) save();
}
function report(error: unknown): void {
  setRunning(false);
  setText("error-message", error instanceof Error ? error.message : String(error));
  const modal = element<HTMLDialogElement>("error-modal");
  if (!modal.open) modal.showModal();
}
function cabState(): typeof state {
  if (!appliedControls) return state;
  const { throttle, reverser, pump, stoker } = appliedControls;
  return { ...state, controls: { ...state.controls, throttle, reverser, pump, stoker } };
}
function disengageAutopilot(): void {
  if (autopilot) rememberedTargets = autopilot.targets;
  autopilot = null;
  appliedControls = null;
}
function advance(): void {
  try {
    const pilot =
      autopilot && !autopilotBlockReason(state, diagnostics, autopilot.targets)
        ? updateAutopilot(autopilot, state, diagnostics, DT)
        : null;
    // Keep the selected drive between controller updates. sync() refreshes it on slider changes.
    const heldDrive = pilot?.automatic === autopilot?.automatic ? appliedControls : null;
    const controls = pilot
      ? autopilotControls(pilot, state, diagnostics, DT, heldDrive ?? undefined)
      : null;
    const next = step(controls ? { ...state, controls } : state, DT, { ashChuteOpen });
    // Physics uses the applied commands. The sliders and snapshots retain manual inputs.
    state = controls ? { ...next.state, controls: state.controls } : next.state;
    diagnostics = next.diagnostics;
    if (pilot && !autopilotBlockReason(state, diagnostics, pilot.targets)) {
      autopilot = pilot;
      appliedControls = controls;
    } else disengageAutopilot();
    dirty = true;
  } catch (error) {
    disengageAutopilot();
    report(error);
  }
}

function syncAutopilot(): void {
  const input = element<HTMLInputElement>("autopilot");
  const targets = autopilot?.targets;
  const reason = autopilotBlockReason(state, diagnostics, targets ?? rememberedTargets);
  input.checked = autopilot !== null;
  input.disabled = Boolean(reason);
  const label = element("autopilot-switch");
  if (label.title !== reason) label.title = reason;
  setText(
    "autopilot-status",
    targets
      ? `Targets · ${(targets.speed * 3.6).toFixed(1)} km/h · ${((targets.pressure - ATM) / 1e5).toFixed(2)} bar · ${(targets.level * 100).toFixed(0)}% water`
      : reason,
  );
  element("autopilot-status").hidden = !targets && !reason;
  element("autopilot-reset").hidden = !autopilot;
  setText("autopilot-limit", autopilot?.limit ?? "");
  element("autopilot-limit").hidden = !autopilot?.limit;
  element("autopilot-override").hidden = !targets;
}

function sync(): void {
  if (autopilot && autopilotBlockReason(state, diagnostics, autopilot.targets))
    disengageAutopilot();
  appliedControls = autopilot ? autopilotControls(autopilot, state, diagnostics, DT) : null;
  syncAutopilot();
  for (const id of ["throttle", "reverser", "stoker", "pump", "brake"] as const)
    element<HTMLInputElement>(id).value = String(Math.round(state.controls[id] * 100));
  element<HTMLInputElement>("sand").checked = state.controls.sand;
  for (const id of ["vent", "blowdown"] as const) {
    element(id).classList.toggle("held", state.controls[id]);
    element(id).setAttribute("aria-pressed", String(state.controls[id]));
  }
  element("automatic-firing").hidden = !state.specs.automaticStoker;
  element("manual-firing").hidden = state.specs.automaticStoker;
  for (const id of ["condenser", "automaticStoker"] as const) {
    const input = element<HTMLInputElement>(id);
    input.checked = state.specs[id];
    input.disabled = running;
  }
  for (const id of ["passenger", "freight", "reliefPressure"] as const) {
    const input = element<HTMLInputElement>(id);
    input.value = String(
      id === "reliefPressure" ? Math.round((state.specs[id] - ATM) / 1e4) / 10 : state.specs[id],
    );
    input.disabled =
      running || ((id === "passenger" || id === "freight") && Math.abs(state.speed) > 0.05);
  }
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-manage]"))
    button.disabled = running;
  element<HTMLSelectElement>("terrain-mode").value = state.terrain.generated ? "generated" : "flat";
  element<HTMLSelectElement>("terrain-mode").disabled = running;
  element("management-lock").hidden = !running;
  element("specs-lock").hidden = !running;
  element<HTMLButtonElement>("coal-charge").disabled = state.bunker <= 0 || state.fire.coal >= 600;
}

function render(): void {
  if (!dirty) return;
  dirty = false;
  const cab = cabState();
  const { throttle, reverser, brake, pump, stoker } = cab.controls;
  syncAutopilot();
  setText("pump-value", `${Math.round(pump * 100)}%`);
  setText("stoker-value", `${Math.round(stoker * 100)}%`);
  setText(
    "cutoff-label",
    `Admission cutoff ${(cutoffPercent(reverser) * 100).toFixed(0)}% of stroke`,
  );
  element("efficiency-tip").hidden =
    efficiencyTipDismissed || throttle === 0 || throttle >= Math.abs(reverser);
  const driveWarning = (throttle === 0) !== (reverser === 0);
  const brakeWarning = brake !== 0 && (throttle !== 0 || reverser !== 0);
  const gearValue =
    reverser === 0
      ? "Neutral"
      : `${reverser > 0 ? "Fwd" : "Rev"} ${Math.round(Math.abs(reverser) * 100)}%`;
  setText("throttle-value", `${Math.round(throttle * 100)}%${driveWarning ? " ⚠️" : ""}`);
  setText("reverser-value", `${gearValue}${driveWarning ? " ⚠️" : ""}`);
  setText("brake-value", `${Math.round(brake * 100)}%${brakeWarning ? " ⚠️" : ""}`);
  const cabDiagnostics = autopilot
    ? { ...diagnostics, alerts: diagnostics.alerts.filter((a) => a.id !== "firebox-coal") }
    : diagnostics;
  const notes: Alert[] = [...cabDiagnostics.alerts];
  if (driveWarning)
    notes.push({
      id: "drive-controls",
      text: "Open the throttle and set the running gear forward to move forward.",
      severity: "warning",
    });
  if (brakeWarning)
    notes.push({ id: "brake", text: "Release the train brake to move.", severity: "warning" });
  setText("track-slope", `${((diagnostics.trackAngle * 180) / Math.PI).toFixed(1)}°`);
  setText("track-distance", `${(state.distance / 1000).toFixed(2)} km`);
  setText("track-altitude", `${state.altitude.toFixed(0)} m`);
  const seconds = Math.floor(state.time + 1e-9);
  setText(
    "clock",
    `🕒 ${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`,
  );
  element("stat-speed").innerHTML =
    `${(Math.abs(state.speed) * 3.6).toFixed(2)} <small>km/h</small>`;
  setText(
    "stat-direction",
    Math.abs(state.speed) < 0.01
      ? "At standstill"
      : state.speed > 0
        ? "going forward →"
        : "← going backward",
  );
  const indicatedKilowatts = (diagnostics.power / 1000).toFixed(0);
  const railKilowatts = (diagnostics.tractionPower / 1000).toFixed(0);
  element("stat-power").innerHTML = `${indicatedKilowatts} <small>kW</small>`;
  element("stat-traction").hidden =
    diagnostics.slipPower <= 0 || railKilowatts === indicatedKilowatts;
  setText("stat-traction", `${railKilowatts} kW at the rail`);
  element("stat-efficiency").innerHTML =
    diagnostics.efficiency === null
      ? "—"
      : `${(diagnostics.efficiency * 100).toFixed(1)} <small>%</small>`;
  element("stat-enthalpy").innerHTML =
    `${(diagnostics.enthalpy / 1e9).toFixed(2)} <small>GJ</small>`;
  setText(
    "phase-label",
    diagnostics.boiler.phase === "two-phase"
      ? "Water and steam are at equilibrium."
      : diagnostics.boiler.phase === "supercritical"
        ? "Supercritical fluid; no water level. Wow, nice!"
        : diagnostics.boiler.phase === "liquid"
          ? "Liquid-filled boiler!"
          : "Vapor-only boiler!",
  );
  const alertKey = notes.map((a) => a.id).join(",");
  const alerts = element("alerts");
  if (alerts.dataset.key !== alertKey) {
    alerts.dataset.key = alertKey;
    alerts.replaceChildren();
    for (const a of notes.length
      ? notes
      : [{ id: "clear", text: "No operating alerts.", severity: "info" }]) {
      const item = document.createElement("div");
      item.className = `alert ${a.severity}`;
      item.textContent = a.text;
      item.dataset.alert = a.id;
      alerts.append(item);
    }
  }
  setText("alert-count", notes.length ? `${notes.length} ACTIVE` : "ALL CLEAR");
  if (!element("panel-cab").hidden) draw(canvas, cab, cabDiagnostics);
}

const tabs = [...document.querySelectorAll<HTMLButtonElement>("[role=tab]")];
function tab(button: HTMLButtonElement): void {
  for (const current of tabs) {
    const selected = current === button;
    current.setAttribute("aria-selected", String(selected));
    current.tabIndex = selected ? 0 : -1;
    element(current.getAttribute("aria-controls")!).hidden = !selected;
  }
  dirty = true;
  render();
}
tabs.forEach((button, i) => {
  button.tabIndex = i === 0 ? 0 : -1;
  button.addEventListener("click", () => tab(button));
  button.addEventListener("keydown", (e) => {
    let next: number;
    if (e.key === "ArrowRight") next = (i + 1) % tabs.length;
    else if (e.key === "ArrowLeft") next = (i + tabs.length - 1) % tabs.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = tabs.length - 1;
    else return;
    e.preventDefault();
    const target = tabs[next]!;
    tab(target);
    target.focus();
  });
});

element("dismiss-efficiency-tip").addEventListener("click", () => {
  efficiencyTipDismissed = true;
  element("efficiency-tip").hidden = true;
  element("throttle").focus();
  save();
});
element<HTMLInputElement>("autopilot").addEventListener("change", (event) => {
  const input = event.currentTarget as HTMLInputElement;
  if (input.checked && !autopilot) {
    autopilot = engageAutopilot(state, diagnostics, DT, rememberedTargets);
    if (autopilot) {
      state = {
        ...state,
        controls: { ...state.controls, throttle: 0, reverser: 0, pump: 0, stoker: 0 },
      };
    }
  } else if (!input.checked) disengageAutopilot();
  sync();
  dirty = true;
  save();
});
element("autopilot-reset").addEventListener("click", () => {
  if (!autopilot) return;
  const reset = engageAutopilot(cabState(), diagnostics, DT);
  if (!reset) return;
  autopilot = reset;
  sync();
  dirty = true;
});
for (const id of ["throttle", "reverser", "stoker", "pump", "brake"] as const) {
  element<HTMLInputElement>(id).addEventListener("input", () => {
    const value = Number(element<HTMLInputElement>(id).value) / 100;
    if ((id === "brake" && value > 0) || (id === "reverser" && value < 0)) {
      disengageAutopilot();
      dirty = true;
    }
    if (
      id === "reverser" &&
      value !== 0 &&
      Math.abs(state.speed) > 0.05 &&
      Math.sign(value) !== Math.sign(state.speed)
    ) {
      sync();
      return;
    }
    const controls: Controls = { ...state.controls, [id]: value };
    state = { ...state, controls };
    sync();
    dirty = true;
    save();
  });
}
element<HTMLInputElement>("sand").addEventListener("change", () => {
  state = {
    ...state,
    controls: { ...state.controls, sand: element<HTMLInputElement>("sand").checked },
  };
  if (autopilot) sync();
  dirty = true;
  save();
});
element("coal-charge").addEventListener("click", () => {
  state = addCoal(state);
  sync();
  dirty = true;
  save();
});

const heldControls = ["vent", "blowdown", "ash-chute"] as const;
function holdControl(id: (typeof heldControls)[number], value: boolean): void {
  if (id === "ash-chute") ashChuteOpen = value;
  else state = { ...state, controls: { ...state.controls, [id]: value } };
  element(id).classList.toggle("held", value);
  element(id).setAttribute("aria-pressed", String(value));
  dirty = true;
}
for (const id of heldControls) {
  const button = element<HTMLButtonElement>(id);
  button.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    button.setPointerCapture(e.pointerId);
    holdControl(id, true);
  });
  for (const event of ["pointerup", "pointercancel", "lostpointercapture"] as const)
    button.addEventListener(event, () => holdControl(id, false));
  button.addEventListener("keydown", (e) => {
    if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      holdControl(id, true);
    }
  });
  button.addEventListener("keyup", (e) => {
    if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      holdControl(id, false);
    }
  });
  button.addEventListener("blur", () => holdControl(id, false));
}
function releaseHeldControls(): void {
  for (const id of heldControls) holdControl(id, false);
}
window.addEventListener("blur", () => {
  holdWhistle(false);
  releaseHeldControls();
  save();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    holdWhistle(false);
    setRunning(false);
  }
  updateSound();
});
window.addEventListener("pagehide", () => {
  holdWhistle(false);
  audio.silence();
  releaseHeldControls();
  save();
});

element("terrain-mode").addEventListener("change", () => {
  if (running) {
    sync();
    return;
  }
  try {
    const generated = element<HTMLSelectElement>("terrain-mode").value === "generated";
    const seed = generated ? crypto.getRandomValues(new Uint32Array(1))[0]! : 0;
    state = changeTerrain(state, generated, seed);
    diagnostics = inspect(state);
    sync();
    dirty = true;
    save();
    render();
    toast(
      generated
        ? "A new railway landscape is ready."
        : "Flat track. Generated terrain has been cleared.",
    );
  } catch (error) {
    report(error);
  }
});

for (const id of [
  "condenser",
  "automaticStoker",
  "passenger",
  "freight",
  "reliefPressure",
] as const) {
  element<HTMLInputElement>(id).addEventListener("change", () => {
    if (running || ((id === "passenger" || id === "freight") && Math.abs(state.speed) > 0.05)) {
      sync();
      return;
    }
    const input = element<HTMLInputElement>(id);
    if (!input.checkValidity() || input.value.trim() === "") {
      toast("Enter a value within the displayed range.");
      sync();
      return;
    }
    const value =
      id === "condenser" || id === "automaticStoker"
        ? input.checked
        : id === "reliefPressure"
          ? Number(input.value) * 1e5 + ATM
          : Number(input.value);
    const specs: Specs = { ...state.specs, [id]: value };
    const next = { ...state, specs };
    try {
      validateState(next);
      state = next;
      diagnostics = inspect(state);
      sync();
      dirty = true;
      save();
    } catch (error) {
      sync();
      toast(error instanceof Error ? error.message : String(error));
    }
  });
}

for (const button of document.querySelectorAll<HTMLButtonElement>("[data-manage]")) {
  button.addEventListener("click", () => {
    if (running) return;
    try {
      const next = manage(state, button.dataset.manage as Management);
      state = next.state;
      diagnostics = inspect(state);
      setText(
        "management-result",
        `External change: ${next.mass >= 0 ? "+" : ""}${next.mass.toFixed(1)} kg; ${next.energy >= 0 ? "+" : ""}${(next.energy / 1e6).toFixed(1)} MJ. Ready when you are.`,
      );
      sync();
      dirty = true;
      save();
    } catch (error) {
      report(error);
    }
  });
}
element("run").addEventListener("click", () => {
  if (!element<HTMLDialogElement>("error-modal").open) setRunning(!running);
});
const speedButtons = [...document.querySelectorAll<HTMLButtonElement>("[data-speed]")];
function setPlaybackSpeed(speed: number): void {
  playbackSpeed = speed;
  for (const button of speedButtons)
    button.setAttribute("aria-pressed", String(Number(button.dataset.speed) === playbackSpeed));
}
for (const button of speedButtons) {
  button.addEventListener("click", () => {
    if (element<HTMLDialogElement>("error-modal").open) return;
    const speed = Number(button.dataset.speed);
    const enabling = playbackSpeed !== speed;
    setPlaybackSpeed(enabling ? speed : 1);
    if (enabling) setRunning(true);
  });
}
element("error-close").addEventListener("click", () =>
  element<HTMLDialogElement>("error-modal").close(),
);
element("save-snapshot").addEventListener("click", () => {
  const url = URL.createObjectURL(
    new Blob([encode(state, true, efficiencyTipDismissed)], { type: "application/json" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = "ps-choo-choo-snapshot.json";
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
});
const snapshotFile = element<HTMLInputElement>("snapshot-file");
const loadButton = element<HTMLButtonElement>("load-snapshot");
loadButton.addEventListener("click", () => {
  setRunning(false);
  snapshotFile.value = "";
  snapshotFile.click();
});
snapshotFile.addEventListener("change", async () => {
  const file = snapshotFile.files?.[0];
  if (!file) return;
  setRunning(false);
  loadButton.disabled = true;
  snapshotFile.disabled = true;
  try {
    const loaded = readSave(await file.text(), true);
    const loadedDiagnostics = inspect(loaded.state);
    disengageAutopilot();
    state = loaded.state;
    efficiencyTipDismissed ||= loaded.efficiencyTipDismissed;
    diagnostics = loadedDiagnostics;
    setPlaybackSpeed(1);
    setRunning(false);
    render();
    toast("Snapshot loaded. The simulation is paused.");
  } catch (error) {
    report(
      new Error(
        `Could not load snapshot: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  } finally {
    snapshotFile.value = "";
    snapshotFile.disabled = false;
    loadButton.disabled = false;
  }
});
element("reset").addEventListener("click", () => {
  setRunning(false);
  element<HTMLDialogElement>("reset-modal").showModal();
});
element("reset-cancel").addEventListener("click", () =>
  element<HTMLDialogElement>("reset-modal").close(),
);
element("reset-confirm").addEventListener("click", () => {
  disengageAutopilot();
  setPlaybackSpeed(1);
  state = initialState();
  diagnostics = inspect(state);
  setRunning(false);
  element<HTMLDialogElement>("reset-modal").close();
  dirty = true;
  sync();
  save();
  render();
  toast("A fresh locomotive is ready.");
});

try {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (raw) {
    const loaded = readSave(raw);
    state = loaded.state;
    efficiencyTipDismissed = loaded.efficiencyTipDismissed;
    diagnostics = inspect(state);
    tab(element<HTMLButtonElement>("tab-cab"));
    setText("save-status", "Your data: Restored from saved · paused");
  }
} catch (error) {
  setText("save-status", "Your data: Saved snapshot unavailable");
  setText(
    "error-message",
    `Could not restore the saved snapshot. A fresh paused locomotive is available. ${error instanceof Error ? error.message : ""}`,
  );
  element<HTMLDialogElement>("error-modal").showModal();
}
sync();
setInterval(() => {
  if (!running || document.hidden) return;
  // Always integrate at DT; stop the batch immediately on a failed step/pause.
  for (let i = 0; i < playbackSpeed && running; i++) advance();
  if (performance.now() - lastSave > 1000) save();
}, DT * 1000);
function frame(): void {
  updateSound();
  render();
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
new ResizeObserver(() => {
  dirty = true;
}).observe(canvas);
