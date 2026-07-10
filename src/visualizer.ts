/**
 * Frequency-domain visualizer for a Web Audio AnalyserNode.
 *
 * Draws a log-frequency spectrum, dimming the region above the user's
 * chosen Nyquist cutoff. Exposes a draggable vertical line that lets the
 * user pick a target sample rate directly on the graph.
 */

const F_MIN = 20;
const F_MAX = 22050;
const DIM_ALPHA = 0.22;
const LINE_HIT_PX = 12;

export interface VisualizerOptions {
  canvas: HTMLCanvasElement;
  /** Optional second canvas for the time-domain waveform view. */
  waveformCanvas?: HTMLCanvasElement;
  analyser: AnalyserNode;
  sourceRateHz: number;
  initialTargetRateHz: number;
  onTargetRateChange: (targetRateHz: number) => void;
  onDragRelease: (targetRateHz: number) => void;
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
  private getPlaybackProgress?: () => number;
  private rafId: number | null = null;
  private dragging = false;
  private hovering = false;
  private dpr = window.devicePixelRatio || 1;
  private cssWidth = 0;
  private cssHeight = 0;
  private waveCssWidth = 0;
  private waveCssHeight = 0;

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

  private onPointerDown = (e: PointerEvent) => {
    const rect = this.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    if (Math.abs(x - this.cutoffX()) <= LINE_HIT_PX) {
      this.dragging = true;
      this.canvas.setPointerCapture(e.pointerId);
      this.updateTargetFromX(x);
    }
  };

  private onPointerMove = (e: PointerEvent) => {
    const rect = this.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    if (this.dragging) {
      this.updateTargetFromX(x);
    } else {
      const near = Math.abs(x - this.cutoffX()) <= LINE_HIT_PX;
      if (near !== this.hovering) {
        this.hovering = near;
        this.canvas.style.cursor = near ? "ew-resize" : "crosshair";
      }
    }
  };

  private onPointerUp = (e: PointerEvent) => {
    if (this.dragging) {
      this.dragging = false;
      try {
        this.canvas.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      this.onDragRelease(this.targetRateHz);
    }
  };

  private onPointerLeave = () => {
    if (!this.dragging && this.hovering) {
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

  // ---------- Drawing ----------

  private draw() {
    if (this.canvas.offsetParent !== null || !this.canvas.hidden) {
      this.drawSpectrum();
    }
    if (
      this.waveformCanvas &&
      this.waveformCtx &&
      !this.waveformCanvas.hidden
    ) {
      this.drawWaveform();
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

    // Cutoff line
    ctx.strokeStyle = this.hovering || this.dragging ? "#ffd76b" : "#ffa726";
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
