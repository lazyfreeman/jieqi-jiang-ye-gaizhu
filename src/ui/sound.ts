/**
 * 纯 Web Audio API 合成拟真象棋木质落子音效
 * 零外部音频资源，完美适配哔哩哔哩 Toy 静态包体积限制
 */
class SoundManager {
  private ctx: AudioContext | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  public enabled = true;

  private ensureContext(): AudioContext | null {
    if (!this.enabled) return null;
    if (typeof window === 'undefined') return null;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    if (!this.ctx) {
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  private getNoiseBuffer(ctx: AudioContext): AudioBuffer {
    if (this.noiseBuffer && this.noiseBuffer.sampleRate === ctx.sampleRate) {
      return this.noiseBuffer;
    }
    const length = Math.floor(ctx.sampleRate * 0.3);
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) {
      data[i] = Math.random() * 2 - 1;
    }
    this.noiseBuffer = buffer;
    return buffer;
  }

  private playFilteredNoiseBurst(
    ctx: AudioContext,
    dest: AudioNode,
    noiseBuffer: AudioBuffer,
    startTime: number,
    freq: number,
    q: number,
    gainPeak: number,
    attackSec: number,
    decaySec: number
  ): void {
    const src = ctx.createBufferSource();
    src.buffer = noiseBuffer;

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(freq, startTime);
    filter.Q.setValueAtTime(q, startTime);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(gainPeak, startTime + attackSec);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + decaySec);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(dest);

    const offset = Math.random() * 0.12;
    src.start(startTime, offset, decaySec + 0.015);
    src.stop(startTime + decaySec + 0.015);
  }

  private playModalTone(
    ctx: AudioContext,
    dest: AudioNode,
    startTime: number,
    freqStart: number,
    freqEnd: number,
    pitchDecaySec: number,
    gainPeak: number,
    attackSec: number,
    decaySec: number
  ): void {
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freqStart, startTime);
    osc.frequency.exponentialRampToValueAtTime(freqEnd, startTime + pitchDecaySec);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(gainPeak, startTime + attackSec);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + decaySec);

    osc.connect(gain);
    gain.connect(dest);

    osc.start(startTime);
    osc.stop(startTime + decaySec + 0.01);
  }

  /**
   * 模拟真实木质棋子落到木质棋盘上的清脆撞击声：
   * 1. 瞬态接触脆响（表面硬碰）
   * 2. 硬木棋子本体共振（中高频木质敲击感）
   * 3. 棋盘箱体共鸣（中低频沉稳闷响）
   * 4. 极轻的二次落稳微震（圆片落盘边缘先着地再放平的自然细节）
   */
  public playMove(): void {
    const ctx = this.ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const noiseBuffer = this.getNoiseBuffer(ctx);
    const pitchVar = 0.94 + Math.random() * 0.12;
    const gainVar = 0.92 + Math.random() * 0.14;

    const masterFilter = ctx.createBiquadFilter();
    masterFilter.type = 'lowpass';
    masterFilter.frequency.setValueAtTime(6500, now);
    masterFilter.Q.setValueAtTime(0.7, now);

    const masterGain = ctx.createGain();
    masterGain.gain.setValueAtTime(0.88 * gainVar, now);

    masterGain.connect(masterFilter);
    masterFilter.connect(ctx.destination);

    // 1. 接触瞬间硬脆声
    this.playFilteredNoiseBurst(
      ctx,
      masterGain,
      noiseBuffer,
      now,
      2950 * pitchVar,
      1.4,
      0.56,
      0.0008,
      0.011
    );

    // 2. 硬木棋子中高频木质敲击
    this.playFilteredNoiseBurst(
      ctx,
      masterGain,
      noiseBuffer,
      now,
      1080 * pitchVar,
      3.2,
      0.66,
      0.0012,
      0.026
    );
    this.playModalTone(
      ctx,
      masterGain,
      now,
      920 * pitchVar,
      640 * pitchVar,
      0.018,
      0.18,
      0.001,
      0.02
    );

    // 3. 木质棋盘共鸣闷响
    this.playFilteredNoiseBurst(
      ctx,
      masterGain,
      noiseBuffer,
      now,
      340 * pitchVar,
      2.6,
      0.5,
      0.002,
      0.042
    );
    this.playModalTone(
      ctx,
      masterGain,
      now,
      215 * pitchVar,
      128 * pitchVar,
      0.038,
      0.36,
      0.0015,
      0.055
    );

    // 4. 极轻的棋子放平微震
    const settleTime = now + 0.013 + Math.random() * 0.006;
    const settlePitch = pitchVar * 1.18;
    this.playFilteredNoiseBurst(
      ctx,
      masterGain,
      noiseBuffer,
      settleTime,
      3200 * settlePitch,
      1.6,
      0.13,
      0.0008,
      0.008
    );
    this.playFilteredNoiseBurst(
      ctx,
      masterGain,
      noiseBuffer,
      settleTime,
      1250 * settlePitch,
      3.4,
      0.15,
      0.001,
      0.014
    );
  }
}

export const sound = new SoundManager();
