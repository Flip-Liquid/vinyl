/**
 * Frequency-domain visualizer for a Web Audio AnalyserNode.
 *
 * Draws a log-frequency spectrum with a draggable vertical Nyquist-cutoff
 * line and, optionally, a second draggable line marking a constant tone's
 * frequency. Also renders a time-domain waveform and a zoomed
 * "sampling detail" diagram that overlays the original signal, the
 * captured samples, and the reconstructed signal so the sampling theorem
 * can be seen directly.
 */

const F_MIN = 20;
const F_MAX = 22050;
const DIM_ALPHA = 0.22;
const LINE_HIT_PX = 12;

// Sampling-detail window sizing.
const DETAIL_CYCLES = 5; // cycles shown when a fundamental is known
const DETAIL_FALLBACK_INTERVALS = 24; // sample intervals shown otherwise
const DETAIL_START_FRAC = 0.4; // where in the buffer to snapshot

/** Everything the sampling-detail overlay needs for one snapshot. */
export interface SampleView {
  sourceRate: number;
  targetRate: number;
  /** Fundamental frequency of the source if known (constant tone), else null. */
  fundamentalHz: number | null;
  /** Original (pre-sampling) signal at the source rate, channel 0. */
  original: Float32Array;
  /** Reconstructed signal at the source rate, channel 0. */
  reconstructed: Float32Array;
  /** Captured-sample instants in seconds, channel 0. */
  sampleTimes: Float32Array;
  /** Captured-sample values, channel 0. */
  sampleValues: Float32Array;
  interpolation: "hold" | "sinc";
}

type DragTarget = "none" | "cutoff" | "tone";

export interface VisualizerOptions {
  canvas: HTMLCanvasElement;
  /** Optional second canvas for the waveform / sampling-detail view. */
  waveformCanvas?: HTMLCanvasElement;
  analyser: AnalyserNode;
  sourceRateHz: number;
  initialTargetRateHz: number;
  onTargetRateChange: (targetRateHz: number) => void;
  onDragRelease: (targetRateHz: number) => void;
  /** Fired continuously as the tone line is dragged. */
  onToneChange?: (toneHz: number) => void;
  /** Fired once when the tone line is released. */
  onToneDragRelease?: (toneHz: number) => void;
  /** Returns a value in [0, 1]; used to draw the playback progress bar. */
  getPlaybackProgress?: () => number;
}

