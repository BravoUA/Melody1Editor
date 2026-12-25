import type { AlgorithmType, ChordEvent, InstrumentProfile, NoteBlob, ScaleConfig } from '../types/melodyne';
import { computeMagnitudeSpectrum, createHannWindow, fftInPlace, ifftInPlace } from './fft';
import { getInstrumentProfileConfig, resolveEffectiveProfile } from './instrumentProfiles';
import { detectChordsFromNotes, detectKeyFromNotes, hzToMidi, midiToHz } from './musicTheory';
import { clamp, defaultHarmonicEq, nextNoteId, resampleArray } from './noteUtils';

export interface AnalysisResult {
  notes: NoteBlob[];
  chords: ChordEvent[];
  scale: ScaleConfig;
  bpm: number;
  timeSigNum?: number;
  beatPhaseSec?: number;
  durationSec: number;
  sampleRate: number;
  algorithm: AlgorithmType;
  instrumentProfile: InstrumentProfile;
  detectedReferenceHz?: number;
}

export const MAX_ANALYSIS_SEC = 600; // Up to 10 full minutes

function getMonoChannel(buffer: AudioBuffer, maxSamples: number): Float32Array {
  const len = Math.min(buffer.length, maxSamples);
  const out = new Float32Array(len);
  const chCount = buffer.numberOfChannels;
  if (chCount === 1) {
    out.set(buffer.getChannelData(0).subarray(0, len));
    return out;
  }
  const inv = 1 / chCount;
  for (let c = 0; c < chCount; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < len; i++) {
      out[i] += data[i] * inv;
    }
  }
  return out;
}

function getSideChannel(buffer: AudioBuffer, maxSamples: number): Float32Array | undefined {
  if (buffer.numberOfChannels < 2) return undefined;
  const len = Math.min(buffer.length, maxSamples);
  const L = buffer.getChannelData(0);
  const R = buffer.getChannelData(1);
  const side = new Float32Array(len);
  let energy = 0;
  const step = Math.max(1, Math.floor(len / 8192));
  for (let i = 0; i < len; i++) {
    const s = (L[i] - R[i]) * 0.5;
    side[i] = s;
    if (i % step === 0) energy += s * s;
  }
  // Skip side FFT if recording is effectively dual-mono
  return energy > 1e-4 ? side : undefined;
}

/**
 * Zero-phase 2nd-order Butterworth high-pass filter (forward + backward filtfilt pass)
 * for clean DC/rumble removal with zero phase smearing of low bass fundamentals.
 */
function highpassAt(src: Float32Array, sr: number, cutoffHz: number): Float32Array {
  const n = src.length;
  if (n < 8) return new Float32Array(src);
  const fc = clamp(cutoffHz, 12, 120);
  const k = Math.tan((Math.PI * fc) / sr);
  const k2 = k * k;
  const norm = 1 / (1 + Math.SQRT2 * k + k2);
  const b0 = norm;
  const b1 = -2 * norm;
  const b2 = norm;
  const a1 = 2 * (k2 - 1) * norm;
  const a2 = (1 - Math.SQRT2 * k + k2) * norm;

  const fwd = new Float32Array(n);
  let x1 = src[0];
  let x2 = src[0];
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < n; i++) {
    const x0 = src[i];
    const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    fwd[i] = y0;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
  }

  const out = new Float32Array(n);
  x1 = fwd[n - 1];
  x2 = fwd[n - 1];
  y1 = 0;
  y2 = 0;
  for (let i = n - 1; i >= 0; i--) {
    const x0 = fwd[i];
    const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    out[i] = y0;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
  }
  return out;
}

// Precomputed 21-tap Blackman-windowed-sinc half-band-safe low-pass kernel (fc ≈ 0.42 * Nyquist_orig)
const DECIM_FIR_TAPS = 21;
const DECIM_FIR_HALF = (DECIM_FIR_TAPS - 1) >> 1;
const DECIM_FIR_KERNEL: Float32Array = (() => {
  const h = new Float32Array(DECIM_FIR_TAPS);
  const fc = 0.21; // normalized to full sample rate (< 0.25 so f > sr/4 is strongly attenuated)
  let sum = 0;
  for (let n = 0; n < DECIM_FIR_TAPS; n++) {
    const m = n - DECIM_FIR_HALF;
    const sinc = m === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * m) / (Math.PI * m);
    const w =
      0.42 -
      0.5 * Math.cos((2 * Math.PI * n) / (DECIM_FIR_TAPS - 1)) +
      0.08 * Math.cos((4 * Math.PI * n) / (DECIM_FIR_TAPS - 1));
    h[n] = sinc * w;
    sum += h[n];
  }
  const inv = 1 / sum;
  for (let n = 0; n < DECIM_FIR_TAPS; n++) h[n] *= inv;
  return h;
})();

/**
 * Computes 2x decimated mono copy with a 21-tap Blackman-windowed-sinc FIR anti-aliasing filter
 * so bright cymbals, vocals, and electric guitars do not fold back into the analysis band.
 */
function decimate2x(src: Float32Array): Float32Array {
  const srcLen = src.length;
  const len = srcLen >> 1;
  const out = new Float32Array(len);
  const k = DECIM_FIR_KERNEL;
  const half = DECIM_FIR_HALF;
  for (let i = 0; i < len; i++) {
    const center = i << 1;
    let acc = 0;
    if (center >= half && center + half < srcLen) {
      for (let t = 0; t < DECIM_FIR_TAPS; t++) {
        acc += src[center + t - half] * k[t];
      }
    } else {
      for (let t = 0; t < DECIM_FIR_TAPS; t++) {
        const idx = clamp(center + t - half, 0, srcLen - 1);
        acc += src[idx] * k[t];
      }
    }
    out[i] = acc;
  }
  return out;
}

/**
 * Partial frequency accounting for string stiffness / inharmonicity coefficient B.
 */
function partialHz(f0: number, h: number, inharmonicityB: number): number {
  if (inharmonicityB <= 0) return f0 * h;
  return f0 * h * Math.sqrt(1 + inharmonicityB * h * h);
}

interface YinCandidate {
  hz: number;
  prob: number;
  cmnd: number;
}

/**
 * Reusable FFT-accelerated exact YIN / pYIN pitch estimator (Wiener-Khinchin difference function).
 * Evaluates every single sample lag from tau = 1..maxLag with proper CMND normalization
 * and emits probabilistic multi-candidate pitch hypotheses for HMM/Viterbi decoding.
 */
class FastYin {
  private readonly winSize: number;
  private readonly half: number;
  private readonly fftSize: number;
  private readonly minLag: number;
  private readonly maxLag: number;
  private readonly sampleRate: number;
  private readonly real: Float32Array;
  private readonly imag: Float32Array;
  private readonly realK: Float32Array;
  private readonly imagK: Float32Array;
  private readonly prefixSq: Float64Array;
  private readonly cmnd: Float32Array;

  constructor(winSize: number, sampleRate: number, minHz = 29, maxHz = 2100) {
    this.winSize = winSize;
    this.half = winSize >> 1;
    this.fftSize = winSize << 1;
    this.sampleRate = sampleRate;
    this.minLag = Math.max(4, Math.floor(sampleRate / maxHz));
    this.maxLag = Math.min(this.half - 2, Math.ceil(sampleRate / minHz));
    this.real = new Float32Array(this.fftSize);
    this.imag = new Float32Array(this.fftSize);
    this.realK = new Float32Array(this.fftSize);
    this.imagK = new Float32Array(this.fftSize);
    this.prefixSq = new Float64Array(winSize + 1);
    this.cmnd = new Float32Array(this.maxLag + 2);
  }

  private computeCmnd(signal: Float32Array, offset: number): boolean {
    const W = this.winSize;
    const H = this.half;
    const N = this.fftSize;
    const r = this.real;
    const im = this.imag;
    const rk = this.realK;
    const ik = this.imagK;
    const pSq = this.prefixSq;

    r.fill(0);
    im.fill(0);
    rk.fill(0);
    ik.fill(0);
    pSq[0] = 0;

    for (let i = 0; i < W; i++) {
      const s = offset + i < signal.length ? signal[offset + i] : 0;
      r[i] = s;
      pSq[i + 1] = pSq[i] + s * s;
    }
    for (let i = 0; i < H; i++) {
      rk[i] = r[i];
    }

    const energy0 = pSq[H];
    if (energy0 < 1e-8) return false;

    fftInPlace(r, im);
    fftInPlace(rk, ik);
    for (let i = 0; i < N; i++) {
      const ar = r[i];
      const ai = im[i];
      const br = rk[i];
      const bi = -ik[i];
      r[i] = ar * br - ai * bi;
      im[i] = ar * bi + ai * br;
    }
    ifftInPlace(r, im);

    const cmnd = this.cmnd;
    cmnd[0] = 1;
    let runningSum = 0;
    for (let tau = 1; tau <= this.maxLag; tau++) {
      const energyTau = pSq[tau + H] - pSq[tau];
      const diff = Math.max(0, energy0 + energyTau - 2 * r[tau]);
      runningSum += diff;
      cmnd[tau] = runningSum > 1e-12 ? (diff * tau) / runningSum : 1;
    }
    return true;
  }

  private refineLag(tau: number): number {
    const cmnd = this.cmnd;
    const s0 = cmnd[tau - 1];
    const s1 = cmnd[tau];
    const s2 = cmnd[tau + 1];
    const denom = 2 * (2 * s1 - s2 - s0);
    const shift = Math.abs(denom) > 1e-6 ? (s2 - s0) / denom : 0;
    return tau + clamp(shift, -0.5, 0.5);
  }

