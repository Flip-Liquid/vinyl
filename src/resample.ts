/**
 * Two resampling paths for the Nyquist demo. Both return an AudioBuffer at
 * the ORIGINAL source sample rate, so playback goes through the normal
 * audio device without further rate juggling. The DIFFERENCE between them
 * is the frequency content of the returned buffer.
 *
 *  1. Naive decimation: pick every Nth sample and hold it. No anti-alias
 *     filter. Any source content above targetRate/2 folds back into the
 *     audible band.
 *
 *  2. Bandlimited: apply a low-pass filter at targetRate/2, then decimate
 *     and hold. Frequencies above the cutoff are removed before sampling,
 *     so nothing folds back.
 *
 * Note on the browser's minimum sample rate: OfflineAudioContext requires
 * sampleRate >= 3000 Hz in Chrome and >= 8000 Hz in some Firefox versions.
 * We deliberately AVOID using OfflineAudioContext at the target rate for
 * the filtered path, because the user can drag the cutoff line down to
 * ~2 kHz. Instead we run a lowpass in-place at the source rate, then
 * decimate the same way the naive path does. This works for any target
 * rate the UI allows.
 */

/** Naive decimation followed by zero-order-hold reconstruction at the source rate. */
export function resampleNaive(
  source: AudioBuffer,
  targetRate: number,
): AudioBuffer {
  const srcRate = source.sampleRate;
  if (targetRate >= srcRate) {
    return source;
  }
  return decimateAndHold(source, targetRate);
}

/**
 * Bandlimited "resampling": low-pass filter the source in-place at
 * targetRate/2, then decimate + hold, then low-pass AGAIN to remove the
 * imaging artifacts that the zero-order hold introduces.
 *
 * The second low-pass models the "reconstruction filter" that a real DAC
 * applies after its sample-and-hold stage. Without it, the staircase
 * output contains image spectra centered at multiples of targetRate
 * (attenuated by a sinc envelope), which appear on the spectrum as ghost
 * sweeps mirroring the main content around targetRate, 2*targetRate, etc.
 * Those images have nothing to do with aliasing per se -- they're a
 * consequence of the flat-step reconstruction -- but they're visible and
 * audible in the same band, and they conflict with the caption's claim
 * that "Frequencies above the cutoff simply aren't there anymore."
 *
 * The naive path DELIBERATELY skips both filters, so its output contains
 * both the aliasing fold-back (from missing pre-filter) and the imaging
 * from the hold.
 */
export async function resampleFiltered(
  source: AudioBuffer,
  targetRate: number,
): Promise<AudioBuffer> {
  const srcRate = source.sampleRate;
  if (targetRate >= srcRate) {
    return source;
  }

  const preFiltered = await lowPassFilter(source, targetRate / 2);
  const held = decimateAndHold(preFiltered, targetRate);
  return await lowPassFilter(held, targetRate / 2);
}

/**
 * Run the buffer through a cascaded biquad low-pass at the given cutoff,
 * rendered offline at the SOURCE sample rate. Cascading four biquads gives
 * roughly a 24 dB/octave slope, which is steep enough to make the cutoff
 * visually and audibly clean without introducing pre-ringing.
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

  // Cascade 4 biquad low-pass stages. Each biquad is 12 dB/oct; 4 in
  // series ~= 48 dB/oct. Use a Butterworth-ish Q for each stage.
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

/**
 * Take one measurement every (srcRate / targetRate) source samples, then
 * hold each measurement flat until the next one. Output is at the source
 * rate and looks like a staircase.
 */
function decimateAndHold(
  source: AudioBuffer,
  targetRate: number,
): AudioBuffer {
  const srcRate = source.sampleRate;
  const channels = source.numberOfChannels;
  const step = srcRate / targetRate; // source samples per captured sample

  // We still create the OUTPUT buffer at the source rate. That's safe
  // because srcRate is >= browser's minimum (typically 44.1 or 48 kHz).
  const outCtx = new OfflineAudioContext(channels, source.length, srcRate);
  const output = outCtx.createBuffer(channels, source.length, srcRate);

  for (let ch = 0; ch < channels; ch++) {
    const srcData = source.getChannelData(ch);
    const outData = output.getChannelData(ch);
    for (let i = 0; i < outData.length; i++) {
      // Which "tick" of the target-rate clock is this output sample in?
      const tick = Math.floor(i / step);
      // The captured value at that tick was the source sample at tick*step.
      const srcIdx = Math.min(Math.floor(tick * step), srcData.length - 1);
      outData[i] = srcData[srcIdx];
    }
  }

  return output;
}
