/**
 * Sampling + reconstruction for the Nyquist demo, split into the two
 * physically independent stages the theorem cares about:
 *
 *   1. CAPTURE   optional anti-alias low-pass, then take one measurement
 *                every (sourceRate / targetRate) source samples. These
 *                discrete measurements are the only thing a real sampler
 *                keeps.
 *
 *   2. RECONSTRUCT  turn those discrete measurements back into a
 *                continuous (source-rate) waveform for playback, using one
 *                of two interpolators:
 *
 *                  - "hold"  zero-order hold. Each sample is held flat
 *                            until the next one: a staircase. Cheap, and
 *                            what a bare DAC does, but it imprints a sinc
 *                            amplitude droop and leaves image spectra at
 *                            multiples of the target rate.
 *
 *                  - "sinc"  Whittaker-Shannon (ideal) interpolation. Each
 *                            sample contributes a sinc kernel; summed, they
 *                            reproduce the unique bandlimited signal that
 *                            passes through every sample. For content below
 *                            the target Nyquist this reconstruction is
 *                            essentially exact -- this is the "perfect
 *                            reconstruction" the sampling theorem promises.
 *
 * Both stages are orthogonal to each other, giving a clean 2x2 teaching
 * matrix (anti-alias on/off) x (hold/sinc). All outputs are AudioBuffers
 * at the ORIGINAL source rate so playback needs no further rate juggling.
 */

export type Interpolation = "hold" | "sinc";

export interface ResampleOptions {
  /** Apply an anti-alias low-pass at targetRate/2 before sampling. */
  antiAlias: boolean;
  /** How to rebuild the continuous signal from the samples. */
  interpolation: Interpolation;
}

export interface ResampleResult {
  /** Reconstructed signal at the source rate, ready for playback. */
  buffer: AudioBuffer;
  /** Captured-sample instants (seconds), channel 0, for visualisation. */
  sampleTimes: Float32Array;
  /** Captured-sample values, channel 0, for visualisation. */
  sampleValues: Float32Array;
}

/**
 * Run the full capture -> reconstruct pipeline. Assumes
 * targetRate < source.sampleRate (the caller handles the trivial
 * pass-through and bypass cases).
 */
export async function resample(
  source: AudioBuffer,
  targetRate: number,
  opts: ResampleOptions,
): Promise<ResampleResult> {
  const srcRate = source.sampleRate;
  const channels = source.numberOfChannels;
  const length = source.length;

  // Stage 1a: optional anti-alias pre-filter (the signal presented to the
  // sampler). Without it, content above targetRate/2 folds down (aliases).
  const presig = opts.antiAlias
    ? await lowPassFilter(source, targetRate / 2)
    : source;

  const out = new OfflineAudioContext(channels, length, srcRate).createBuffer(
    channels,
    length,
    srcRate,
  );

  let ch0Times: Float32Array = new Float32Array(0);
  let ch0Values: Float32Array = new Float32Array(0);

  for (let ch = 0; ch < channels; ch++) {
    const input = presig.getChannelData(ch);

    // Stage 1b: sample (decimate) to the target rate.
    const { times, values } = decimateChannel(input, srcRate, targetRate);

    // Stage 2: reconstruct back to the source rate.
    const recon =
      opts.interpolation === "sinc"
        ? reconstructSinc(values, srcRate, targetRate, length)
        : reconstructHold(values, srcRate, targetRate, length);

    out.getChannelData(ch).set(recon);

    if (ch === 0) {
      ch0Times = times;
      ch0Values = values;
    }
  }

  return { buffer: out, sampleTimes: ch0Times, sampleValues: ch0Values };
}

// ---------- Stage 1b: sampling ----------

/**
 * Take one measurement every (srcRate / targetRate) source samples. The
 * k-th measurement is captured at continuous time k / targetRate seconds;
 * we read the nearest available source sample to that instant.
 */