  /**
   * Probabilistic YIN (pYIN): collects up to `maxCandidates` local minima of CMND
   * weighted by a Beta(2, 18)-like threshold prior so Viterbi/HMM can preserve smooth
   * glissandi and suppress octave flips.
   */
  public estimateCandidates(signal: Float32Array, offset: number, maxCandidates = 5): YinCandidate[] {
    if (!this.computeCmnd(signal, offset)) return [];
    const cmnd = this.cmnd;
    const found: YinCandidate[] = [];
    const thresholds = [0.05, 0.1, 0.15, 0.2, 0.28, 0.36, 0.45];
    const threshWeights = [0.22, 0.25, 0.22, 0.14, 0.09, 0.05, 0.03];

    let firstTau = -1;
    let globalMinTau = -1;
    let globalMinVal = Infinity;

    for (let tau = this.minLag + 1; tau < this.maxLag - 1; tau++) {
      const v = cmnd[tau];
      if (v < globalMinVal) {
        globalMinVal = v;
        globalMinTau = tau;
      }
      if (v <= cmnd[tau - 1] && v <= cmnd[tau + 1] && v < 0.52) {
        if (firstTau < 0) firstTau = tau;
        let p = 0;
        for (let t = 0; t < thresholds.length; t++) {
          if (v < thresholds[t]) p += threshWeights[t];
        }
        // Mild preference for first harmonic dip (smaller tau = higher fundamental) vs sub-octave multiples
        if (firstTau > 0 && tau > firstTau * 1.65) {
          p *= 0.88;
        }
        const refined = this.refineLag(tau);
        found.push({ hz: this.sampleRate / refined, prob: clamp(p + (1 - v) * 0.16, 0.01, 1), cmnd: v });
      }
    }

    if (found.length === 0 && globalMinTau > this.minLag && globalMinVal < 0.45) {
      const refined = this.refineLag(globalMinTau);
      found.push({
        hz: this.sampleRate / refined,
        prob: clamp((1 - globalMinVal) * 0.65, 0.05, 0.9),
        cmnd: globalMinVal,
      });
    }

    if (found.length === 0) return [];

    // Down-weight weak octave/sub-octave twins relative to the deepest dip
    let bestCmnd = Infinity;
    for (let i = 0; i < found.length; i++) {
      if (found[i].cmnd < bestCmnd) bestCmnd = found[i].cmnd;
    }
    for (let i = 0; i < found.length; i++) {
      if (found[i].cmnd > bestCmnd + 0.2) found[i].prob *= 0.55;
    }
    found.sort((a, b) => b.prob * (1 - b.cmnd * 0.2) - a.prob * (1 - a.cmnd * 0.2));
    return found.slice(0, maxCandidates);
  }

  public estimate(signal: Float32Array, offset: number): { hz: number; confidence: number } {
    if (!this.computeCmnd(signal, offset)) return { hz: 0, confidence: 0 };
    const cmnd = this.cmnd;

    let bestTau = -1;
    const threshold = 0.16;
    for (let tau = this.minLag; tau < this.maxLag; tau++) {
      if (cmnd[tau] < threshold) {
        while (tau + 1 < this.maxLag && cmnd[tau + 1] < cmnd[tau]) {
          tau++;
        }
        bestTau = tau;
        break;
      }
    }

    if (bestTau === -1) {
      let minVal = Infinity;
      for (let tau = this.minLag; tau < this.maxLag; tau++) {
        if (cmnd[tau] < minVal) {
          minVal = cmnd[tau];
          bestTau = tau;
        }
      }
      if (minVal > 0.38 || bestTau <= this.minLag) {
        return { hz: 0, confidence: clamp(1 - minVal, 0, 1) * 0.5 };
      }
    }

    const refinedTau = this.refineLag(bestTau);
    return {
      hz: this.sampleRate / refinedTau,
      confidence: clamp(1 - cmnd[bestTau], 0, 1),
    };
  }
}

function sampleSpectrumAtHz(mag: Float32Array, hz: number, binHz: number): number {
  const bin = hz / binHz;
  const i = Math.floor(bin);
  if (i < 1 || i >= mag.length - 1) return 0;
  const f = bin - i;
  return mag[i] * (1 - f) + mag[i + 1] * f;
}

function extract16Harmonics(mag: Float32Array, f0Hz: number, binHz: number, inharmonicityB = 0): number[] {
  const h = new Array<number>(16).fill(0);
  let maxVal = 1e-6;
  for (let k = 1; k <= 16; k++) {
    const center = partialHz(f0Hz, k, inharmonicityB) / binHz;
    if (center >= mag.length - 2) break;
    const lo = Math.max(1, Math.floor(center - 1.6));
    const hi = Math.min(mag.length - 2, Math.ceil(center + 1.6));
    let peak = 0;
    for (let b = lo; b <= hi; b++) {
      if (mag[b] > peak) peak = mag[b];
    }
    h[k - 1] = peak;
    if (peak > maxVal) maxVal = peak;
  }
  return h.map((v) => clamp(v / maxVal, 0, 1));
}

function computeRealWaveDetail(monoFull: Float32Array, startSec: number, durSec: number, sr: number, bins = 40): number[] {
  const startIdx = Math.max(0, Math.floor(startSec * sr));
  const endIdx = Math.min(monoFull.length, Math.ceil((startSec + durSec) * sr));
  const span = Math.max(1, endIdx - startIdx);
  const out = new Array<number>(bins).fill(0);
  let peakAll = 1e-5;
  for (let i = 0; i < bins; i++) {
    const lo = startIdx + Math.floor((i * span) / bins);
    const hi = Math.min(endIdx, startIdx + Math.max(lo - startIdx + 1, Math.floor(((i + 1) * span) / bins)));
    const step = Math.max(1, Math.floor((hi - lo) / 48));
    let pk = 0;
    for (let j = lo; j < hi; j += step) {
      const a = Math.abs(monoFull[j]);
      if (a > pk) pk = a;
    }
    out[i] = pk;
    if (pk > peakAll) peakAll = pk;
  }
  for (let i = 0; i < bins; i++) {
    out[i] = clamp(out[i] / peakAll, 0.04, 1);
  }
  return out;
}

interface TempoMeterEstimate {
  bpm: number;
  timeSigNum: number;
  beatPhaseSec: number;
}

/**
 * Multi-band comb-filter tempogram with half/double-time disambiguation,
 * beat-phase (downbeat) estimation, and meter (3/4, 4/4, 6/8) detection.
 * Samples evenly across long tracks (up to 3 minutes of frames) instead of only the intro.
 */
function estimateTempoAndMeter(
  fluxTotal: Float32Array,
  fluxLow: Float32Array,
  fluxMid: Float32Array,
  fluxHigh: Float32Array,
  hopSec: number
): TempoMeterEstimate {
  const N = fluxTotal.length;
  if (N < 32) return { bpm: 110, timeSigNum: 4, beatPhaseSec: 0 };

  // Build locally normalized multi-band novelty envelope weighted toward kick/snare/attack
  const novelty = new Float32Array(N);
  let maxNov = 1e-6;
  for (let i = 0; i < N; i++) {
    const v = fluxTotal[i] * 0.28 + fluxLow[i] * 0.42 + fluxMid[i] * 0.22 + fluxHigh[i] * 0.18;
    novelty[i] = v;
    if (v > maxNov) maxNov = v;
  }
  const winRad = Math.max(4, Math.round(0.4 / hopSec));
  const normNov = new Float32Array(N);
  let prefix = 0;
  for (let i = 0; i < Math.min(N, winRad); i++) prefix += novelty[i];
  for (let i = 0; i < N; i++) {
    const addIdx = i + winRad;
    if (addIdx < N) prefix += novelty[addIdx];
    const subIdx = i - winRad - 1;
    if (subIdx >= 0) prefix -= novelty[subIdx];
    const count = Math.min(N - 1, i + winRad) - Math.max(0, i - winRad) + 1;
    const mean = prefix / Math.max(1, count);
    normNov[i] = Math.max(0, (novelty[i] - mean * 0.85) / maxNov);
  }

  // Analyze up to ~180s across up to 3 windows (start/middle/end) to avoid rubato intros
  const maxSpan = Math.min(N, Math.floor(180 / hopSec));
  const segLen = Math.min(maxSpan, Math.floor(60 / hopSec));
  const segStarts: number[] = [];
  if (N <= segLen + 16) {
    segStarts.push(0);
  } else {
    segStarts.push(0);
    segStarts.push(Math.floor((N - segLen) * 0.5));
    segStarts.push(Math.max(0, N - segLen));
  }

  const minBpm = 62;
  const maxBpm = 188;
  const minLag = Math.max(4, Math.floor(60 / (maxBpm * hopSec)));
  const maxLag = Math.min(Math.floor(segLen / 3), Math.ceil(60 / (minBpm * hopSec)));
  const acf = new Float64Array(maxLag + 2);

  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0;
    let cnt = 0;
    for (const s0 of segStarts) {
      const end = Math.min(N, s0 + segLen) - lag;
      for (let i = s0; i < end; i++) {
        sum += normNov[i] * normNov[i + lag];
        cnt++;
      }
    }
    acf[lag] = cnt > 0 ? sum / cnt : 0;
  }

  // Comb-filter score incorporating 1x, 2x, 3x, 4x harmonics and Gaussian tempo prior around 118 BPM
  let bestLag = Math.round(60 / (118 * hopSec));
  let bestScore = -Infinity;
  const scores = new Float64Array(maxLag + 2);

  for (let lag = minLag; lag <= maxLag; lag++) {
    const bpm = 60 / (lag * hopSec);
    // Log-Gaussian prior centered at 118 BPM (σ ≈ 0.55 octaves)
    const octDist = Math.log2(bpm / 118);
    const prior = Math.exp(-0.5 * (octDist / 0.58) * (octDist / 0.58));

    let comb = acf[lag] * 1.0;
    if (lag * 2 <= maxLag) comb += acf[lag * 2] * 0.52;
    if (lag * 3 <= maxLag) comb += acf[lag * 3] * 0.25;
    if (lag * 4 <= maxLag) comb += acf[lag * 4] * 0.28;
    const half = Math.round(lag * 0.5);
    if (half >= minLag) comb += acf[half] * 0.16;

    const score = comb * (0.45 + 0.55 * prior);
    scores[lag] = score;
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }

  // Half/double-time disambiguation
  let refinedLag = bestLag;
  if (bestLag > minLag && bestLag < maxLag) {
    const a = scores[bestLag - 1];
    const b = scores[bestLag];
    const c = scores[bestLag + 1];
    const denom = a - 2 * b + c;
    if (Math.abs(denom) > 1e-12) {
      refinedLag += clamp((0.5 * (a - c)) / denom, -0.5, 0.5);
    }
  }

  let bpm = 60 / (refinedLag * hopSec);
  const dblLag = Math.round(refinedLag * 0.5);
  const hlfLag = Math.round(refinedLag * 2);
  if (bpm < 78 && dblLag >= minLag && acf[dblLag] > acf[bestLag] * 0.88) {
    bpm *= 2;
    refinedLag *= 0.5;
  } else if (bpm > 158 && hlfLag <= maxLag && acf[hlfLag] > acf[bestLag] * 0.92) {
    bpm *= 0.5;
    refinedLag *= 2;
  }
  bpm = Math.round(clamp(bpm, 60, 190));
  const beatLag = 60 / (bpm * hopSec);

  // Beat-phase alignment (downbeat offset within 1 beat)
  const phaseSteps = Math.max(4, Math.min(48, Math.round(beatLag)));
  let bestPhase = 0;
  let bestPhaseScore = -1;
  const maxBeatsCheck = Math.min(120, Math.floor((N - 1) / beatLag));
  for (let p = 0; p < phaseSteps; p++) {
    const offset = (p / phaseSteps) * beatLag;
    let s = 0;
    for (let b = 0; b < maxBeatsCheck; b++) {
      const idx = Math.round(offset + b * beatLag);
      if (idx >= 0 && idx < N) s += normNov[idx];
    }
    if (s > bestPhaseScore) {
      bestPhaseScore = s;
      bestPhase = offset;
    }
  }
  const beatPhaseSec = bestPhase * hopSec;

  // Meter estimation (3/4 vs 4/4 vs 6/8) from accent periodicity along detected beat positions
  const beatCount = Math.min(160, Math.floor((N - 1 - bestPhase) / beatLag));
  let timeSigNum = 4;
  if (beatCount >= 16) {
    const beatAccent = new Float64Array(beatCount);
    for (let b = 0; b < beatCount; b++) {
      const idx = Math.round(bestPhase + b * beatLag);
      const lo = Math.max(0, idx - 1);
      const hi = Math.min(N - 1, idx + 1);
      let pk = 0;
      for (let k = lo; k <= hi; k++) {
        // Weight low-band energy (kick) slightly higher for bar-1 accent detection
        const val = fluxLow[k] * 0.65 + fluxTotal[k] * 0.35;
        if (val > pk) pk = val;
      }
      beatAccent[b] = pk;
    }

    const barCorr = (period: number): number => {
      let sum = 0;
      let cnt = 0;
      for (let b = 0; b < beatCount - period; b++) {
        sum += beatAccent[b] * beatAccent[b + period];
        cnt++;
      }
      return cnt > 0 ? sum / cnt : 0;
    };

    const c3 = barCorr(3);
    const c4 = barCorr(4);
    const c6 = barCorr(6);
    if (c3 > c4 * 1.18 && c3 >= c6 * 0.96) {
      timeSigNum = 3;
    } else if (c6 > c4 * 1.24 && c6 > c3 * 1.1) {
      timeSigNum = 6;
    }
  }

  return { bpm, timeSigNum, beatPhaseSec };
}

