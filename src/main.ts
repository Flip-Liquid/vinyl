import { AudioEngine } from "./audio";
import {
  type Interpolation,
  type ResampleOptions,
  type ResampleResult,
  resample,
} from "./resample";
import { type SweepShape, generateConstant, generateSweep } from "./sweep";
import { Visualizer } from "./visualizer";

// DOM refs
const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing element #${id}`);
  return el as T;
};

const sourceSelect = $<HTMLSelectElement>("source-select");
const waveShape = $<HTMLSelectElement>("wave-shape");
const waveShapeLabel = $<HTMLLabelElement>("wave-shape-label");
const sweepDuration = $<HTMLSelectElement>("sweep-duration");
const sweepDurationLabel = $<HTMLLabelElement>("sweep-duration-label");
const interpSelect = $<HTMLSelectElement>("interp-select");
const fileInput = $<HTMLInputElement>("file-input");
const fileName = $<HTMLSpanElement>("file-name");
const playBtn = $<HTMLButtonElement>("play-btn");
const stopBtn = $<HTMLButtonElement>("stop-btn");
const aliasToggle = $<HTMLInputElement>("alias-toggle");
const aliasWrap = $<HTMLLabelElement>("alias-toggle-wrapper");
const toggleState = $<HTMLSpanElement>("toggle-state");
const bypassToggle = $<HTMLInputElement>("bypass-toggle");
const bypassWrap = $<HTMLLabelElement>("bypass-toggle-wrapper");
const bypassState = $<HTMLSpanElement>("bypass-state");
const canvas = $<HTMLCanvasElement>("spectrum");
const waveformCanvas = $<HTMLCanvasElement>("waveform");
const viewSelect = $<HTMLSelectElement>("view-select");
const srcRateEl = $<HTMLElement>("source-rate");
const tgtRateEl = $<HTMLElement>("target-rate");
const nyqEl = $<HTMLElement>("nyquist");

// State
let targetRateHz = 8000;
let constantToneHz = 1000; // frequency of the constant-tone source
let resampleTimer: number | null = null;
let resampleSeq = 0; // guards against out-of-order async resamples

const engine = new AudioEngine({
  onStateChange: (playing) => {
    playBtn.textContent = playing ? "\u23F8 Pause" : "\u25B6 Play";
  },
});

const visualizer = new Visualizer({
  canvas,
  waveformCanvas,
  analyser: engine.analyser,
  sourceRateHz: engine.ctx.sampleRate,
  initialTargetRateHz: targetRateHz,
  onTargetRateChange: (rate) => {
    targetRateHz = rate;
    updateRateReadouts();
  },
  onDragRelease: () => {
    scheduleResample(0); // immediate on release
  },
  onToneChange: (hz) => {
    // Keep our copy in sync while the tone line is being dragged; the
    // visualizer draws the live value itself, so no readout to update.
    constantToneHz = hz;
  },
  onToneDragRelease: (hz) => {
    constantToneHz = hz;
    if (sourceSelect.value === "constant") {
      // Regenerate the tone at the new frequency and restart playback so
      // the change is immediately audible.
      void loadConstant().then(() => engine.play());
    }
  },
  getPlaybackProgress: () => engine.playbackProgress(),
});
visualizer.start();

function applyView() {
  const v = viewSelect.value;
  // "sampling" shows both canvases: the (draggable) spectrum on top and the
  // zoomed sampling-detail diagram below.
  const showSpectrum = v === "spectrum" || v === "both" || v === "sampling";
  const showWaveform = v === "waveform" || v === "both" || v === "sampling";
  canvas.hidden = !showSpectrum;
  waveformCanvas.hidden = !showWaveform;
  visualizer.setSamplingDetail(v === "sampling");
  // Give the browser one frame to apply layout, then re-measure the canvases.
  requestAnimationFrame(() => visualizer.refreshLayout());
}
viewSelect.addEventListener("change", applyView);
applyView();

// ---------- Rate readouts ----------

function updateRateReadouts() {
  const srcRate = engine.sourceRate;
  srcRateEl.textContent = srcRate.toString();
  tgtRateEl.textContent = targetRateHz.toString();
  nyqEl.textContent = Math.floor(targetRateHz / 2).toString();
  visualizer.setSourceRate(srcRate);
  visualizer.setTargetRate(targetRateHz);
}

function setTargetRate(rate: number) {
  targetRateHz = rate;
  updateRateReadouts();
}

// Pick a target rate a little above 2x the tone so the constant-tone demo
// defaults into the "reconstructable" regime (strictly above Nyquist) rather
// than sitting right on the 2x boundary, which is the pathological case.
function niceRateForTone(toneHz: number): number {
  const rounded = Math.round((2.4 * toneHz) / 100) * 100;
  return Math.max(2000, Math.min(engine.sourceRate, rounded));
}

// ---------- Resampling ----------

function scheduleResample(delayMs = 150) {
  if (resampleTimer != null) window.clearTimeout(resampleTimer);
  resampleTimer = window.setTimeout(() => {
    resampleTimer = null;
    void performResample();
  }, delayMs);
}