function decimateChannel(
  data: Float32Array,
  srcRate: number,
  targetRate: number,
): { times: Float32Array; values: Float32Array } {
  const T = srcRate / targetRate; // source samples per captured sample
  const count = Math.max(1, Math.floor(data.length / T));
  const times = new Float32Array(count);
  const values = new Float32Array(count);
  for (let k = 0; k < count; k++) {
    const idx = Math.min(Math.round(k * T), data.length - 1);
    times[k] = k / targetRate;
    values[k] = data[idx];
  }
  return { times, values };
}

// ---------- Stage 2: reconstruction ----------

/**
 * Zero-order hold: sample k covers output times [kT, (k+1)T). A single
 * floor keeps the staircase uniform (no double-quantisation jitter), so
 * the only artifacts are the honest ones inherent to holding: a sinc
 * amplitude droop and image spectra at multiples of the target rate.
 */
function reconstructHold(
  values: Float32Array,
  srcRate: number,
  targetRate: number,
  length: number,
): Float32Array {
  const out = new Float32Array(length);
  const invT = targetRate / srcRate; // captured samples per source sample
  const last = values.length - 1;
  for (let i = 0; i < length; i++) {
    const k = Math.floor(i * invT + 1e-9);
    out[i] = values[k < last ? k : last];
  }
  return out;
}

/**
 * Whittaker-Shannon interpolation with a Lanczos-windowed sinc kernel.
 *
 *   x(t) = sum_k  s[k] * lanczos( t/T - k , A )
 *
 * where T is the sample spacing in source-sample units and A is the
 * half-width of the window in sample periods. A finite window keeps this
 * O(length * 2A) instead of O(length^2); A = 32 is more than enough to
 * make a tone well below Nyquist reconstruct to visual/audible perfection.
 */
function reconstructSinc(
  values: Float32Array,
  srcRate: number,
  targetRate: number,
  length: number,
  halfWidth = 32,
): Float32Array {
  const out = new Float32Array(length);
  const n = values.length;
  if (n === 0) return out;

  const invT = targetRate / srcRate; // captured-sample position per source sample
  const A = halfWidth;

  for (let i = 0; i < length; i++) {
    const p = i * invT; // position measured in captured samples
    const kCenter = Math.floor(p);
    let acc = 0;
    const kMin = kCenter - A + 1;
    const kMax = kCenter + A;
    for (let k = kMin; k <= kMax; k++) {
      if (k < 0 || k >= n) continue;
      acc += values[k] * lanczos(p - k, A);
    }
    out[i] = acc;
  }
  return out;
}

/** Normalised sinc, sin(pi*u)/(pi*u), with sinc(0)=1. */
function sinc(u: number): number {
  if (u === 0) return 1;
  const x = Math.PI * u;
  return Math.sin(x) / x;
}

/** Lanczos kernel: sinc(u) * sinc(u/a) for |u| < a, else 0. */
function lanczos(u: number, a: number): number {
  if (u <= -a || u >= a) return 0;
  return sinc(u) * sinc(u / a);
}

// ---------- Anti-alias pre-filter ----------

/**
 * Cascade of biquad low-pass stages rendered offline at the SOURCE rate.
 * Four stages ~= 48 dB/octave, steep enough to model an ADC's anti-alias
 * filter cleanly without heavy pre-ringing.
 */
async function lowPassFilter(
  source: AudioBuffer,
  cutoffHz: number,
): Promise<AudioBuffer> {
  const srcRate = source.sampleRate;
  const channels = source.numberOfChannels;
  const ctx = new OfflineAudioContext(channels, source.length, srcRate);

  const src = ctx.createBufferSource();
  src.buffer = source;

  const NUM_STAGES = 4;
  let node: AudioNode = src;
  for (let i = 0; i < NUM_STAGES; i++) {
    const biquad = ctx.createBiquadFilter();
    biquad.type = "lowpass";
    biquad.frequency.value = cutoffHz;
    biquad.Q.value = 0.707; // no resonance peak
    node.connect(biquad);
    node = biquad;
  }
  node.connect(ctx.destination);
  src.start(0);
  return await ctx.startRendering();
}
