import { AudioEngine } from "./audio";
import { resampleFiltered, resampleNaive } from "./resample";
import { type SweepShape, generateSweep } from "./sweep";
import { Visualizer } from "./visualizer";

// DOM refs
const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing element #${id}`);
  return el as T;
};

const sourceSelect = $<HTMLSelectElement>("source-select");
const sweepShape = $<HTMLSelectElement>("sweep-shape");
const sweepShapeLabel = $<HTMLLabelElement>("sweep-shape-label");
const sweepDuration = $<HTMLSelectElement>("sweep-duration");
const sweepDurationLabel = $<HTMLLabelElement>("sweep-duration-label");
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
  getPlaybackProgress: () => engine.playbackProgress(),
});
visualizer.start();

function applyView() {
  const v = viewSelect.value;
  const showSpectrum = v === "spectrum" || v === "both";
  const showWaveform = v === "waveform" || v === "both";
  canvas.hidden = !showSpectrum;
  waveformCanvas.hidden = !showWaveform;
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

  // Bypass: always play the original untouched buffer.
  if (bypassToggle.checked) {
    engine.setPlaybackBuffer(source);
    return;
  }

  // If target rate is essentially the source rate, just use original
  if (targetRateHz >= source.sampleRate - 100) {
    if (seq !== resampleSeq) return;
    engine.setPlaybackBuffer(source);
    return;
  }

  const antiAlias = aliasToggle.checked;
  let out: AudioBuffer;
  try {
    if (antiAlias) {
      out = await resampleFiltered(source, targetRateHz);
    } else {
      out = resampleNaive(source, targetRateHz);
    }
  } catch (err) {
    console.error("resample failed", err);
    return;
  }
  if (seq !== resampleSeq) return; // superseded
  engine.setPlaybackBuffer(out);
}

// ---------- Source loading ----------

async function loadSweep() {
  const duration = parseFloat(sweepDuration.value) || 5;
  const shape = sweepShape.value as SweepShape;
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

sourceSelect.addEventListener("change", () => {
  if (sourceSelect.value === "sweep") {
    sweepShapeLabel.style.display = "";
    sweepDurationLabel.style.display = "";
    void loadSweep();
  } else {
    sweepShapeLabel.style.display = "none";
    sweepDurationLabel.style.display = "none";
    fileInput.click();
  }
});

sweepShape.addEventListener("change", () => {
  if (sourceSelect.value === "sweep") {
    void loadSweep();
  }
});

sweepDuration.addEventListener("change", () => {
  if (sourceSelect.value === "sweep") {
    void loadSweep();
  }
});

fileInput.addEventListener("change", () => {
  const file = fileInput.files?.[0];
  if (file) {
    void loadFile(file);
  } else {
    // user cancelled; revert to sweep selection if nothing loaded
    sourceSelect.value = "sweep";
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
void loadSweep();