function decomposePitchCurves(pitches: number[], center: number): { driftCurve: number[]; modCurve: number[] } {
  const n = pitches.length;
  const rel = pitches.map((p) => clamp(p - center, -3.5, 3.5));
  const win = Math.max(3, Math.min(11, Math.floor(n / 4)));
  const drift = new Array<number>(n);
  const mod = new Array<number>(n);

  for (let i = 0; i < n; i++) {
    let sum = 0;
    let count = 0;
    for (let k = i - win; k <= i + win; k++) {
      if (k >= 0 && k < n) {
        sum += rel[k];
        count++;
      }
    }
    drift[i] = sum / count;
    mod[i] = rel[i] - drift[i];
  }
  return {
    driftCurve: resampleArray(drift, 32),
    modCurve: resampleArray(mod, 32),
  };
}

function weightedMedian(values: number[], weights: number[]): number {
  const pairs = values.map((v, i) => ({ v, w: Math.max(1e-6, weights[i]) })).sort((a, b) => a.v - b.v);
  const total = pairs.reduce((s, p) => s + p.w, 0);
  let acc = 0;
  for (const p of pairs) {
    acc += p.w;
    if (acc >= total * 0.5) return p.v;
  }
  return pairs[pairs.length - 1]?.v ?? 60;
}

function medianOf(arr: number[]): number {
  if (arr.length === 0) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[s.length >> 1];
}

function localMedianAt(arr: Float32Array, idx: number, radius: number, scratch: number[]): number {
  scratch.length = 0;
  const lo = Math.max(0, idx - radius);
  const hi = Math.min(arr.length - 1, idx + radius);
  for (let i = lo; i <= hi; i++) scratch.push(arr[i]);
  if (scratch.length === 0) return 0;
  scratch.sort((a, b) => a - b);
  return scratch[scratch.length >> 1];
}

/**
 * Viterbi/HMM decoder over per-frame pYIN pitch candidates.
 * Preserves expressive slides/vibrato while eliminating octave flips and transient dropouts.
 */
function viterbiDecodeMonoContour(
  candidatesPerFrame: (YinCandidate[] | null)[],
  referenceHz: number,
  outMidi: Float32Array,
  outConf: Float32Array
): void {
  const n = candidatesPerFrame.length;
  if (n === 0) return;

  interface Node {
    midi: number;
    prob: number;
    score: number;
    back: number;
  }

  let prevNodes: Node[] = [];
  const backPtrs: Int16Array[] = new Array(n);
  const frameMidis: Float32Array[] = new Array(n);
  const frameProbs: Float32Array[] = new Array(n);
  const frameScores: Float32Array[] = new Array(n);

  for (let f = 0; f < n; f++) {
    const raw = candidatesPerFrame[f];
    if (!raw || raw.length === 0) {
      backPtrs[f] = new Int16Array(0);
      frameMidis[f] = new Float32Array(0);
      frameProbs[f] = new Float32Array(0);
      frameScores[f] = new Float32Array(0);
      prevNodes = [];
      continue;
    }

    const kCount = raw.length;
    const bp = new Int16Array(kCount);
    const fm = new Float32Array(kCount);
    const fp = new Float32Array(kCount);
    const fs = new Float32Array(kCount);
    const curNodes: Node[] = [];

    for (let k = 0; k < kCount; k++) {
      const m = hzToMidi(raw[k].hz, referenceHz);
      const emit = Math.log(Math.max(1e-4, raw[k].prob));
      fm[k] = m;
      fp[k] = raw[k].prob;

      let bestScore = emit;
      let bestPrev = -1;
      if (prevNodes.length > 0) {
        for (let p = 0; p < prevNodes.length; p++) {
          const dist = Math.abs(m - prevNodes[p].midi);
          // Smooth quadratic cost for small slides/vibrato; strong penalty for octave/large jumps
          let trans: number;
          if (dist < 1.2) {
            trans = -0.18 * dist * dist;
          } else if (Math.abs(dist - 12) < 0.8) {
            trans = -4.2;
          } else if (dist < 7) {
            trans = -0.35 - 0.28 * dist;
          } else {
            trans = -2.4 - 0.14 * dist;
          }
          const candScore = prevNodes[p].score + trans + emit;
          if (candScore > bestScore || bestPrev === -1) {
            bestScore = candScore;
            bestPrev = p;
          }
        }
      }
      bp[k] = bestPrev;
      fs[k] = bestScore;
      curNodes.push({ midi: m, prob: raw[k].prob, score: bestScore, back: bestPrev });
    }

    backPtrs[f] = bp;
    frameMidis[f] = fm;
    frameProbs[f] = fp;
    frameScores[f] = fs;
    prevNodes = curNodes;
  }

  // Backtrack contiguous voiced runs independently
  let f = n - 1;
  while (f >= 0) {
    if (frameMidis[f].length === 0) {
      f--;
      continue;
    }
    const endF = f;
    let startF = f;
    while (startF > 0 && frameMidis[startF - 1].length > 0) {
      startF--;
    }

    let bestIdx = 0;
    let bestS = -Infinity;
    const endScores = frameScores[endF];
    for (let k = 0; k < endScores.length; k++) {
      if (endScores[k] > bestS) {
        bestS = endScores[k];
        bestIdx = k;
      }
    }

    let curIdx = bestIdx;
    for (let t = endF; t >= startF; t--) {
      if (curIdx >= 0 && curIdx < frameMidis[t].length) {
        outMidi[t] = frameMidis[t][curIdx];
        outConf[t] = clamp(frameProbs[t][curIdx], 0.05, 1);
        curIdx = backPtrs[t][curIdx];
      }
    }
    f = startF - 1;
  }
}

/**
 * Estimates per-note string stiffness / inharmonicity coefficient B directly from upper partials
 * (h = 2..6) in the magnitude spectrum using weighted regression against f_h = h·f0·sqrt(1 + B·h²).
 */
function estimateNoteInharmonicityB(
  mag: Float32Array,
  f0: number,
  binHz: number,
  baseB: number
): number {
  if (f0 <= 0 || f0 > 900 || baseB <= 0) return baseB;
  let num = 0;
  let den = 0;
  for (let h = 2; h <= 6; h++) {
    const predHz = partialHz(f0, h, baseB);
    const center = predHz / binHz;
    if (center >= mag.length - 3 || center < 2) break;
    const lo = Math.max(1, Math.floor(center - 1.8));
    const hi = Math.min(mag.length - 2, Math.ceil(center + 1.8));
    let pk = lo;
    let pkVal = 0;
    for (let b = lo; b <= hi; b++) {
      if (mag[b] > pkVal) {
        pkVal = mag[b];
        pk = b;
      }
    }
    if (pkVal < 1e-4) continue;
    const a = mag[pk - 1];
    const b = mag[pk];
    const c = mag[pk + 1];
    const denom = a - 2 * b + c;
    const off = Math.abs(denom) > 1e-9 ? clamp((0.5 * (a - c)) / denom, -0.5, 0.5) : 0;
    const measHz = (pk + off) * binHz;
    const ratio = measHz / (f0 * h);
    if (ratio < 0.992 || ratio > 1.06) continue;
    const bEst = Math.max(0, (ratio * ratio - 1) / (h * h));
    const w = pkVal * h;
    num += bEst * w;
    den += w;
  }
  if (den <= 1e-5) return baseB;
  // Blend conservatively with instrument prior so noisy partials cannot destabilize B
  return clamp(baseB * 0.45 + (num / den) * 0.55, 0, 0.0025);
}

