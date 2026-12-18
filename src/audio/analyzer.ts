import type { AlgorithmType, ChordEvent, NoteBlob, ScaleConfig } from '../types/melodyne';
import { computeMagnitudeSpectrum, createHannWindow, fftInPlace, ifftInPlace } from './fft';
import { detectChordsFromNotes, detectKeyFromNotes, hzToMidi, midiToHz } from './musicTheory';
import { clamp, defaultHarmonicEq, nextNoteId, resampleArray } from './noteUtils';

export interface AnalysisResult {
  notes: NoteBlob[];
  chords: ChordEvent[];
  scale: ScaleConfig;
  bpm: number;
  durationSec: number;
  sampleRate: number;
  algorithm: AlgorithmType;
}

const MIN_MIDI = 31; // G1 (~49 Hz)
const MAX_MIDI = 88; // E6 (~1318 Hz)
const MAX_ANALYSIS_SEC = 600; // Up to 10 full minutes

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

/**
 * 1-pole high-pass filter (~55 Hz) to remove DC offset and mic rumble before pitch detection.
 */
function highpass55(src: Float32Array, sr: number): Float32Array {
  const out = new Float32Array(src.length);
  const rc = 1 / (2 * Math.PI * 55);
  const dt = 1 / sr;
  const a = rc / (rc + dt);
  let prevX = src[0] ?? 0;
  let prevY = 0;
  for (let i = 0; i < src.length; i++) {
    const x = src[i];
    const y = a * (prevY + x - prevX);
    out[i] = y;
    prevX = x;
    prevY = y;
  }
  return out;
}

/**
 * Computes 2x decimated mono copy (with [0.25, 0.5, 0.25] anti-alias kernel)
 * to double FFT frequency resolution and halve pitch-detection runtime on 44.1/48 kHz audio.
 */
function decimate2x(src: Float32Array): Float32Array {
  const len = src.length >> 1;
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const j = i << 1;
    const prev = j > 0 ? src[j - 1] : src[j];
    const curr = src[j];
    const next = j + 1 < src.length ? src[j + 1] : curr;
    out[i] = prev * 0.25 + curr * 0.5 + next * 0.25;
  }
  return out;
}

/**
 * Reusable FFT-accelerated exact YIN pitch estimator (Wiener-Khinchin difference function).
 * Evaluates every single sample lag from tau = 1..maxLag with proper CMND normalization,
 * eliminating sample-skipping aliasing and high-octave bias.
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

  constructor(winSize: number, sampleRate: number, minHz = 55, maxHz = 1280) {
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

  public estimate(signal: Float32Array, offset: number): { hz: number; confidence: number } {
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

    // Cross-correlation of x[0..H-1] with x[0..W-1] via FFT
    for (let i = 0; i < W; i++) {
      const s = offset + i < signal.length ? signal[offset + i] : 0;
      r[i] = s;
      pSq[i + 1] = pSq[i] + s * s;
    }
    for (let i = 0; i < H; i++) {
      rk[i] = r[i];
    }

    const energy0 = pSq[H];
    if (energy0 < 1e-8) return { hz: 0, confidence: 0 };

    fftInPlace(r, im);
    fftInPlace(rk, ik);
    for (let i = 0; i < N; i++) {
      // r * conj(rk) -> lag +tau sits at index tau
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

    const s0 = cmnd[bestTau - 1];
    const s1 = cmnd[bestTau];
    const s2 = cmnd[bestTau + 1];
    const denom = 2 * (2 * s1 - s2 - s0);
    const shift = Math.abs(denom) > 1e-6 ? (s2 - s0) / denom : 0;
    const refinedTau = bestTau + clamp(shift, -0.5, 0.5);

    return {
      hz: this.sampleRate / refinedTau,
      confidence: clamp(1 - s1, 0, 1),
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

function extract16Harmonics(mag: Float32Array, f0Hz: number, binHz: number): number[] {
  const h = new Array<number>(16).fill(0);
  let maxVal = 1e-6;
  for (let k = 1; k <= 16; k++) {
    const center = (f0Hz * k) / binHz;
    if (center >= mag.length - 2) break;
    const lo = Math.max(1, Math.floor(center - 1.5));
    const hi = Math.min(mag.length - 2, Math.ceil(center + 1.5));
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

function estimateBpm(flux: Float32Array, hopSec: number): number {
  if (flux.length < 32) return 110;
  // Cap flux slice to ~90s for instantaneous autocorrelation
  const maxFrames = Math.min(flux.length, Math.floor(90 / hopSec));
  const minBpm = 68;
  const maxBpm = 165;
  const minLag = Math.max(4, Math.floor(60 / (maxBpm * hopSec)));
  const maxLag = Math.min(Math.floor(maxFrames / 2), Math.ceil(60 / (minBpm * hopSec)));

  let bestLag = Math.round(60 / (110 * hopSec));
  let bestCorr = -Infinity;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0;
    for (let i = 0; i < maxFrames - lag; i++) {
      sum += flux[i] * flux[i + lag];
    }
    const bpm = 60 / (lag * hopSec);
    const prior = 1 - 0.18 * Math.pow((bpm - 110) / 55, 2);
    const score = sum * prior;
    if (score > bestCorr) {
      bestCorr = score;
      bestLag = lag;
    }
  }
  return Math.round(clamp(60 / (bestLag * hopSec), 60, 180));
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

/**
 * 5-frame median smoothing + octave-jump suppression on monophonic pitch contour.
 */