export class Visualizer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private waveformCanvas: HTMLCanvasElement | null = null;
  private waveformCtx: CanvasRenderingContext2D | null = null;
  private analyser: AnalyserNode;
  private freqData: Uint8Array<ArrayBuffer>;
  private timeData: Uint8Array<ArrayBuffer>;
  private sourceRateHz: number;
  private targetRateHz: number;
  private onTargetRateChange: (r: number) => void;
  private onDragRelease: (r: number) => void;
  private onToneChange?: (r: number) => void;
  private onToneDragRelease?: (r: number) => void;
  private getPlaybackProgress?: () => number;
  private rafId: number | null = null;
  private dragTarget: DragTarget = "none";
  private hovering = false;
  private dpr = window.devicePixelRatio || 1;
  private cssWidth = 0;
  private cssHeight = 0;
  private waveCssWidth = 0;
  private waveCssHeight = 0;

  // Constant-tone marker.
  private toneEnabled = false;
  private toneHz = 1000;

  // Sampling-detail state.
  private samplingDetail = false;
  private sampleView: SampleView | null = null;

  constructor(opts: VisualizerOptions) {
    this.canvas = opts.canvas;
    const ctx = this.canvas.getContext("2d");
    if (!ctx) throw new Error("2d canvas context unavailable");
    this.ctx = ctx;
    this.analyser = opts.analyser;
    this.freqData = new Uint8Array(
      new ArrayBuffer(this.analyser.frequencyBinCount),
    );
    this.timeData = new Uint8Array(new ArrayBuffer(this.analyser.fftSize));
    if (opts.waveformCanvas) {
      this.waveformCanvas = opts.waveformCanvas;
      const wctx = this.waveformCanvas.getContext("2d");
      if (!wctx) throw new Error("2d waveform canvas context unavailable");
      this.waveformCtx = wctx;
    }
    this.sourceRateHz = opts.sourceRateHz;
    this.targetRateHz = opts.initialTargetRateHz;
    this.onTargetRateChange = opts.onTargetRateChange;
    this.onDragRelease = opts.onDragRelease;
    this.onToneChange = opts.onToneChange;
    this.onToneDragRelease = opts.onToneDragRelease;
    this.getPlaybackProgress = opts.getPlaybackProgress;

    this.resize();
    window.addEventListener("resize", this.resize);

    this.canvas.addEventListener("pointerdown", this.onPointerDown);
    this.canvas.addEventListener("pointermove", this.onPointerMove);
    this.canvas.addEventListener("pointerup", this.onPointerUp);
    this.canvas.addEventListener("pointercancel", this.onPointerUp);
    this.canvas.addEventListener("pointerleave", this.onPointerLeave);
  }

  setSourceRate(rate: number) {
    this.sourceRateHz = rate;
  }

  setTargetRate(rate: number) {
    this.targetRateHz = rate;
  }

  /** Show/hide the draggable constant-tone marker on the spectrum. */
  setToneEnabled(enabled: boolean) {
    this.toneEnabled = enabled;
  }

  setTone(hz: number) {
    this.toneHz = hz;
  }

  /** Toggle the second canvas between live waveform and sampling detail. */
  setSamplingDetail(on: boolean) {
    this.samplingDetail = on;
  }

  /** Provide the latest sampling snapshot (or null to clear). */
  setSampleView(view: SampleView | null) {
    this.sampleView = view;
  }

  start() {
    if (this.rafId != null) return;
    const tick = () => {
      this.draw();
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  stop() {
    if (this.rafId != null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private resize = () => {
    const rect = this.canvas.getBoundingClientRect();
    this.cssWidth = rect.width;
    this.cssHeight = rect.height;
    this.canvas.width = Math.floor(this.cssWidth * this.dpr);
    this.canvas.height = Math.floor(this.cssHeight * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    if (this.waveformCanvas && this.waveformCtx) {
      const wrect = this.waveformCanvas.getBoundingClientRect();
      this.waveCssWidth = wrect.width;
      this.waveCssHeight = wrect.height;
      this.waveformCanvas.width = Math.floor(this.waveCssWidth * this.dpr);
      this.waveformCanvas.height = Math.floor(this.waveCssHeight * this.dpr);
      this.waveformCtx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    }
  };

  /**
   * Call this after showing/hiding the waveform canvas via CSS so the
   * internal size matches the new layout.
   */
  refreshLayout() {
    this.resize();
  }

  // ---------- Frequency-to-x mapping (log scale) ----------

  private freqToX(freq: number): number {
    const clamped = Math.max(F_MIN, Math.min(F_MAX, freq));
    const t =
      (Math.log(clamped) - Math.log(F_MIN)) /
      (Math.log(F_MAX) - Math.log(F_MIN));
    return t * this.cssWidth;
  }

  private xToFreq(x: number): number {
    const t = Math.max(0, Math.min(1, x / this.cssWidth));
    return Math.exp(
      Math.log(F_MIN) + t * (Math.log(F_MAX) - Math.log(F_MIN)),
    );
  }

  // ---------- Pointer interactions ----------

  private cutoffX(): number {
    return this.freqToX(this.targetRateHz / 2);
  }

  private toneX(): number {
    return this.freqToX(this.toneHz);
  }

  private onPointerDown = (e: PointerEvent) => {
    const rect = this.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;

    const dCut = Math.abs(x - this.cutoffX());
    const dTone = this.toneEnabled ? Math.abs(x - this.toneX()) : Infinity;

    // Grab whichever line is nearer, if within the hit radius.
    let target: DragTarget = "none";
    if (dCut <= LINE_HIT_PX || dTone <= LINE_HIT_PX) {
      target = dTone < dCut ? "tone" : "cutoff";
    }
    if (target === "none") return;

    this.dragTarget = target;
    this.canvas.setPointerCapture(e.pointerId);
    if (target === "cutoff") this.updateTargetFromX(x);
    else this.updateToneFromX(x);
  };

  private onPointerMove = (e: PointerEvent) => {
    const rect = this.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    if (this.dragTarget === "cutoff") {
      this.updateTargetFromX(x);
    } else if (this.dragTarget === "tone") {
      this.updateToneFromX(x);
    } else {
      const near =
        Math.abs(x - this.cutoffX()) <= LINE_HIT_PX ||
        (this.toneEnabled && Math.abs(x - this.toneX()) <= LINE_HIT_PX);
      if (near !== this.hovering) {
        this.hovering = near;
        this.canvas.style.cursor = near ? "ew-resize" : "crosshair";
      }
    }
  };

  private onPointerUp = (e: PointerEvent) => {
    if (this.dragTarget === "none") return;
    const target = this.dragTarget;
    this.dragTarget = "none";
    try {
      this.canvas.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    if (target === "cutoff") this.onDragRelease(this.targetRateHz);
    else this.onToneDragRelease?.(this.toneHz);
  };

  private onPointerLeave = () => {
    if (this.dragTarget === "none" && this.hovering) {
      this.hovering = false;
      this.canvas.style.cursor = "crosshair";
    }
  };

  private updateTargetFromX(x: number) {
    // Cutoff frequency the user is pointing at:
    const cutoffHz = this.xToFreq(Math.max(0, Math.min(this.cssWidth, x)));
    // Target sample rate = 2 * cutoff. Clamp to [2000, sourceRate].
    let target = 2 * cutoffHz;
    const minRate = 2000;
    const maxRate = this.sourceRateHz;
    target = Math.max(minRate, Math.min(maxRate, target));
    // Round to nearest 100 Hz for stability
    target = Math.round(target / 100) * 100;
    if (target !== this.targetRateHz) {
      this.targetRateHz = target;
      this.onTargetRateChange(target);
    }
  }

  private updateToneFromX(x: number) {
    const hz = this.xToFreq(Math.max(0, Math.min(this.cssWidth, x)));
    const maxTone = Math.min(F_MAX, this.sourceRateHz / 2);
    const rounded = Math.round(Math.max(F_MIN, Math.min(maxTone, hz)));
    if (rounded !== this.toneHz) {
      this.toneHz = rounded;
      this.onToneChange?.(rounded);
    }
  }

  // ---------- Drawing ----------

  private draw() {
    if (!this.canvas.hidden) {
      this.drawSpectrum();
    }
    if (this.waveformCanvas && this.waveformCtx && !this.waveformCanvas.hidden) {
      if (this.samplingDetail) {
        this.drawSamplingDetail();
      } else {
        this.drawWaveform();
      }
    }
  }

  private drawSpectrum() {
    const w = this.cssWidth;
    const h = this.cssHeight;
    const ctx = this.ctx;

    // Background
    ctx.fillStyle = "#0a0d11";
    ctx.fillRect(0, 0, w, h);

    // Grid
    this.drawGrid();

    // FFT data
    this.analyser.getByteFrequencyData(this.freqData);
    const binCount = this.freqData.length;
    const nyquistHz = this.sourceRateHz / 2;

    // Build the spectrum path in one pass. Values below the cutoff are
    // drawn normally; values above are drawn dimmed. We split into two
    // area fills for clarity.
    const cutoffX = this.cutoffX();
    const cutoffFreq = this.targetRateHz / 2;

    // ---- Below cutoff (bright) ----
    ctx.fillStyle = "rgba(79, 195, 247, 0.35)";
    ctx.strokeStyle = "#4fc3f7";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(0, h);
    let started = false;
    for (let i = 0; i < binCount; i++) {
      const freq = (i / binCount) * nyquistHz;
      if (freq < F_MIN) continue;
      if (freq > cutoffFreq) break;
      const x = this.freqToX(freq);
      const y = h - (this.freqData[i] / 255) * (h - 24) - 4;
      if (!started) {
        ctx.lineTo(x, h);
        started = true;
      }
      ctx.lineTo(x, y);
    }
    if (started) {
      ctx.lineTo(cutoffX, h);
      ctx.closePath();
      ctx.fill();
    }

    // Stroke over the fill for a crisper top edge
    ctx.beginPath();
    started = false;
    for (let i = 0; i < binCount; i++) {
      const freq = (i / binCount) * nyquistHz;
      if (freq < F_MIN) continue;
      if (freq > cutoffFreq) break;
      const x = this.freqToX(freq);
      const y = h - (this.freqData[i] / 255) * (h - 24) - 4;
      if (!started) {
        ctx.moveTo(x, y);
        started = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    if (started) ctx.stroke();

    // ---- Above cutoff (dimmed) ----
    ctx.fillStyle = `rgba(140, 152, 168, ${DIM_ALPHA})`;
    ctx.strokeStyle = `rgba(140, 152, 168, ${DIM_ALPHA * 2})`;
    ctx.lineWidth = 1;
    ctx.beginPath();
    started = false;
    for (let i = 0; i < binCount; i++) {
      const freq = (i / binCount) * nyquistHz;
      if (freq < Math.max(F_MIN, cutoffFreq)) continue;
      if (freq > F_MAX) break;
      const x = this.freqToX(freq);
      const y = h - (this.freqData[i] / 255) * (h - 24) - 4;
      if (!started) {
        ctx.moveTo(cutoffX, h);
        ctx.lineTo(x, y);
        started = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    if (started) {
      ctx.lineTo(w, h);
      ctx.closePath();
      ctx.fill();
    }

    // Grey overlay panel on the entire above-cutoff region (subtle)
    ctx.fillStyle = "rgba(255, 255, 255, 0.03)";
    ctx.fillRect(cutoffX, 0, w - cutoffX, h);

    // Constant-tone marker (drawn under the cutoff line so the cutoff
    // handle stays on top when they overlap).
    if (this.toneEnabled) {
      this.drawToneLine();
    }

    // Cutoff line
    ctx.strokeStyle =
      (this.hovering || this.dragTarget !== "none") &&
      this.dragTarget !== "tone"
        ? "#ffd76b"
        : "#ffa726";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(cutoffX, 0);
    ctx.lineTo(cutoffX, h);
    ctx.stroke();

    // Cutoff handle (little grip at top)
    ctx.fillStyle = ctx.strokeStyle;
    ctx.fillRect(cutoffX - 4, 4, 8, 14);

    // Cutoff label
    const label = `${formatHz(cutoffFreq)} (Nyquist)`;
    ctx.font = "12px -apple-system, BlinkMacSystemFont, sans-serif";
    ctx.fillStyle = "#ffcf80";
    const textW = ctx.measureText(label).width;
    let labelX = cutoffX + 8;
    if (labelX + textW + 8 > w) labelX = cutoffX - textW - 8;
    ctx.fillText(label, labelX, 30);

    // Playback progress bar (top edge). Makes it obvious that audio is
    // still playing even when the visible spectrum has gone quiet (e.g.
    // after the sweep tone has been filtered out).
    if (this.getPlaybackProgress) {
      const progress = this.getPlaybackProgress();
      if (progress > 0) {
        const barH = 3;
        ctx.fillStyle = "rgba(79, 195, 247, 0.15)";
        ctx.fillRect(0, 0, w, barH);
        ctx.fillStyle = "#4fc3f7";
        ctx.fillRect(0, 0, w * progress, barH);
      }
    }
  }

  private drawToneLine() {
    const ctx = this.ctx;
    const h = this.cssHeight;
    const w = this.cssWidth;
    const x = this.toneX();

    const active = this.dragTarget === "tone";
    ctx.strokeStyle = active ? "#8dffb0" : "#4fdf8a";
    ctx.lineWidth = 2;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
    ctx.stroke();
    ctx.setLineDash([]);

    // Handle at the bottom to distinguish it from the top cutoff handle.
    ctx.fillStyle = ctx.strokeStyle;
    ctx.fillRect(x - 4, h - 18, 8, 14);

    const label = `${formatHz(this.toneHz)} (tone)`;
    ctx.font = "12px -apple-system, BlinkMacSystemFont, sans-serif";
    ctx.fillStyle = "#9df0bd";
    const textW = ctx.measureText(label).width;
    let labelX = x + 8;
    if (labelX + textW + 8 > w) labelX = x - textW - 8;
    ctx.fillText(label, labelX, 48);
  }

  private drawWaveform() {
    const canvas = this.waveformCanvas;
    const ctx = this.waveformCtx;
    if (!canvas || !ctx) return;

    const w = this.waveCssWidth;
    const h = this.waveCssHeight;

    // Background
    ctx.fillStyle = "#0a0d11";
    ctx.fillRect(0, 0, w, h);

    // Zero-line grid + amplitude ticks (+/- 0.5, +/- 1)
    ctx.strokeStyle = "#1f2730";
    ctx.lineWidth = 1;
    ctx.fillStyle = "#5a6472";
    ctx.font = "11px -apple-system, BlinkMacSystemFont, sans-serif";
    const midY = h / 2;
    const amp = (h - 24) / 2; // usable half-height with a little margin
    const yFor = (v: number) => midY - v * amp;
    for (const v of [-1, -0.5, 0, 0.5, 1]) {
      const y = yFor(v);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
      if (v !== 0) ctx.fillText(v.toFixed(1), 4, y - 3);
    }
    // Emphasize the zero line
    ctx.strokeStyle = "#2b3644";
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(w, midY);
    ctx.stroke();

    // Pull time-domain samples from the analyser. Values are unsigned
    // bytes centered on 128 (128 = silence, 0 = -1.0, 255 = +1.0).
    this.analyser.getByteTimeDomainData(this.timeData);
    const n = this.timeData.length;

    ctx.strokeStyle = "#4fc3f7";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * w;
      const v = (this.timeData[i] - 128) / 128; // -1..+1
      const y = yFor(v);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // Time-window label (how much audio this frame covers).
    const windowMs = (n / this.sourceRateHz) * 1000;
    ctx.fillStyle = "#5a6472";
    ctx.fillText(
      `${windowMs.toFixed(1)} ms window @ ${this.sourceRateHz} Hz`,
      6,
      h - 6,
    );

    // Playback progress bar (top edge), mirrors the spectrum view.
    if (this.getPlaybackProgress) {
      const progress = this.getPlaybackProgress();
      if (progress > 0) {
        const barH = 3;
        ctx.fillStyle = "rgba(79, 195, 247, 0.15)";
        ctx.fillRect(0, 0, w, barH);
        ctx.fillStyle = "#4fc3f7";
        ctx.fillRect(0, 0, w * progress, barH);
      }
    }
  }

  // ---------- Sampling-detail overlay ----------

  private drawSamplingDetail() {
    const ctx = this.waveformCtx;
    if (!ctx) return;
    const w = this.waveCssWidth;
    const h = this.waveCssHeight;

    ctx.fillStyle = "#0a0d11";
    ctx.fillRect(0, 0, w, h);

    const sv = this.sampleView;
    if (!sv) {
      ctx.fillStyle = "#5a6472";
      ctx.font = "13px -apple-system, BlinkMacSystemFont, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(
        "Resampling bypassed \u2014 samples coincide with the source.",
        w / 2,
        h / 2,
      );
      ctx.textAlign = "left";
      return;
    }

    const padX = 8;
    const midY = h / 2;
    const usable = (h - 52) / 2; // leave room for the header line

    // ----- Choose the time window to show -----
    const totalSec = sv.original.length / sv.sourceRate;
    const windowSec =
      sv.fundamentalHz && sv.fundamentalHz > 0
        ? DETAIL_CYCLES / sv.fundamentalHz
        : DETAIL_FALLBACK_INTERVALS / sv.targetRate;
    const t0 = Math.min(
      Math.max(0, totalSec * DETAIL_START_FRAC),
      Math.max(0, totalSec - windowSec),
    );
    const t1 = Math.min(totalSec, t0 + windowSec);

    const i0 = Math.max(0, Math.floor(t0 * sv.sourceRate));
    const i1 = Math.min(sv.original.length - 1, Math.ceil(t1 * sv.sourceRate));

    // ----- Autoscale amplitude to the window peak -----
    let peak = 1e-6;
    for (let i = i0; i <= i1; i++) {
      const a = Math.abs(sv.original[i]);
      if (a > peak) peak = a;
      const b = Math.abs(sv.reconstructed[i]);
      if (b > peak) peak = b;
    }
    const scale = (0.92 * usable) / peak;

    const xForT = (t: number) =>
      padX + ((t - t0) / (t1 - t0)) * (w - 2 * padX);
    const xForIdx = (i: number) => xForT(i / sv.sourceRate);
    const yForV = (v: number) => midY - v * scale;

    // ----- Zero line -----
    ctx.strokeStyle = "#2b3644";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(w, midY);
    ctx.stroke();

    // ----- Original (faint) -----
    ctx.strokeStyle = "rgba(150, 162, 178, 0.55)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = i0; i <= i1; i++) {
      const x = xForIdx(i);
      const y = yForV(sv.original[i]);
      if (i === i0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // ----- Reconstruction (bright). For "hold" this is literally a
    // staircase; for "sinc" a smooth curve. -----
    ctx.strokeStyle = "#4fc3f7";
    ctx.lineWidth = 1.75;
    ctx.beginPath();
    for (let i = i0; i <= i1; i++) {
      const x = xForIdx(i);
      const y = yForV(sv.reconstructed[i]);
      if (i === i0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // ----- Captured samples (stems + dots) -----
    const kStart = Math.max(0, Math.ceil(t0 * sv.targetRate));
    const kEnd = Math.min(sv.sampleTimes.length - 1, Math.floor(t1 * sv.targetRate));
    ctx.strokeStyle = "rgba(255, 215, 107, 0.6)";
    ctx.fillStyle = "#ffd76b";
    for (let k = kStart; k <= kEnd; k++) {
      const x = xForT(sv.sampleTimes[k]);
      const y = yForV(sv.sampleValues[k]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, midY);
      ctx.lineTo(x, y);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(x, y, 3.2, 0, Math.PI * 2);
      ctx.fill();
    }

    this.drawSamplingHeader(sv, w);
  }

  private drawSamplingHeader(sv: SampleView, w: number) {
    const ctx = this.waveformCtx;
    if (!ctx) return;
    ctx.font = "12px -apple-system, BlinkMacSystemFont, sans-serif";

    // Legend (left).
    const legend = `\u2014 original   \u25CF samples   \u2014 reconstruction (${sv.interpolation})`;
    ctx.fillStyle = "#8892a0";
    ctx.fillText(legend, 8, 16);

    // Verdict (right), only meaningful when a fundamental is known.
    if (sv.fundamentalHz && sv.fundamentalHz > 0) {
      const perCycle = sv.targetRate / sv.fundamentalHz;
      const rateOverTwoF = sv.targetRate / (2 * sv.fundamentalHz);
      let verdict: string;
      let color: string;
      if (rateOverTwoF > 1.02) {
        verdict = `${perCycle.toFixed(1)} samples/cycle \u2014 above 2\u00d7, reconstructable`;
        color = "#4fdf8a";
      } else if (rateOverTwoF >= 0.98) {
        verdict = `${perCycle.toFixed(1)} samples/cycle \u2014 right at 2\u00d7 (needs > 2\u00d7)`;
        color = "#ffd76b";
      } else {
        verdict = `${perCycle.toFixed(1)} samples/cycle \u2014 below 2\u00d7, aliased`;
        color = "#ff6b6b";
      }
      ctx.fillStyle = color;
      const tw = ctx.measureText(verdict).width;
      ctx.fillText(verdict, w - tw - 8, 16);
    }
  }

  private drawGrid() {
    const h = this.cssHeight;
    const ctx = this.ctx;
    ctx.strokeStyle = "#1f2730";
    ctx.lineWidth = 1;
    ctx.fillStyle = "#5a6472";
    ctx.font = "11px -apple-system, BlinkMacSystemFont, sans-serif";

    const ticks = [
      { hz: 20, label: "20" },
      { hz: 50, label: "50" },
      { hz: 100, label: "100" },
      { hz: 200, label: "200" },
      { hz: 500, label: "500" },
      { hz: 1000, label: "1k" },
      { hz: 2000, label: "2k" },
      { hz: 5000, label: "5k" },
      { hz: 10000, label: "10k" },
      { hz: 20000, label: "20k" },
    ];

    for (const t of ticks) {
      const x = this.freqToX(t.hz);
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h - 16);
      ctx.stroke();
      ctx.fillText(t.label, x + 3, h - 4);
    }
  }
}

function formatHz(hz: number): string {
  if (hz >= 1000) return `${(hz / 1000).toFixed(hz >= 10000 ? 1 : 2)} kHz`;
  return `${Math.round(hz)} Hz`;
}