/**
 * 5-frame median smoothing + octave-jump suppression on monophonic pitch contour.
 */
function smoothMonoPitchContour(midi: Float32Array, conf: Float32Array, rms: Float32Array, noiseFloor: number): void {
  const n = midi.length;
  const copy = new Float32Array(midi);

  for (let f = 2; f < n - 2; f++) {
    if (copy[f] <= 18) continue;
    const vals: number[] = [];
    for (let k = f - 2; k <= f + 2; k++) {
      if (copy[k] > 18 && rms[k] > noiseFloor) vals.push(copy[k]);
    }
    if (vals.length >= 3) {
      midi[f] = medianOf(vals);
    }
  }

  let anchor = 0;
  let anchorAge = 0;
  for (let f = 0; f < n; f++) {
    const p = midi[f];
    if (p <= 18 || rms[f] <= noiseFloor) {
      anchorAge++;
      if (anchorAge > 18) anchor = 0;
      continue;
    }
    if (anchor > 18 && anchorAge <= 8) {
      const diff = p - anchor;
      if (Math.abs(Math.abs(diff) - 12) < 0.9 && conf[f] < 0.93) {
        let agreeNew = 0;
        let agreeOld = 0;
        for (let k = f + 1; k <= Math.min(n - 1, f + 5); k++) {
          if (midi[k] > 18) {
            if (Math.abs(midi[k] - p) < 1.2) agreeNew++;
            if (Math.abs(midi[k] - anchor) < 1.5) agreeOld++;
          }
        }
        if (agreeOld >= agreeNew) {
          midi[f] = diff > 0 ? p - 12 : p + 12;
        }
      }
    }
    if (conf[f] > 0.65) {
      anchor = midi[f];
      anchorAge = 0;
    } else {
      anchorAge++;
    }
  }
}

/**
 * Computes harmonic salience at f0 with strong sub-octave (f0/2) rejection
 * and optional string inharmonicity compensation (B).
 */
function computeSubOctaveSafeSalience(
  mag: Float32Array,
  f0: number,
  binHz: number,
  sr: number,
  inharmonicityB = 0
): number {
  const f1 = sampleSpectrumAtHz(mag, f0, binHz);
  if (f1 < 1e-6) return 0;

  let sal = f1;
  let oddE = f1;
  let evenE = 0;
  let maxH = f1;

  for (let h = 2; h <= 8; h++) {
    const fh = partialHz(f0, h, inharmonicityB);
    if (fh >= sr * 0.44) break;
    const amp = sampleSpectrumAtHz(mag, fh, binHz);
    if (amp > maxH) maxH = amp;
    const w = 0.8 / Math.pow(h, 0.72);
    sal += amp * w;
    if (h % 2 === 0) evenE += amp;
    else oddE += amp;
  }

  // On deep bass/piano fundamentals (<70 Hz), f1 can naturally be weaker than harmonics 2..3
  const lowRelax = f0 < 75 ? 0.55 : 1.0;
  if (f1 < maxH * 0.14 * lowRelax) {
    sal *= 0.25;
  } else if (f1 < maxH * 0.28 * lowRelax) {
    sal *= 0.65;
  }

  if (evenE > oddE * (f0 < 80 ? 3.2 : 2.4)) {
    sal *= 0.3;
  }

  return sal;
}

/**
 * Softly attenuates a detected harmonic comb from the residual spectrum.
 * Removes fundamentals strongly while partially preserving shared upper overtones
 * so overlapping chord intervals (5ths, octaves, 4ths) stay detectable.
 */
function subtractHarmonicComb(
  residual: Float32Array,
  f0: number,
  binHz: number,
  inharmonicityB = 0,
  sharedSoftness = 0.65
): void {
  const upperStrength = clamp(0.92 - sharedSoftness * 0.38, 0.52, 0.9);
  for (let h = 1; h <= 12; h++) {
    const centerBin = partialHz(f0, h, inharmonicityB) / binHz;
    if (centerBin >= residual.length - 2) break;
    const bw = Math.max(1.4, 0.95 + h * 0.18);
    const lo = Math.max(0, Math.floor(centerBin - bw * 2.2));
    const hi = Math.min(residual.length - 1, Math.ceil(centerBin + bw * 2.2));
    const pLo = Math.max(0, Math.floor(centerBin - 1.5));
    const pHi = Math.min(residual.length - 1, Math.ceil(centerBin + 1.5));
    let peakAmp = 0;
    for (let b = pLo; b <= pHi; b++) {
      if (residual[b] > peakAmp) peakAmp = residual[b];
    }
    if (peakAmp <= 1e-6) continue;
    const strength = h === 1 ? 0.92 : upperStrength;
    for (let b = lo; b <= hi; b++) {
      const dist = (b - centerBin) / bw;
      const mask = Math.exp(-0.5 * dist * dist) * strength;
      residual[b] = Math.max(0, residual[b] - peakAmp * mask);
    }
  }
}

/**
 * Fast automatic material classifier: distinguishes vocals/solo instruments (melodic),
 * drums (percussive), plucked chords (polyphonic-decay), sustained chords (polyphonic-sustain),
 * and full dense mixes/pads (universal).
 */
function detectBestAlgorithm(
  monoDec: Float32Array,
  srDec: number,
  yin: FastYin,
  referenceHz: number,
  inharmonicityB: number
): AlgorithmType {
  const win = 1024;
  if (monoDec.length < win * 4) return 'melodic';

  const totalFrames = Math.floor((monoDec.length - win) / 256);
  const sampleCount = Math.min(180, totalFrames);
  const step = Math.max(1, Math.floor(totalFrames / sampleCount));

  let maxRms = 1e-6;
  const offsets: number[] = [];
  const rmsVals: number[] = [];
  for (let i = 0; i < sampleCount; i++) {
    const off = i * step * 256;
    let sumSq = 0;
    for (let k = 0; k < win; k++) {
      const s = monoDec[off + k];
      sumSq += s * s;
    }
    const r = Math.sqrt(sumSq / win);
    if (r > maxRms) maxRms = r;
    offsets.push(off);
    rmsVals.push(r);
  }

  const confs: number[] = [];
  let strongVoiced = 0;
  let active = 0;
  let decaySum = 0;
  let decayCount = 0;
  const loudOffsets: number[] = [];

  for (let i = 0; i < sampleCount; i++) {
    if (rmsVals[i] < maxRms * 0.12) continue;
    active++;
    const res = yin.estimate(monoDec, offsets[i]);
    confs.push(res.confidence);
    if (res.hz > 0 && res.confidence > 0.66) strongVoiced++;
    if (rmsVals[i] > maxRms * 0.28) loudOffsets.push(offsets[i]);
  }

  if (active < 4) return 'melodic';
  const medConf = medianOf(confs);
  const voicedFrac = strongVoiced / active;

  const fftSize = 2048;
  const binHz = srDec / fftSize;
  const hann = createHannWindow(fftSize);
  const real = new Float32Array(fftSize);
  const imag = new Float32Array(fftSize);
  const mag = new Float32Array(fftSize >> 1);
  const residual = new Float32Array(fftSize >> 1);
  const frameBuf = new Float32Array(fftSize);

  const checkCount = Math.min(24, loudOffsets.length);
  let polySum = 0;
  for (let i = 0; i < checkCount; i++) {
    const off = loudOffsets[Math.floor((i * loudOffsets.length) / checkCount)];
    if (off + fftSize >= monoDec.length) continue;
    frameBuf.set(monoDec.subarray(off, off + fftSize));
    computeMagnitudeSpectrum(frameBuf, hann, real, imag, mag);
    residual.set(mag);

    let firstSal = 0;
    let peaks = 0;
    for (let iter = 0; iter < 5; iter++) {
      let bestMidi = -1;
      let bestSal = 0;
      for (let m = 28; m <= 90; m += 0.5) {
        const f0 = midiToHz(m, referenceHz);
        const sal = computeSubOctaveSafeSalience(residual, f0, binHz, srDec, inharmonicityB);
        if (sal > bestSal) {
          bestSal = sal;
          bestMidi = m;
        }
      }
      if (bestMidi < 0 || bestSal < 1e-4) break;
      if (iter === 0) firstSal = bestSal;
      if (bestSal / Math.max(1e-6, firstSal) < 0.34) break;
      peaks++;
      subtractHarmonicComb(residual, midiToHz(bestMidi, referenceHz), binHz, inharmonicityB, 0.6);
    }
    polySum += peaks;

    const laterOff = off + Math.round(srDec * 0.09);
    if (laterOff + win < monoDec.length) {
      let eNow = 1e-9;
      let eLater = 0;
      for (let k = 0; k < win; k++) {
        eNow += monoDec[off + k] * monoDec[off + k];
        eLater += monoDec[laterOff + k] * monoDec[laterOff + k];
      }
      decaySum += Math.sqrt(eLater / eNow);
      decayCount++;
    }
  }

  const avgPoly = checkCount > 0 ? polySum / checkCount : 1;
  const avgDecay = decayCount > 0 ? decaySum / decayCount : 0.7;

  if ((medConf >= 0.62 && avgPoly < 2.2) || (medConf >= 0.78 && voicedFrac >= 0.65 && avgPoly < 2.8)) {
    return 'melodic';
  }
  if (medConf < 0.28 && voicedFrac < 0.22) {
    return 'percussive';
  }
  if (avgPoly >= 2.1) {
    return avgDecay < 0.58 ? 'polyphonic-decay' : 'polyphonic-sustain';
  }
  return medConf >= 0.45 ? 'melodic' : 'polyphonic-sustain';
}