function smoothMonoPitchContour(midi: Float32Array, conf: Float32Array, rms: Float32Array, noiseFloor: number): void {
  const n = midi.length;
  const copy = new Float32Array(midi);

  // 1. 5-frame median filter on voiced frames (removes 1-frame consonant spikes)
  for (let f = 2; f < n - 2; f++) {
    if (copy[f] <= 20) continue;
    const vals: number[] = [];
    for (let k = f - 2; k <= f + 2; k++) {
      if (copy[k] > 20 && rms[k] > noiseFloor) vals.push(copy[k]);
    }
    if (vals.length >= 3) {
      midi[f] = medianOf(vals);
    }
  }

  // 2. Suppress isolated octave-flip errors (±11.2..12.8 semitones)
  let anchor = 0;
  let anchorAge = 0;
  for (let f = 0; f < n; f++) {
    const p = midi[f];
    if (p <= 20 || rms[f] <= noiseFloor) {
      anchorAge++;
      if (anchorAge > 18) anchor = 0;
      continue;
    }
    if (anchor > 20 && anchorAge <= 8) {
      const diff = p - anchor;
      if (Math.abs(Math.abs(diff) - 12) < 0.9 && conf[f] < 0.93) {
        // Check if upcoming 4 frames agree with the new octave
        let agreeNew = 0;
        let agreeOld = 0;
        for (let k = f + 1; k <= Math.min(n - 1, f + 5); k++) {
          if (midi[k] > 20) {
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
 * Fast automatic material classifier: distinguishes vocals/solo instruments (melodic),
 * drums (percussive), plucked chords (polyphonic-decay), and sustained chords (polyphonic-sustain).
 */
function detectBestAlgorithm(
  monoDec: Float32Array,
  srDec: number,
  yin: FastYin,
  referenceHz: number
): AlgorithmType {
  const win = 1024;
  if (monoDec.length < win * 4) return 'melodic';

  const totalFrames = Math.floor((monoDec.length - win) / 256);
  const sampleCount = Math.min(180, totalFrames);
  const step = Math.max(1, Math.floor(totalFrames / sampleCount));

  // First measure overall peak RMS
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

  // Estimate average simultaneous harmonic polyphony on up to 24 loud frames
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
      for (let m = 36; m <= 84; m += 0.5) {
        const f0 = midiToHz(m, referenceHz);
        const sal = computeSubOctaveSafeSalience(residual, f0, binHz, srDec);
        if (sal > bestSal) {
          bestSal = sal;
          bestMidi = m;
        }
      }
      if (bestMidi < 0 || bestSal < 1e-4) break;
      if (iter === 0) firstSal = bestSal;
      if (bestSal / Math.max(1e-6, firstSal) < 0.34) break;
      peaks++;
      subtractHarmonicComb(residual, midiToHz(bestMidi, referenceHz), binHz);
    }
    polySum += peaks;

    // Measure 90ms energy decay ratio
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

  // Strongly periodic + low simultaneous voices -> vocals, bass, sax, solo instruments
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
 * Computes harmonic salience at f0 with strong sub-octave (f0/2) rejection:
 * requires genuine fundamental energy and penalizes candidates dominated by even harmonics.
 */
function computeSubOctaveSafeSalience(mag: Float32Array, f0: number, binHz: number, sr: number): number {
  const f1 = sampleSpectrumAtHz(mag, f0, binHz);
  if (f1 < 1e-6) return 0;

  let sal = f1;
  let oddE = f1;
  let evenE = 0;
  let maxH = f1;

  for (let h = 2; h <= 7; h++) {
    const fh = f0 * h;
    if (fh >= sr * 0.44) break;
    const amp = sampleSpectrumAtHz(mag, fh, binHz);
    if (amp > maxH) maxH = amp;
    const w = 0.8 / Math.pow(h, 0.75);
    sal += amp * w;
    if (h % 2 === 0) evenE += amp;
    else oddE += amp;
  }

  // Reject phantom sub-octave (f0/2) where fundamental is nearly absent compared to overtones
  if (f1 < maxH * 0.14) {
    sal *= 0.25;
  } else if (f1 < maxH * 0.28) {
    sal *= 0.65;
  }

  // Reject f0/2 where even harmonics (2,4,6 = harmonics 1,2,3 of 2*f0) dwarf odd harmonics (1,3,5)
  if (evenE > oddE * 2.4) {
    sal *= 0.3;
  }

  return sal;
}

function subtractHarmonicComb(residual: Float32Array, f0: number, binHz: number): void {
  for (let h = 1; h <= 12; h++) {
    const centerBin = (f0 * h) / binHz;
    if (centerBin >= residual.length - 2) break;
    const bw = Math.max(1.5, 1.0 + h * 0.2);
    const lo = Math.max(0, Math.floor(centerBin - bw * 2.2));
    const hi = Math.min(residual.length - 1, Math.ceil(centerBin + bw * 2.2));
    // Measure local peak around harmonic bin
    const pLo = Math.max(0, Math.floor(centerBin - 1.5));
    const pHi = Math.min(residual.length - 1, Math.ceil(centerBin + 1.5));
    let peakAmp = 0;
    for (let b = pLo; b <= pHi; b++) {
      if (residual[b] > peakAmp) peakAmp = residual[b];
    }
    if (peakAmp <= 1e-6) continue;
    for (let b = lo; b <= hi; b++) {
      const dist = (b - centerBin) / bw;
      const mask = Math.exp(-0.5 * dist * dist) * 0.92;
      residual[b] = Math.max(0, residual[b] - peakAmp * mask);
    }
  }
}

/**
 * Computes per-frame high-frequency sibilance score (> 3.5 kHz) on full-rate mono audio
 * using a fast 1-pole high-pass filter.
 */
function computeSibilanceRatio(monoFull: Float32Array, startIdx: number, len: number, sr: number): number {
  const end = Math.min(monoFull.length, startIdx + len);
  if (end - startIdx < 16) return 0;
  const a = Math.exp((-2 * Math.PI * 3500) / sr);
  let lp = monoFull[startIdx];
  let totalE = 1e-9;
  let hiE = 0;
  let zcr = 0;
  let prev = monoFull[startIdx];
  for (let i = startIdx; i < end; i++) {
    const x = monoFull[i];
    lp = (1 - a) * x + a * lp;
    const hi = x - lp;
    totalE += x * x;
    hiE += hi * hi;
    if ((x >= 0 && prev < 0) || (x < 0 && prev >= 0)) zcr++;
    prev = x;
  }
  const rms = Math.sqrt(totalE / (end - startIdx));
  if (rms < 0.006) return 0;
  const hfRatio = hiE / totalE;
  const zcrRate = zcr / (end - startIdx);
  return clamp(hfRatio * 2.2 + Math.max(0, zcrRate - 0.16) * 2.8, 0, 1);
}

function yieldFrame(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Analyzes a real AudioBuffer (up to 10 minutes) into editable Melodyne NoteBlobs.
 * - `'auto'` automatically selects the best algorithm for vocals/solo instruments vs chords vs drums.
 * - `'melodic'` / `'universal'` use FFT-accelerated exact YIN + median smoothing + octave-jump suppression + hysteresis.
 * - `'polyphonic-sustain'` / `'polyphonic-decay'` use 22 kHz 4096-pt DNA harmonic salience with sub-octave rejection.
 * - `'percussive'` uses adaptive spectral-flux transient slicing.
 */
export async function analyzeAudioBuffer(
  buffer: AudioBuffer,
  requestedAlgorithm: AlgorithmType | 'auto',
  referenceHz = 440,
  onProgress?: (progress: number) => void
): Promise<AnalysisResult> {
  const sampleRate = buffer.sampleRate;
  const maxSamples = Math.min(buffer.length, Math.floor(sampleRate * MAX_ANALYSIS_SEC));
  const monoFull = getMonoChannel(buffer, maxSamples);
  const durationSec = monoFull.length / sampleRate;

  // High-pass & optionally decimate 2x for fast, high-resolution pitch analysis
  const hpFull = highpass55(monoFull, sampleRate);
  const useDecimate = sampleRate >= 40000;
  const mono = useDecimate ? decimate2x(hpFull) : hpFull;
  const sr = useDecimate ? sampleRate / 2 : sampleRate;
  const rateScale = useDecimate ? 2 : 1;

  const yinWin = useDecimate ? 1024 : 2048;
  const yin = new FastYin(yinWin, sr, 52, 1300);

  let algorithm: AlgorithmType =
    requestedAlgorithm === 'auto' ? detectBestAlgorithm(mono, sr, yin, referenceHz) : requestedAlgorithm;

  onProgress?.(0.08);
  await yieldFrame();

  const isPoly = algorithm.startsWith('polyphonic');
  const fftSize = isPoly ? 4096 : 1024;
  const hopSize = isPoly ? 512 : 256; // ~23ms poly, ~11.6ms melodic at 22.05 kHz
  const hopSec = hopSize / sr;
  const binHz = sr / fftSize;
  const numFrames = Math.max(1, Math.floor((mono.length - Math.max(fftSize, yinWin)) / hopSize));

  const window = createHannWindow(fftSize);
  const real = new Float32Array(fftSize);
  const imag = new Float32Array(fftSize);
  const frameBuf = new Float32Array(fftSize);
  const mag = new Float32Array(fftSize >> 1);
  const prevMag = new Float32Array(fftSize >> 1);

  const rmsArr = new Float32Array(numFrames);
  const sibArr = new Float32Array(numFrames);
  const fluxArr = new Float32Array(numFrames);

  let maxRms = 1e-6;

  // Melodic arrays
  const monoMidi = new Float32Array(numFrames);
  const monoConf = new Float32Array(numFrames);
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
    for (let m = MIN_MIDI; m <= MAX_MIDI; m += midiStep) {
      midiGrid.push(m);
      hzGrid.push(midiToHz(m, referenceHz));
    }
  }
  const residual = new Float32Array(fftSize >> 1);
  const salienceArr = new Float32Array(midiGrid.length);

  const maxPolyVoices = 5;
  const maxGhostVoices = 2;
  let lastYield = performance.now();

  for (let f = 0; f < numFrames; f++) {
    const offset = f * hopSize;
    let sumSq = 0;
    for (let i = 0; i < fftSize; i++) {
      const s = mono[offset + i];
      frameBuf[i] = s;
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / fftSize);
    rmsArr[f] = rms;
    if (rms > maxRms) maxRms = rms;

    computeMagnitudeSpectrum(frameBuf, window, real, imag, mag);

    let flux = 0;
    for (let b = 1; b < mag.length; b++) {
      const m = mag[b];
      const diff = m - prevMag[b];
      if (diff > 0) flux += diff;
      prevMag[b] = m;
    }
    fluxArr[f] = flux;

    // Full-rate sibilance ratio on matching slice
    sibArr[f] = rms > 0.004 ? computeSibilanceRatio(monoFull, offset * rateScale, hopSize * rateScale * 2, sampleRate) : 0;

    if (algorithm === 'melodic' || algorithm === 'universal') {
      if (rms > 0.004 && sibArr[f] < 0.72) {
        const res = yin.estimate(mono, offset);
        if (res.hz >= 50 && res.hz <= 1350 && res.confidence > 0.35) {
          monoMidi[f] = hzToMidi(res.hz, referenceHz);
          monoConf[f] = res.confidence;
          if (f % 2 === 0) {
            frameHarmonics[f] = extract16Harmonics(mag, res.hz, binHz);
          }
        }
      }
    } else if (isPoly) {
      if (rms > 0.007) {
        residual.set(mag);
        const peaks: { midi: number; salience: number; harmonics: number[]; isGhost: boolean }[] = [];
        let firstPeakSalience = 0;

        for (let iter = 0; iter < maxPolyVoices + maxGhostVoices; iter++) {
          let bestIdx = -1;
          let bestSal = 0;
          for (let g = 0; g < hzGrid.length; g++) {
            const sal = computeSubOctaveSafeSalience(residual, hzGrid[g], binHz, sr);
            salienceArr[g] = sal;
            if (sal > bestSal) {
              bestSal = sal;
              bestIdx = g;
            }
          }

          if (bestIdx < 0 || bestSal < 0.004) break;
          if (iter === 0) firstPeakSalience = bestSal;
          const relSal = bestSal / Math.max(1e-6, firstPeakSalience);
          if (relSal < 0.2) break;

          // Parabolic refinement around bestIdx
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
          const harmonics = extract16Harmonics(mag, f0, binHz);

          // Reject duplicate within 0.65 st or weak octave/12th overtone of an already-picked peak
          const tooClose = peaks.some((p) => Math.abs(p.midi - midi) < 0.65);
          const isWeakOvertone = peaks.some((p) => {
            const diff = midi - p.midi;
            return (Math.abs(diff - 12) < 0.5 || Math.abs(diff - 19.02) < 0.5) && relSal < 0.36;
          });

          if (!tooClose && !isWeakOvertone) {
            peaks.push({
              midi,
              salience: bestSal,
              harmonics,
              isGhost: iter >= maxPolyVoices || relSal < 0.31,
            });
          }

          subtractHarmonicComb(residual, f0, binHz);
        }

        const usedTracks = new Set<PitchTrack>();
        const isReattack =
          algorithm === 'polyphonic-decay' && f > 2 && fluxArr[f] > fluxArr[f - 1] * 2.0 && fluxArr[f] > 0.28;

        for (const peak of peaks) {
          let matched: PitchTrack | null = null;
          let bestDist = 0.72;
          for (const tr of activeTracks) {
            if (usedTracks.has(tr)) continue;
            if (f - tr.lastFrame > 2) continue;
            const dist = Math.abs(tr.lastMidi - peak.midi);
            if (dist < bestDist && !(isReattack && peak.salience > tr.frames[tr.frames.length - 1].salience * 1.55)) {
              bestDist = dist;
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
        if (f - activeTracks[i].lastFrame > 2) {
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

  const notes: NoteBlob[] = [];
  const noiseFloor = maxRms * 0.045;

  if (algorithm === 'melodic' || algorithm === 'universal') {
    smoothMonoPitchContour(monoMidi, monoConf, rmsArr, noiseFloor);

    // Compute mean spectral flux for adaptive re-attack onset threshold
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
        recentVoiced = p > 20 ? [p] : [];
        continue;
      }

      // 1. Check sustained pitch transition (hysteresis: 3 consecutive confident frames)
      const refMidi = recentVoiced.length >= 2 ? medianOf(recentVoiced) : 0;
      const isJump =
        p > 20 &&
        refMidi > 20 &&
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
            if (monoMidi[k] > 20) recentVoiced.push(monoMidi[k]);
          }
          jumpStreak = 0;
          continue;
        }
      } else {
        jumpStreak = 0;
        if (p > 20 && c > 0.52) {
          recentVoiced.push(p);
          if (recentVoiced.length > 9) recentVoiced.shift();
        }
      }

      // 2. Check strong re-articulation onset (repeated note of same pitch)
      const segLenSec = (f - segStart) * hopSec;
      const strongOnset =
        segLenSec >= 0.095 &&
        f > 2 &&
        fluxArr[f] > meanFlux * 3.1 &&
        fluxArr[f] > fluxArr[f - 1] * 2.1 &&
        rmsArr[f] > rmsArr[f - 1] * 1.4 &&
        rmsArr[f] > maxRms * 0.09;

      if (strongOnset) {
        segments.push({ startF: segStart, endF: f - 1 });
        segStart = f;
        jumpStreak = 0;
        recentVoiced = p > 20 ? [p] : [];
      }
    }
    if (segStart !== -1) {
      segments.push({ startF: segStart, endF: numFrames - 1 - silentRun });
    }

    // Build candidate notes and merge tiny unvoiced leading/trailing consonant shards into neighbors
    const mergedSegs: RawSegment[] = [];
    for (const seg of segments) {
      let voicedCount = 0;
      for (let f = seg.startF; f <= seg.endF; f++) {
        if (monoMidi[f] > 20 && monoConf[f] > 0.45) voicedCount++;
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

    // Also attach leading tiny unvoiced consonant (e.g. "s-" before "song") to the following voiced segment
    for (let i = mergedSegs.length - 2; i >= 0; i--) {
      const cur = mergedSegs[i];
      const next = mergedSegs[i + 1];
      let voicedCount = 0;
      for (let f = cur.startF; f <= cur.endF; f++) {
        if (monoMidi[f] > 20 && monoConf[f] > 0.45) voicedCount++;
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
        if (p > 20 && p < 105) {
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
        segPitches.push(p > 20 && p < 105 ? p : center);
        const r = rmsArr[f];
        rawEnv.push(r);
        if (r > peakRms) peakRms = r;
        rawSib.push(sibArr[f]);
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
        tr.frames.map((tf) => sibArr[tf.frame] * 0.4),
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

    // Scale cap dynamically with track length so 5–10 minute songs never get truncated at 25s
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
    let fluxSum = 0;
    for (let f = 0; f < numFrames; f++) fluxSum += fluxArr[f];
    const meanFlux = fluxSum / numFrames;
    const onsets: number[] = [];
    for (let f = 2; f < numFrames - 1; f++) {
      if (
        rmsArr[f] > noiseFloor * 1.4 &&
        fluxArr[f] > meanFlux * 2.1 &&
        fluxArr[f] > fluxArr[f - 1] &&
        fluxArr[f] >= fluxArr[f + 1]
      ) {
        if (onsets.length === 0 || (f - onsets[onsets.length - 1]) * hopSec > 0.085) {
          onsets.push(f);
        }
      }
    }
    for (let i = 0; i < onsets.length; i++) {
      const f0 = onsets[i];
      const f1 =
        i + 1 < onsets.length
          ? Math.min(onsets[i + 1], f0 + Math.ceil(0.6 / hopSec))
          : Math.min(numFrames - 1, f0 + Math.ceil(0.6 / hopSec));
      const startSec = f0 * hopSec;
      const durSec = Math.max(0.07, (f1 - f0) * hopSec);
      const sliceRms = Array.from(rmsArr.subarray(f0, f1 + 1));
      let peak = 1e-5;
      for (const v of sliceRms) if (v > peak) peak = v;
      const env = resampleArray(
        sliceRms.map((v) => clamp(v / peak, 0.04, 1)),
        28
      );
      const sib = resampleArray(Array.from(sibArr.subarray(f0, f1 + 1)), 28);

      notes.push({
        id: nextNoteId('perc'),
        origStartSec: startSec,
        origDurationSec: durSec,
        startSec,
        durationSec: durSec,
        origPitch: 60,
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
  }

  // Fallback: if melodic found zero voiced notes (e.g. a quiet/unpitched percussive track), avoid returning empty
  if (notes.length === 0 && requestedAlgorithm === 'auto' && algorithm !== 'percussive') {
    algorithm = 'percussive';
  }

  const bpm = estimateBpm(fluxArr, hopSec);
  const scale = detectKeyFromNotes(notes, referenceHz);
  const chords = algorithm === 'percussive' ? [] : detectChordsFromNotes(notes, bpm, durationSec, 4);
  onProgress?.(1);

  return {
    notes,
    chords,
    scale,
    bpm,
    durationSec: Math.max(2, durationSec),
    sampleRate,
    algorithm,
  };
}