async function performResample() {
  const source = engine.sourceBuffer;
  if (!source) return;
  const seq = ++resampleSeq;

  // Bypass: always play the original untouched buffer; no sampling to show.
  if (bypassToggle.checked) {
    engine.setPlaybackBuffer(source);
    visualizer.setSampleView(null);
    return;
  }

  // If target rate is essentially the source rate, just use the original;
  // the samples would coincide with the source so there's nothing to show.
  if (targetRateHz >= source.sampleRate - 100) {
    if (seq !== resampleSeq) return;
    engine.setPlaybackBuffer(source);
    visualizer.setSampleView(null);
    return;
  }

  const opts: ResampleOptions = {
    antiAlias: aliasToggle.checked,
    interpolation: interpSelect.value as Interpolation,
  };

  let result: ResampleResult;
  try {
    result = await resample(source, targetRateHz, opts);
  } catch (err) {
    console.error("resample failed", err);
    return;
  }
  if (seq !== resampleSeq) return; // superseded
  engine.setPlaybackBuffer(result.buffer);

  // Feed the sampling-detail overlay. The faint "original" trace is the raw
  // (pre-filter) source, while the captured sample dots come from what the
  // sampler actually saw (post anti-alias filter, when enabled).
  visualizer.setSampleView({
    sourceRate: source.sampleRate,
    targetRate: targetRateHz,
    fundamentalHz: sourceSelect.value === "constant" ? constantToneHz : null,
    original: source.getChannelData(0),
    reconstructed: result.buffer.getChannelData(0),
    sampleTimes: result.sampleTimes,
    sampleValues: result.sampleValues,
    interpolation: opts.interpolation,
  });
}

// ---------- Source loading ----------

async function loadSweep() {
  const duration = parseFloat(sweepDuration.value) || 5;
  const shape = waveShape.value as SweepShape;
  const buffer = generateSweep(engine.ctx, {
    shape,
    f0: 20,
    f1: 20000,
    duration,
    amplitude: 0.5,
  });
  engine.setOriginalBuffer(buffer);
  fileName.textContent = "";
  targetRateHz = Math.min(targetRateHz, buffer.sampleRate);
  updateRateReadouts();
  await performResample();
}

async function loadConstant() {
  const shape = waveShape.value as SweepShape;
  const buffer = generateConstant(engine.ctx, {
    shape,
    frequency: constantToneHz,
    duration: 5,
    amplitude: 0.5,
  });
  engine.setOriginalBuffer(buffer);
  fileName.textContent = "";
  targetRateHz = Math.min(targetRateHz, buffer.sampleRate);
  updateRateReadouts();
  await performResample();
}

async function loadFile(file: File) {
  const bytes = await file.arrayBuffer();
  try {
    const buffer = await engine.decode(bytes);
    engine.setOriginalBuffer(buffer);
    fileName.textContent = file.name;
    targetRateHz = Math.min(targetRateHz, buffer.sampleRate);
    updateRateReadouts();
    await performResample();
  } catch (err) {
    console.error("decode failed", err);
    fileName.textContent = `Failed to decode ${file.name}`;
  }
}

// ---------- Event wiring ----------

function updateSourceControlVisibility() {
  const src = sourceSelect.value;
  const isSweep = src === "sweep";
  const isConstant = src === "constant";
  const isGenerated = isSweep || isConstant;

  waveShapeLabel.style.display = isGenerated ? "" : "none";
  sweepDurationLabel.style.display = isSweep ? "" : "none";
}

sourceSelect.addEventListener("change", () => {
  updateSourceControlVisibility();
  const src = sourceSelect.value;
  if (src === "sweep") {
    visualizer.setToneEnabled(false);
    void loadSweep();
  } else if (src === "constant") {
    // Enable the draggable tone marker and default the sample rate to just
    // above 2x the tone so the demo opens in the reconstructable regime.
    visualizer.setToneEnabled(true);
    visualizer.setTone(constantToneHz);
    setTargetRate(niceRateForTone(constantToneHz));
    void loadConstant();
  } else {
    visualizer.setToneEnabled(false);
    fileInput.click();
  }
});

waveShape.addEventListener("change", () => {
  if (sourceSelect.value === "sweep") {
    void loadSweep();
  } else if (sourceSelect.value === "constant") {
    void loadConstant().then(() => engine.play());
  }
});

sweepDuration.addEventListener("change", () => {
  if (sourceSelect.value === "sweep") {
    void loadSweep();
  }
});

interpSelect.addEventListener("change", () => {
  // Re-reconstruct with the new interpolator. setPlaybackBuffer keeps
  // playback going if it was already playing, and the overlay refreshes.
  void performResample();
});

fileInput.addEventListener("change", () => {
  const file = fileInput.files?.[0];
  if (file) {
    void loadFile(file);
  } else {
    // user cancelled; revert to sweep selection if nothing loaded
    sourceSelect.value = "sweep";
    updateSourceControlVisibility();
    visualizer.setToneEnabled(false);
  }
});

playBtn.addEventListener("click", () => {
  if (engine.isPlaying) {
    engine.stop();
  } else {
    void engine.play();
  }
});

stopBtn.addEventListener("click", () => engine.stop());

aliasToggle.addEventListener("change", () => {
  updateToggleAppearance();
  void performResample();
});

bypassToggle.addEventListener("change", () => {
  updateToggleAppearance();
  void performResample();
});

function updateToggleAppearance() {
  const bypassOn = bypassToggle.checked;
  bypassState.textContent = bypassOn ? "ON" : "OFF";
  bypassWrap.classList.toggle("active", bypassOn);

  // When bypass is on, the anti-alias toggle has no effect; dim it visually
  // and disable the checkbox to make that clear.
  aliasToggle.disabled = bypassOn;
  aliasWrap.style.opacity = bypassOn ? "0.4" : "";
  aliasWrap.style.pointerEvents = bypassOn ? "none" : "";

  const aliasOn = aliasToggle.checked;
  toggleState.textContent = aliasOn ? "ON" : "OFF";
  if (aliasOn || bypassOn) {
    aliasWrap.classList.remove("warning");
  } else {
    aliasWrap.classList.add("warning");
  }
}

// ---------- Bootstrap ----------

updateToggleAppearance();
updateSourceControlVisibility();
void loadSweep();