/**
 * Computes per-frame sibilance/unvoiced score using dual-band HF energy (> 2.2 kHz for ш/ч,
 * > 3.8 kHz for с/ц), zero-crossing rate, and optional spectral-flatness gating so bright
 * tonal guitar picks or flutes are not misclassified as vocal sibilants.
 */
function computeSibilanceRatio(
  monoFull: Float32Array,
  startIdx: number,
  len: number,
  sr: number,
  spectralFlatness = 0.5
): number {
  const end = Math.min(monoFull.length, startIdx + len);
  if (end - startIdx < 16) return 0;
  const aLow = Math.exp((-2 * Math.PI * 2200) / sr);
  const aHi = Math.exp((-2 * Math.PI * 3800) / sr);
  let lpLow = monoFull[startIdx];
  let lpHi = monoFull[startIdx];
  let totalE = 1e-9;
  let midSibE = 0;
  let hiSibE = 0;
  let zcr = 0;
  let prev = monoFull[startIdx];
  for (let i = startIdx; i < end; i++) {
    const x = monoFull[i];
    lpLow = (1 - aLow) * x + aLow * lpLow;
    lpHi = (1 - aHi) * x + aHi * lpHi;
    const midBand = lpHi - lpLow;
    const hiBand = x - lpHi;
    totalE += x * x;
    midSibE += midBand * midBand;
    hiSibE += hiBand * hiBand;
    if ((x >= 0 && prev < 0) || (x < 0 && prev >= 0)) zcr++;
    prev = x;
  }
  const rms = Math.sqrt(totalE / (end - startIdx));
  if (rms < 0.006) return 0;
  const hfRatio = (hiSibE + midSibE * 0.55) / totalE;
  const zcrRate = zcr / (end - startIdx);
  // Gate tonal high-frequency instruments (low flatness) down so flutes/picks aren't silenced
  const flatnessGate = clamp(0.35 + spectralFlatness * 1.4, 0.35, 1.0);
  return clamp((hfRatio * 2.15 + Math.max(0, zcrRate - 0.15) * 2.6) * flatnessGate, 0, 1);
}

/**
 * Maps a percussive hit's band energies & spectral centroid to a clean piano-roll lane
 * so kick, tom, snare, and hi-hat hits separate visually and can be edited independently.
 */
function classifyPercussivePitch(lowE: number, midE: number, highE: number, centroidHz: number): number {
  const total = lowE + midE + highE + 1e-9;
  const lowFrac = lowE / total;
  const highFrac = highE / total;

  if (lowFrac >= 0.48 || centroidHz < 210) {
    // Kick / sub hit -> C2..G2
    return clamp(36 + (centroidHz / 210) * 6, 36, 43);
  }
  if (highFrac >= 0.45 || centroidHz > 2400) {
    // Hi-hat / cymbal / shaker -> F#4..E5
    return clamp(66 + ((centroidHz - 2200) / 3800) * 10, 66, 76);
  }
  if (centroidHz < 650) {
    // Low/mid tom -> A2..E3
    return clamp(45 + ((centroidHz - 210) / 440) * 7, 45, 52);
  }
  // Snare / clap / mid percussion -> G3..D4
  return clamp(55 + ((centroidHz - 650) / 1750) * 7, 55, 62);
}

/**
 * Multi-band adaptive percussive onset slicer with rolling local median threshold.
 */
function slicePercussiveNotes(
  monoFull: Float32Array,
  sampleRate: number,
  rmsArr: Float32Array,
  sibArr: Float32Array,
  fluxArr: Float32Array,
  fluxLow: Float32Array,
  fluxMid: Float32Array,
  fluxHigh: Float32Array,
  bandLowE: Float32Array,
  bandMidE: Float32Array,
  bandHighE: Float32Array,
  centroidArr: Float32Array,
  hopSec: number,
  maxRms: number,
  noiseFloor: number,
  sensitivity = 1.0
): NoteBlob[] {
  const numFrames = fluxArr.length;
  const weightedFlux = new Float32Array(numFrames);
  let maxFlux = 1e-6;
  for (let f = 0; f < numFrames; f++) {
    const wf = fluxArr[f] * 0.4 + fluxLow[f] * 0.75 + fluxMid[f] * 0.65 + fluxHigh[f] * 0.55;
    weightedFlux[f] = wf;
    if (wf > maxFlux) maxFlux = wf;
  }

  const scratch: number[] = [];
  const onsets: number[] = [];
  const medRad = 12;
  const mult = clamp(1.95 * sensitivity, 1.3, 3.2);
  const absFloor = maxFlux * 0.06;

  for (let f = 2; f < numFrames - 1; f++) {
    const localMed = localMedianAt(weightedFlux, f, medRad, scratch);
    const thresh = Math.max(absFloor, localMed * mult + maxFlux * 0.03);
    if (
      rmsArr[f] > noiseFloor * 1.25 &&
      weightedFlux[f] > thresh &&
      weightedFlux[f] > weightedFlux[f - 1] &&
      weightedFlux[f] >= weightedFlux[f + 1]
    ) {
      if (onsets.length === 0 || (f - onsets[onsets.length - 1]) * hopSec > 0.075) {
        onsets.push(f);
      }
    }
  }

  const out: NoteBlob[] = [];
  for (let i = 0; i < onsets.length; i++) {
    const f0 = onsets[i];
    const f1 =
      i + 1 < onsets.length
        ? Math.min(onsets[i + 1], f0 + Math.ceil(0.6 / hopSec))
        : Math.min(numFrames - 1, f0 + Math.ceil(0.6 / hopSec));
    const startSec = f0 * hopSec;
    const durSec = Math.max(0.065, (f1 - f0) * hopSec);
    const sliceRms = Array.from(rmsArr.subarray(f0, f1 + 1));
    let peak = 1e-5;
    for (const v of sliceRms) if (v > peak) peak = v;
    const env = resampleArray(
      sliceRms.map((v) => clamp(v / peak, 0.04, 1)),
      28
    );
    const sib = resampleArray(Array.from(sibArr.subarray(f0, f1 + 1)), 28);

    // Measure spectral balance near the hit attack (first 3 frames)
    const fEnd = Math.min(numFrames - 1, f0 + 3);
    let lSum = 0;
    let mSum = 0;
    let hSum = 0;
    let cSum = 0;
    let cCnt = 0;
    for (let f = f0; f <= fEnd; f++) {
      lSum += bandLowE[f];
      mSum += bandMidE[f];
      hSum += bandHighE[f];
      cSum += centroidArr[f];
      cCnt++;
    }
    const pitch = classifyPercussivePitch(lSum, mSum, hSum, cCnt > 0 ? cSum / cCnt : 900);

    out.push({
      id: nextNoteId('perc'),
      origStartSec: startSec,
      origDurationSec: durSec,
      startSec,
      durationSec: durSec,
      origPitch: pitch,
      pitchShift: 0,
      envelope: env,
      waveDetail: computeRealWaveDetail(monoFull, startSec, durSec, sampleRate, 28),
      sibilanceMask: sib,
      driftCurve: new Array(28).fill(0),
      modCurve: new Array(28).fill(0),
      driftScale: 1,
      modulationScale: 1,
      formantCents: 0,
      gainDb: 0,
      sibilanceGainDb: 0,
      fadeIn: 0,
      fadeOut: 0,
      attackSpeed: 1,
      energy: clamp(peak / maxRms, 0.16, 1),
      harmonics: [1, 0.7, 0.5, 0.4, 0.3, 0.25, 0.2, 0.15, 0.1, 0.08, 0.06, 0.05, 0.04, 0.03, 0.02, 0.02],
      harmonicEq: defaultHarmonicEq(),
      timbre: 'perc',
      voiceIndex: 1,
      linkedPrevId: null,
      separationStyle: 'hard',
      muted: false,
      isGhost: false,
      confidence: 0.95,
    });
  }
  return out;
}

/**
 * Estimates master A4 reference tuning (e.g. 432 Hz, 440 Hz, 442 Hz) from confident notes.
 * Returns null if evidence is weak or already within ±5 cents of `baseReferenceHz`.
 */
function estimateReferenceTuningHz(notes: NoteBlob[], baseReferenceHz: number): { hz: number; centShift: number } | null {
  const devs: number[] = [];
  for (const n of notes) {
    if (n.isGhost || n.confidence < 0.62 || n.durationSec < 0.11) continue;
    const rounded = Math.round(n.origPitch);
    const cents = (n.origPitch - rounded) * 100;
    if (Math.abs(cents) <= 48) {
      devs.push(cents);
    }
  }
  if (devs.length < 10) return null;
  devs.sort((a, b) => a - b);
  const q1 = devs[Math.floor(devs.length * 0.25)];
  const q3 = devs[Math.floor(devs.length * 0.75)];
  const med = devs[devs.length >> 1];
  // Require tight agreement across notes so expressive vocals/bends don't skew A4
  if (q3 - q1 > 26 || Math.abs(med) < 6 || Math.abs(med) > 48) return null;

  const detectedHz = Math.round(clamp(baseReferenceHz * Math.pow(2, med / 1200), 428, 452) * 2) / 2;
  if (Math.abs(detectedHz - baseReferenceHz) < 1.5) return null;
  return { hz: detectedHz, centShift: med };
}

