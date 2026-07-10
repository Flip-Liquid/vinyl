/**
 * Audio engine: owns the AudioContext, the source-of-truth AudioBuffer,
 * the currently-playing (possibly resampled) buffer, and playback state.
 */

export interface AudioEngineEvents {
  onStateChange?: (playing: boolean) => void;
}

export class AudioEngine {
  readonly ctx: AudioContext;
  readonly analyser: AnalyserNode;
  private sourceNode: AudioBufferSourceNode | null = null;
  private originalBuffer: AudioBuffer | null = null;
  private playbackBuffer: AudioBuffer | null = null;
  private playing = false;
  private startedAt = 0; // ctx.currentTime when playback began
  private events: AudioEngineEvents;

  constructor(events: AudioEngineEvents = {}) {
    this.ctx = new AudioContext();
    this.analyser = this.ctx.createAnalyser();
    // 16384 = 8192 frequency bins. At 48 kHz that's ~2.9 Hz per bin, giving
    // a much sharper spectrum than the default 2048.
    this.analyser.fftSize = 16384;
    this.analyser.smoothingTimeConstant = 0.6;
    this.analyser.connect(this.ctx.destination);
    this.events = events;
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  get sourceRate(): number {
    return this.originalBuffer?.sampleRate ?? this.ctx.sampleRate;
  }

  /** The buffer to display metadata for (rate, duration). */
  get sourceBuffer(): AudioBuffer | null {
    return this.originalBuffer;
  }

  /** Load and hold an original AudioBuffer. Stops any current playback. */
  setOriginalBuffer(buffer: AudioBuffer) {
    this.stop();
    this.originalBuffer = buffer;
    this.playbackBuffer = buffer;
  }

  /** Swap the buffer used for playback (e.g., resampled version). */
  setPlaybackBuffer(buffer: AudioBuffer) {
    const wasPlaying = this.playing;
    this.stop();
    this.playbackBuffer = buffer;
    if (wasPlaying) {
      this.play();
    }
  }

  /** Decode an ArrayBuffer of file bytes into an AudioBuffer. */
  async decode(bytes: ArrayBuffer): Promise<AudioBuffer> {
    return await this.ctx.decodeAudioData(bytes);
  }

  async play() {
    if (!this.playbackBuffer) return;
    if (this.ctx.state === "suspended") {
      await this.ctx.resume();
    }
    this.stop(); // clean up any prior node

    const src = this.ctx.createBufferSource();
    src.buffer = this.playbackBuffer;
    src.connect(this.analyser);
    src.onended = () => {
      // Only clear state if this node is still the active one
      if (this.sourceNode === src) {
        this.sourceNode = null;
        this.playing = false;
        this.events.onStateChange?.(false);
      }
    };
    src.start(0);
    this.sourceNode = src;
    this.startedAt = this.ctx.currentTime;
    this.playing = true;
    this.events.onStateChange?.(true);
  }

  /**
   * Fraction of the current playback buffer that has played, in [0, 1].
   * Returns 0 when nothing is playing.
   */
  playbackProgress(): number {
    if (!this.playing || !this.playbackBuffer) return 0;
    const elapsed = this.ctx.currentTime - this.startedAt;
    const total = this.playbackBuffer.duration;
    if (total <= 0) return 0;
    return Math.max(0, Math.min(1, elapsed / total));
  }

  stop() {
    if (this.sourceNode) {
      try {
        this.sourceNode.onended = null;
        this.sourceNode.stop();
      } catch {
        // node may already be stopped
      }
      try {
        this.sourceNode.disconnect();
      } catch {
        // ignore
      }
      this.sourceNode = null;
    }
    if (this.playing) {
      this.playing = false;
      this.events.onStateChange?.(false);
    }
  }
}