function yieldFrame(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Analyzes a real AudioBuffer (up to 10 minutes) into editable Melodyne NoteBlobs
 * using per-instrument DSP tuning profiles.
 */
export async function analyzeAudioBuffer(
  buffer: AudioBuffer,
  requestedAlgorithm: AlgorithmType | 'auto',
  referenceHz = 440,
  onProgress?: (progress: number) => void,
  instrumentProfile: InstrumentProfile = 'auto'
): Promise<AnalysisResult> {
  const sampleRate = buffer.sampleRate;
  const maxSamples = Math.min(buffer.length, Math.floor(sampleRate * MAX_ANALYSIS_SEC));
  const monoFull = getMonoChannel(buffer, maxSamples);
  const sideFull = getSideChannel(buffer, maxSamples);
  return analyzeMonoPcm(monoFull, sampleRate, requestedAlgorithm, referenceHz, onProgress, instrumentProfile, sideFull);
}

/**
 * Worker-safe entry point that analyzes mono (and optional stereo side) PCM samples (up to 10 minutes)
 * with zero-phase Butterworth HPF, 21-tap FIR anti-aliasing, pYIN + Viterbi decoding, stereo Mid/Side
 * polyphonic power spectrum, adaptive inharmonicity B, multi-band drum lanes, and tempogram/meter detection.
 */
export async function analyzeMonoPcm(
  monoInput: Float32Array,
  sampleRate: number,
  requestedAlgorithm: AlgorithmType | 'auto',
  referenceHz = 440,
  onProgress?: (progress: number) => void,
  instrumentProfile: InstrumentProfile = 'auto',
  stereoSideInput?: Float32Array
): Promise<AnalysisResult> {
  const maxSamples = Math.min(monoInput.length, Math.floor(sampleRate * MAX_ANALYSIS_SEC));
  const monoFull = monoInput.length === maxSamples ? monoInput : monoInput.subarray(0, maxSamples);
  const durationSec = monoFull.length / sampleRate;

  const baseProfile = getInstrumentProfileConfig(instrumentProfile);
  const hpFull = highpassAt(monoFull, sampleRate, baseProfile.hpCutoffHz);
  const useDecimate = sampleRate >= 40000;
  const mono = useDecimate ? decimate2x(hpFull) : hpFull;
  const sr = useDecimate ? sampleRate / 2 : sampleRate;
  const rateScale = useDecimate ? 2 : 1;

  const yinWin = useDecimate ? baseProfile.yinWin22k : Math.min(4096, baseProfile.yinWin22k * 2);
  const yin = new FastYin(yinWin, sr, baseProfile.minHz, baseProfile.maxHz);

  let algorithm: AlgorithmType;
  if (requestedAlgorithm !== 'auto') {
    algorithm = requestedAlgorithm;
  } else if (instrumentProfile !== 'auto') {
    algorithm = baseProfile.recommendedAlgorithm;
  } else {
    algorithm = detectBestAlgorithm(mono, sr, yin, referenceHz, baseProfile.inharmonicityB);
  }

  const effectiveProfile = resolveEffectiveProfile(instrumentProfile, algorithm);
  const useSibSkip = effectiveProfile.useSibilanceProtection;
  const inharmB = effectiveProfile.inharmonicityB;
  const minMidi = effectiveProfile.minMidi;
  const maxMidi = effectiveProfile.maxMidi;
  const minHz = effectiveProfile.minHz;
  const maxHz = effectiveProfile.maxHz;

  onProgress?.(0.08);
  await yieldFrame();

  const isPoly = algorithm.startsWith('polyphonic');
  // Incoherent stereo Mid/Side power spectrum only needed in polyphonic mode when side energy exists
  let sideDec: Float32Array | null = null;
  if (isPoly && stereoSideInput && stereoSideInput.length >= maxSamples) {
    const sideHp = highpassAt(stereoSideInput.subarray(0, maxSamples), sampleRate, baseProfile.hpCutoffHz);
    sideDec = useDecimate ? decimate2x(sideHp) : sideHp;
  }

  // Sharper 6144-sample window (zero-padded to 8192 FFT) for crisp low-end chord separation
  const fftSize = isPoly ? (effectiveProfile.polyFftSize === 8192 ? 8192 : 4096) : 1024;
  const targetWin = isPoly ? (fftSize === 8192 ? 6144 : 4096) : 1024;
  const winSize = Math.min(targetWin, mono.length);
  const hopSize = isPoly ? 512 : 256;
  const hopSec = hopSize / sr;
  const binHz = sr / fftSize;
  const numFrames = Math.max(1, Math.floor((mono.length - Math.max(winSize, yinWin)) / hopSize));

  const window = createHannWindow(winSize);
  const real = new Float32Array(fftSize);
  const imag = new Float32Array(fftSize);
  const sideReal = sideDec ? new Float32Array(fftSize) : null;
  const sideImag = sideDec ? new Float32Array(fftSize) : null;
  const mag = new Float32Array(fftSize >> 1);
  const prevMag = new Float32Array(fftSize >> 1);

  const rmsArr = new Float32Array(numFrames);
  const sibArr = new Float32Array(numFrames);
  const fluxArr = new Float32Array(numFrames);
  const fluxLow = new Float32Array(numFrames);
  const fluxMid = new Float32Array(numFrames);
  const fluxHigh = new Float32Array(numFrames);
  const bandLowE = new Float32Array(numFrames);
  const bandMidE = new Float32Array(numFrames);
  const bandHighE = new Float32Array(numFrames);
  const centroidArr = new Float32Array(numFrames);

  let maxRms = 1e-6;

  // Melodic arrays (pYIN + Viterbi decoding)
  const monoMidi = new Float32Array(numFrames);
  const monoConf = new Float32Array(numFrames);
  const pyinCandidates: (YinCandidate[] | null)[] = new Array(numFrames).fill(null);
  const frameHarmonics: (number[] | null)[] = new Array(numFrames).fill(null);

  // Polyphonic DNA tracks
  interface TrackFrame {
    frame: number;
    midi: number;
    salience: number;
    harmonics: number[];
    isGhostCandidate: boolean;
  }
  interface PitchTrack {
    id: string;
    frames: TrackFrame[];
    lastFrame: number;
    lastMidi: number;
    peakSalience: number;
  }
  const activeTracks: PitchTrack[] = [];
  const finishedTracks: PitchTrack[] = [];

  const midiStep = 0.25;
  const midiGrid: number[] = [];
  const hzGrid: number[] = [];
  if (isPoly) {
    for (let m = minMidi; m <= maxMidi; m += midiStep) {
      midiGrid.push(m);
      hzGrid.push(midiToHz(m, referenceHz));
    }
  }
  const residual = new Float32Array(fftSize >> 1);
  const salienceArr = new Float32Array(midiGrid.length);
  const fluxScratch: number[] = [];

  const maxPolyVoices = Math.min(8, Math.max(4, effectiveProfile.maxPolyVoices - 2));
  const maxGhostVoices = 2;
  const maxTrackGap = algorithm === 'polyphonic-sustain' ? 4 : 3;
  let lastYield = performance.now();

  const lowBinEnd = Math.max(2, Math.floor(200 / binHz));
  const midBinEnd = Math.max(lowBinEnd + 2, Math.floor(2200 / binHz));

  for (let f = 0; f < numFrames; f++) {
    const offset = f * hopSize;
    real.fill(0);
    imag.fill(0);
    if (sideReal && sideImag) {
      sideReal.fill(0);
      sideImag.fill(0);
    }
    let sumSq = 0;
    for (let i = 0; i < winSize; i++) {
      const s = mono[offset + i];
      const w = window[i];
      real[i] = s * w;
      if (sideDec && sideReal) {
        const sv = sideDec[offset + i];
        sideReal[i] = sv * w;
        sumSq += s * s + sv * sv;
      } else {
        sumSq += s * s;
      }
    }
    const rms = Math.sqrt(sumSq / winSize);
    rmsArr[f] = rms;
    if (rms > maxRms) maxRms = rms;

    fftInPlace(real, imag);
    if (sideReal && sideImag) {
      fftInPlace(sideReal, sideImag);
    }
    const half = fftSize >> 1;
    const invNorm = 1 / (winSize * 0.5);
    let flux = 0;
    let fLo = 0;
    let fMid = 0;
    let fHi = 0;
    let eLo = 0;
    let eMid = 0;
    let eHi = 0;
    let cenNum = 0;
    let cenDen = 1e-9;
    let geoLogSum = 0;
    let ariSum = 0;
    let flatCount = 0;

    for (let b = 0; b < half; b++) {
      let m = Math.hypot(real[b], imag[b]) * invNorm;
      if (sideReal && sideImag) {
        const ms = Math.hypot(sideReal[b], sideImag[b]) * invNorm;
        // Incoherent stereo power: sqrt(Mid^2 + Side^2) prevents L/R phase cancellation
        m = Math.sqrt(m * m + ms * ms);
      }
      mag[b] = m;
      if (b >= 1) {
        const diff = m - prevMag[b];
        if (diff > 0) {
          flux += diff;
          if (b <= lowBinEnd) fLo += diff;
          else if (b <= midBinEnd) fMid += diff;
          else fHi += diff;
        }
        prevMag[b] = m;
        const e = m * m;
        if (b <= lowBinEnd) eLo += e;
        else if (b <= midBinEnd) eMid += e;
        else eHi += e;
        cenNum += b * binHz * m;
        cenDen += m;
        if ((b & 3) === 0) {
          geoLogSum += Math.log(Math.max(1e-7, m));
          ariSum += m;
          flatCount++;
        }
      }
    }
    fluxArr[f] = flux;
    fluxLow[f] = fLo;
    fluxMid[f] = fMid;
    fluxHigh[f] = fHi;
    bandLowE[f] = eLo;
    bandMidE[f] = eMid;
    bandHighE[f] = eHi;
    centroidArr[f] = cenNum / cenDen;

    const spectralFlatness =
      flatCount > 0 && ariSum > 1e-6
        ? clamp(Math.exp(geoLogSum / flatCount) / (ariSum / flatCount), 0, 1)
        : 0.5;

    sibArr[f] =
      rms > 0.004
        ? computeSibilanceRatio(monoFull, offset * rateScale, hopSize * rateScale * 2, sampleRate, spectralFlatness)
        : 0;

    if (algorithm === 'melodic' || algorithm === 'universal') {
      const allowFrame = !useSibSkip || sibArr[f] < 0.72;
      if (rms > 0.0035 * effectiveProfile.rmsGateMultiplier && allowFrame) {
        const cands = yin.estimateCandidates(mono, offset, 5).filter((c) => c.hz >= minHz && c.hz <= maxHz);
        if (cands.length > 0 && cands[0].prob > 0.24) {
          pyinCandidates[f] = cands;
          monoMidi[f] = hzToMidi(cands[0].hz, referenceHz);
          monoConf[f] = cands[0].prob;
          if (f % 2 === 0) {
            frameHarmonics[f] = extract16Harmonics(mag, cands[0].hz, binHz, inharmB);
          }
        }
      }
    } else if (isPoly) {
      if (rms > 0.006 * effectiveProfile.rmsGateMultiplier) {
        residual.set(mag);
        const peaks: { midi: number; salience: number; harmonics: number[]; isGhost: boolean }[] = [];
        let firstPeakSalience = 0;

        for (let iter = 0; iter < maxPolyVoices + maxGhostVoices; iter++) {
          let bestIdx = -1;
          let bestSal = 0;
          for (let g = 0; g < hzGrid.length; g++) {
            const sal = computeSubOctaveSafeSalience(residual, hzGrid[g], binHz, sr, inharmB);
            salienceArr[g] = sal;
            if (sal > bestSal) {
              bestSal = sal;
              bestIdx = g;
            }
          }

          if (bestIdx < 0 || bestSal < 0.0035) break;
          if (iter === 0) firstPeakSalience = bestSal;
          const relSal = bestSal / Math.max(1e-6, firstPeakSalience);
          if (relSal < 0.19) break;

          let midi = midiGrid[bestIdx];
          if (bestIdx > 0 && bestIdx < salienceArr.length - 1) {
            const a = salienceArr[bestIdx - 1];
            const b = salienceArr[bestIdx];
            const c = salienceArr[bestIdx + 1];
            const denom = a - 2 * b + c;
            if (Math.abs(denom) > 1e-8) {
              midi += clamp((0.5 * (a - c)) / denom, -0.5, 0.5) * midiStep;
            }
          }
          const f0 = midiToHz(midi, referenceHz);
          // Per-note adaptive string stiffness / inharmonicity B refinement
          const localB = inharmB > 0 ? estimateNoteInharmonicityB(residual, f0, binHz, inharmB) : 0;
          const harmonics = extract16Harmonics(mag, f0, binHz, localB);

          const tooClose = peaks.some((p) => Math.abs(p.midi - midi) < 0.65);
          const isWeakOvertone = peaks.some((p) => {
            const diff = midi - p.midi;
            return (Math.abs(diff - 12) < 0.5 || Math.abs(diff - 19.02) < 0.5) && relSal < 0.34;
          });

          if (!tooClose && !isWeakOvertone) {
            peaks.push({
              midi,
              salience: bestSal,
              harmonics,
              isGhost: iter >= maxPolyVoices || relSal < 0.3,
            });
          }

          subtractHarmonicComb(residual, f0, binHz, localB, effectiveProfile.sharedHarmonicSoftness);
        }

        const usedTracks = new Set<PitchTrack>();
        // Adaptive rolling-median re-attack threshold for piano/guitar chords
        let isReattack = false;
        if (algorithm === 'polyphonic-decay' && f > 3) {
          const localMed = localMedianAt(fluxArr, f - 1, 8, fluxScratch);
          const thresh = Math.max(0.12, localMed * (2.35 * effectiveProfile.reattackSensitivity));
          isReattack = fluxArr[f] > thresh && fluxArr[f] > fluxArr[f - 1] * 1.65 && rms > maxRms * 0.08;
        }

        for (const peak of peaks) {
          let matched: PitchTrack | null = null;
          let bestScore = Infinity;
          for (const tr of activeTracks) {
            if (usedTracks.has(tr)) continue;
            const gap = f - tr.lastFrame;
            if (gap > maxTrackGap) continue;
            const dist = Math.abs(tr.lastMidi - peak.midi);
            // Predict slight pitch drift/vibrato velocity when bridging gaps
            const nFrames = tr.frames.length;
            let predMidi = tr.lastMidi;
            if (nFrames >= 2) {
              const dt = Math.max(1, tr.frames[nFrames - 1].frame - tr.frames[nFrames - 2].frame);
              const vel = clamp((tr.frames[nFrames - 1].midi - tr.frames[nFrames - 2].midi) / dt, -0.18, 0.18);
              predMidi += vel * gap * 0.5;
            }
            const predDist = Math.abs(predMidi - peak.midi);
            const score = predDist + (gap - 1) * 0.12;
            const maxAllowed = gap === 1 ? 0.78 : 0.62;
            if (
              dist < maxAllowed &&
              score < bestScore &&
              !(isReattack && peak.salience > tr.frames[nFrames - 1].salience * 1.48)
            ) {
              bestScore = score;
              matched = tr;
            }
          }
          if (matched) {
            matched.frames.push({
              frame: f,
              midi: peak.midi,
              salience: peak.salience,
              harmonics: peak.harmonics,
              isGhostCandidate: peak.isGhost,
            });
            matched.lastFrame = f;
            matched.lastMidi = peak.midi;
            if (peak.salience > matched.peakSalience) matched.peakSalience = peak.salience;
            usedTracks.add(matched);
          } else {
            const nt: PitchTrack = {
              id: nextNoteId('dna'),
              frames: [
                {
                  frame: f,
                  midi: peak.midi,
                  salience: peak.salience,
                  harmonics: peak.harmonics,
                  isGhostCandidate: peak.isGhost,
                },
              ],
              lastFrame: f,
              lastMidi: peak.midi,
              peakSalience: peak.salience,
            };
            activeTracks.push(nt);
            usedTracks.add(nt);
          }
        }
      }

      for (let i = activeTracks.length - 1; i >= 0; i--) {
        if (f - activeTracks[i].lastFrame > maxTrackGap) {
          finishedTracks.push(activeTracks[i]);
          activeTracks.splice(i, 1);
        }
      }
    }

    if ((f & 63) === 0 && performance.now() - lastYield > 18) {
      onProgress?.(0.08 + Math.min(0.84, (f / numFrames) * 0.84));
      await yieldFrame();
      lastYield = performance.now();
    }
  }

  finishedTracks.push(...activeTracks);

  let notes: NoteBlob[] = [];
  const noiseFloor = maxRms * 0.045 * effectiveProfile.rmsGateMultiplier;

  if (algorithm === 'melodic' || algorithm === 'universal') {
    viterbiDecodeMonoContour(pyinCandidates, referenceHz, monoMidi, monoConf);
    smoothMonoPitchContour(monoMidi, monoConf, rmsArr, noiseFloor);

    let fluxSum = 0;
    let fluxCount = 0;
    for (let f = 0; f < numFrames; f++) {
      if (rmsArr[f] > noiseFloor) {
        fluxSum += fluxArr[f];
        fluxCount++;
      }
    }
    const meanFlux = fluxCount > 0 ? fluxSum / fluxCount : 0.2;

    interface RawSegment {
      startF: number;
      endF: number;
    }
    const segments: RawSegment[] = [];
    let segStart = -1;
    let silentRun = 0;
    let jumpStreak = 0;
    let jumpStartF = -1;
    let recentVoiced: number[] = [];

    for (let f = 0; f < numFrames; f++) {
      const loud = rmsArr[f] > noiseFloor;
      const p = monoMidi[f];
      const c = monoConf[f];

      if (!loud) {
        if (segStart !== -1) {
          silentRun++;
          if (silentRun > 2) {
            segments.push({ startF: segStart, endF: f - silentRun });
            segStart = -1;
            silentRun = 0;
            jumpStreak = 0;
            recentVoiced = [];
          }
        }
        continue;
      }

      silentRun = 0;
      if (segStart === -1) {
        segStart = f;
        jumpStreak = 0;
        recentVoiced = p > 18 ? [p] : [];
        continue;
      }

      const refMidi = recentVoiced.length >= 2 ? medianOf(recentVoiced) : 0;
      const isJump =
        p > 18 &&
        refMidi > 18 &&
        ((Math.abs(p - refMidi) >= 0.8 && c > 0.58) || (Math.abs(p - refMidi) >= 0.7 && c > 0.82));

      if (isJump) {
        if (jumpStreak === 0) jumpStartF = f;
        jumpStreak++;
        if (jumpStreak >= 3) {
          if (jumpStartF - segStart >= 3) {
            segments.push({ startF: segStart, endF: jumpStartF - 1 });
          }
          segStart = jumpStartF;
          recentVoiced = [];
          for (let k = jumpStartF; k <= f; k++) {
            if (monoMidi[k] > 18) recentVoiced.push(monoMidi[k]);
          }
          jumpStreak = 0;
          continue;
        }
      } else {
        jumpStreak = 0;
        if (p > 18 && c > 0.52) {
          recentVoiced.push(p);
          if (recentVoiced.length > 9) recentVoiced.shift();
        }
      }

      const segLenSec = (f - segStart) * hopSec;
      const strongOnset =
        segLenSec >= 0.095 &&
        f > 2 &&
        fluxArr[f] > meanFlux * (2.8 * effectiveProfile.reattackSensitivity) &&
        fluxArr[f] > fluxArr[f - 1] * 1.9 &&
        rmsArr[f] > rmsArr[f - 1] * 1.35 &&
        rmsArr[f] > maxRms * 0.085;

      if (strongOnset) {
        segments.push({ startF: segStart, endF: f - 1 });
        segStart = f;
        jumpStreak = 0;
        recentVoiced = p > 18 ? [p] : [];
      }
    }
    if (segStart !== -1) {
      segments.push({ startF: segStart, endF: numFrames - 1 - silentRun });
    }

    const mergedSegs: RawSegment[] = [];
    for (const seg of segments) {
      let voicedCount = 0;
      for (let f = seg.startF; f <= seg.endF; f++) {
        if (monoMidi[f] > 18 && monoConf[f] > 0.45) voicedCount++;
      }
      const durSec = (seg.endF - seg.startF + 1) * hopSec;
      const isTinyUnvoiced = voicedCount < 2 && durSec < 0.14;
      const prev = mergedSegs[mergedSegs.length - 1];
      if (isTinyUnvoiced && prev && (seg.startF - prev.endF) * hopSec < 0.06) {
        prev.endF = seg.endF;
      } else {
        mergedSegs.push({ ...seg });
      }
    }

    for (let i = mergedSegs.length - 2; i >= 0; i--) {
      const cur = mergedSegs[i];
      const next = mergedSegs[i + 1];
      let voicedCount = 0;
      for (let f = cur.startF; f <= cur.endF; f++) {
        if (monoMidi[f] > 18 && monoConf[f] > 0.45) voicedCount++;
      }
      const durSec = (cur.endF - cur.startF + 1) * hopSec;
      if (voicedCount < 2 && durSec < 0.14 && (next.startF - cur.endF) * hopSec < 0.06) {
        next.startF = cur.startF;
        mergedSegs.splice(i, 1);
      }
    }

    for (const seg of mergedSegs) {
      const frameCount = seg.endF - seg.startF + 1;
      if (frameCount < 4) continue;
      const startSec = seg.startF * hopSec;
      const durSec = Math.max(0.055, frameCount * hopSec);

      const trim = frameCount >= 10 ? 2 : 0;
      const pitchVals: number[] = [];
      const pitchWeights: number[] = [];
      const allPitchVals: number[] = [];
      const allPitchWeights: number[] = [];

      for (let f = seg.startF; f <= seg.endF; f++) {
        const p = monoMidi[f];
        if (p > 18 && p < 108) {
          const w = rmsArr[f] * monoConf[f] * monoConf[f];
          allPitchVals.push(p);
          allPitchWeights.push(w);
          if (f >= seg.startF + trim && f <= seg.endF - trim) {
            pitchVals.push(p);
            pitchWeights.push(w);
          }
        }
      }

      const useVals = pitchVals.length >= 2 ? pitchVals : allPitchVals;
      const useWeights = pitchVals.length >= 2 ? pitchWeights : allPitchWeights;
      if (useVals.length === 0) continue;

      const center = weightedMedian(useVals, useWeights);
      const segPitches: number[] = [];
      const rawEnv: number[] = [];
      const rawSib: number[] = [];
      let peakRms = 1e-6;
      let confSum = 0;
      let confCount = 0;

      for (let f = seg.startF; f <= seg.endF; f++) {
        const p = monoMidi[f];
        segPitches.push(p > 18 && p < 108 ? p : center);
        const r = rmsArr[f];
        rawEnv.push(r);
        if (r > peakRms) peakRms = r;
        rawSib.push(useSibSkip ? sibArr[f] : 0);
        if (monoConf[f] > 0) {
          confSum += monoConf[f];
          confCount++;
        }
      }

      const { driftCurve, modCurve } = decomposePitchCurves(segPitches, center);
      const env = resampleArray(
        rawEnv.map((v) => clamp(v / peakRms, 0.04, 1)),
        36
      );
      const sib = resampleArray(rawSib, 36);

      const avgH = new Array<number>(16).fill(0);
      let hCount = 0;
      for (let f = seg.startF; f <= seg.endF; f++) {
        const fh = frameHarmonics[f];
        if (fh) {
          for (let k = 0; k < 16; k++) avgH[k] += fh[k];
          hCount++;
        }
      }
      const harmonics = hCount > 0 ? avgH.map((v) => v / hCount) : [1, 0.5, 0.3, 0.15, ...new Array(12).fill(0.02)];
      const hMax = Math.max(1e-4, ...harmonics);

      const prev = notes[notes.length - 1];
      const isConnected = prev && startSec - (prev.startSec + prev.durationSec) < 0.07;

      notes.push({
        id: nextNoteId('mel'),
        origStartSec: startSec,
        origDurationSec: durSec,
        startSec,
        durationSec: durSec,
        origPitch: center,
        pitchShift: 0,
        envelope: env,
        waveDetail: computeRealWaveDetail(monoFull, startSec, durSec, sampleRate, 40),
        sibilanceMask: sib,
        driftCurve,
        modCurve,
        driftScale: 1,
        modulationScale: 1,
        formantCents: 0,
        gainDb: 0,
        sibilanceGainDb: 0,
        fadeIn: 0,
        fadeOut: 0,
        attackSpeed: 1,
        energy: clamp(peakRms / maxRms, 0.12, 1),
        harmonics: harmonics.map((v) => v / hMax),
        harmonicEq: defaultHarmonicEq(),
        timbre: 'analyzed',
        voiceIndex: 1,
        linkedPrevId: isConnected ? prev.id : null,
        separationStyle: 'soft',
        muted: false,
        isGhost: false,
        confidence: clamp(confCount > 0 ? confSum / confCount : 0.75, 0.1, 1),
      });
    }
  } else if (isPoly) {
    let maxTrackSal = 1e-5;
    for (const t of finishedTracks) {
      if (t.peakSalience > maxTrackSal) maxTrackSal = t.peakSalience;
    }

    for (const tr of finishedTracks) {
      if (tr.frames.length < 3) continue;
      const startF = tr.frames[0].frame;
      const endF = tr.frames[tr.frames.length - 1].frame;
      const startSec = startF * hopSec;
      const durSec = Math.max(0.09, (endF - startF + 1) * hopSec);
      const pitches = tr.frames.map((tf) => tf.midi);
      const weights = tr.frames.map((tf) => tf.salience);
      const center = weightedMedian(pitches, weights);
      const { driftCurve, modCurve } = decomposePitchCurves(pitches, center);

      const rawEnv = tr.frames.map((tf) => tf.salience);
      let peak = 1e-6;
      for (const v of rawEnv) if (v > peak) peak = v;
      const env = resampleArray(
        rawEnv.map((v) => clamp(v / peak, 0.06, 1)),
        32
      );
      const sib = resampleArray(
        tr.frames.map((tf) => (useSibSkip ? sibArr[tf.frame] * 0.4 : 0)),
        32
      );

      const avgH = new Array<number>(16).fill(0);
      for (const tf of tr.frames) {
        for (let k = 0; k < 16; k++) avgH[k] += tf.harmonics[k];
      }
      const hMax = Math.max(1e-4, ...avgH);
      const conf = clamp(tr.peakSalience / maxTrackSal, 0.05, 1);
      const ghostVotes = tr.frames.filter((tf) => tf.isGhostCandidate).length;
      const isGhost = conf < 0.2 || ghostVotes > tr.frames.length * 0.65;

      notes.push({
        id: tr.id,
        origStartSec: startSec,
        origDurationSec: durSec,
        startSec,
        durationSec: durSec,
        origPitch: center,
        pitchShift: 0,
        envelope: env,
        waveDetail: computeRealWaveDetail(monoFull, startSec, durSec, sampleRate, 32),
        sibilanceMask: sib,
        driftCurve,
        modCurve,
        driftScale: 1,
        modulationScale: 1,
        formantCents: 0,
        gainDb: 0,
        sibilanceGainDb: 0,
        fadeIn: 0,
        fadeOut: 0,
        attackSpeed: 1,
        energy: clamp(Math.pow(conf, 0.65), 0.14, 1),
        harmonics: avgH.map((v) => v / hMax),
        harmonicEq: defaultHarmonicEq(),
        timbre: 'analyzed',
        voiceIndex: 1,
        linkedPrevId: null,
        separationStyle: 'hard',
        muted: false,
        isGhost,
        confidence: conf,
      });
    }

    const maxNotes = Math.max(800, Math.min(5000, Math.ceil(durationSec * 14)));
    if (notes.length > maxNotes) {
      notes.sort((a, b) => b.confidence - a.confidence);
      notes.length = maxNotes;
    }

    notes.sort((a, b) => a.startSec - b.startSec || a.origPitch - b.origPitch);
    for (let i = 0; i < notes.length; i++) {
      let rank = 1;
      for (let j = Math.max(0, i - 16); j < i; j++) {
        if (!notes[j].isGhost && notes[j].startSec + notes[j].durationSec > notes[i].startSec + 0.05) {
          rank++;
        }
      }
      notes[i].voiceIndex = Math.min(6, rank);
    }
  } else {
    notes = slicePercussiveNotes(
      monoFull,
      sampleRate,
      rmsArr,
      sibArr,
      fluxArr,
      fluxLow,
      fluxMid,
      fluxHigh,
      bandLowE,
      bandMidE,
      bandHighE,
      centroidArr,
      hopSec,
      maxRms,
      noiseFloor,
      effectiveProfile.reattackSensitivity
    );
  }

  // Real fallback: if melodic/poly found zero notes on an unpitched track, run percussive slicing
  if (notes.length === 0 && algorithm !== 'percussive' && (requestedAlgorithm === 'auto' || instrumentProfile === 'auto')) {
    algorithm = 'percussive';
    notes = slicePercussiveNotes(
      monoFull,
      sampleRate,
      rmsArr,
      sibArr,
      fluxArr,
      fluxLow,
      fluxMid,
      fluxHigh,
      bandLowE,
      bandMidE,
      bandHighE,
      centroidArr,
      hopSec,
      maxRms,
      noiseFloor,
      1.0
    );
  }

  // Optional auto-A4 tuning estimation (e.g. 432 Hz or 442 Hz recordings)
  let finalRefHz = referenceHz;
  let detectedReferenceHz: number | undefined;
  if (effectiveProfile.autoTuneA4 && algorithm !== 'percussive' && notes.length >= 10) {
    const tuning = estimateReferenceTuningHz(notes, referenceHz);
    if (tuning) {
      finalRefHz = tuning.hz;
      detectedReferenceHz = tuning.hz;
      const midiAdjust = tuning.centShift / 100;
      for (const n of notes) {
        n.origPitch -= midiAdjust;
      }
    }
  }

  const { bpm, timeSigNum, beatPhaseSec } = estimateTempoAndMeter(fluxArr, fluxLow, fluxMid, fluxHigh, hopSec);
  const scale = detectKeyFromNotes(notes, finalRefHz);
  const chords = algorithm === 'percussive' ? [] : detectChordsFromNotes(notes, bpm, durationSec, timeSigNum);
  onProgress?.(1);

  return {
    notes,
    chords,
    scale,
    bpm,
    timeSigNum,
    beatPhaseSec,
    durationSec: Math.max(2, durationSec),
    sampleRate,
    algorithm,
    instrumentProfile,
    detectedReferenceHz,
  };
}
