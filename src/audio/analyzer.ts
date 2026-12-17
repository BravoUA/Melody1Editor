import type { AlgorithmType, ChordEvent, NoteBlob, ScaleConfig } from '../types/melodyne';
import { computeMagnitudeSpectrum, createHannWindow } from './fft';
import { detectChordsFromNotes, detectKeyFromNotes, hzToMidi, midiToHz } from './musicTheory';
import { buildWaveDetail, clamp, defaultHarmonicEq, nextNoteId, resampleArray } from './noteUtils';

export interface AnalysisResult {
  notes: NoteBlob[];
  chords: ChordEvent[];
  scale: ScaleConfig;
  bpm: number;
  durationSec: number;
  sampleRate: number;
}

const MIN_MIDI = 33; // A1 (~55 Hz)
const MAX_MIDI = 88; // E6 (~1318 Hz)

function getMonoChannel(buffer: AudioBuffer): Float32Array {
  const len = buffer.length;
  const out = new Float32Array(len);
  const chCount = buffer.numberOfChannels;
  for (let c = 0; c < chCount; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < len; i++) {
      out[i] += data[i] / chCount;
    }
  }
  return out;
}

/**
 * YIN-inspired monophonic pitch estimator for vocal/melodic material.
 */
function estimatePitchYin(frame: Float32Array, sampleRate: number): { hz: number; confidence: number } {
  const n = frame.length;
  const half = n >> 1;
  const minLag = Math.max(8, Math.floor(sampleRate / 1200));
  const maxLag = Math.min(half - 2, Math.floor(sampleRate / 65));

  const diff = new Float32Array(maxLag + 1);
  for (let tau = minLag; tau <= maxLag; tau++) {
    let sum = 0;
    for (let j = 0; j < half; j += 2) {
      const d = frame[j] - frame[j + tau];
      sum += d * d;
    }
    diff[tau] = sum;
  }

  let runningSum = 0;
  const cmnd = new Float32Array(maxLag + 1);
  cmnd[0] = 1;
  for (let tau = minLag; tau <= maxLag; tau++) {
    runningSum += diff[tau];
    cmnd[tau] = runningSum > 0 ? (diff[tau] * (tau - minLag + 1)) / runningSum : 1;
  }

  let bestTau = -1;
  const threshold = 0.22;
  for (let tau = minLag + 1; tau < maxLag; tau++) {
    if (cmnd[tau] < threshold) {
      while (tau + 1 < maxLag && cmnd[tau + 1] < cmnd[tau]) {
        tau++;
      }
      bestTau = tau;
      break;
    }
  }

  if (bestTau === -1) {
    let minVal = Infinity;
    for (let tau = minLag + 1; tau < maxLag; tau++) {
      if (cmnd[tau] < minVal) {
        minVal = cmnd[tau];
        bestTau = tau;
      }
    }
    if (minVal > 0.42 || bestTau <= minLag) {
      return { hz: 0, confidence: 0 };
    }
  }

  // Parabolic interpolation around bestTau
  const s0 = cmnd[bestTau - 1];
  const s1 = cmnd[bestTau];
  const s2 = cmnd[bestTau + 1];
  const denom = 2 * (2 * s1 - s2 - s0);
  const shift = Math.abs(denom) > 1e-6 ? (s2 - s0) / denom : 0;
  const refinedTau = bestTau + clamp(shift, -0.5, 0.5);

  return {
    hz: sampleRate / refinedTau,
    confidence: clamp(1 - s1, 0, 1),
  };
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
    // Search narrow ±1.5 bin window around harmonic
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

function estimateBpm(flux: Float32Array, hopSec: number): number {
  if (flux.length < 24) return 110;
  const minBpm = 68;
  const maxBpm = 165;
  const minLag = Math.max(4, Math.floor(60 / (maxBpm * hopSec)));
  const maxLag = Math.min(Math.floor(flux.length / 2), Math.ceil(60 / (minBpm * hopSec)));

  let bestLag = Math.round(60 / (110 * hopSec));
  let bestCorr = -Infinity;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0;
    for (let i = 0; i < flux.length - lag; i++) {
      sum += flux[i] * flux[i + lag];
    }
    // Slight preference for typical 90–130 BPM musical pocket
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

/**
 * Separates a pitch contour (in semitones) into slow drift and fast vibrato/modulation
 * using a moving-average low-pass filter (~240ms window).
 */
function decomposePitchCurves(pitches: number[], center: number): { driftCurve: number[]; modCurve: number[] } {
  const n = pitches.length;
  const rel = pitches.map((p) => p - center);
  const win = Math.max(3, Math.min(9, Math.floor(n / 4)));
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

function yieldFrame(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Analyzes a real AudioBuffer into editable Melodyne NoteBlobs using either:
 * - YIN monophonic pitch + sibilance/ZCR segmentation (`melodic` / `universal`)
 * - Klapuri-style iterative harmonic salience subtraction (`polyphonic-sustain` / `polyphonic-decay` — DNA)
 * - Spectral-flux transient slicing (`percussive`)
 */
export async function analyzeAudioBuffer(
  buffer: AudioBuffer,
  algorithm: AlgorithmType,
  referenceHz = 440,
  onProgress?: (progress: number) => void
): Promise<AnalysisResult> {
  const sampleRate = buffer.sampleRate;
  const rawMono = getMonoChannel(buffer);
  // Cap analysis length to 45 seconds so large MP3s finish rapidly in browser
  const maxSamples = Math.min(rawMono.length, Math.floor(sampleRate * 45));
  const mono = rawMono.subarray(0, maxSamples);
  const durationSec = mono.length / sampleRate;

  const fftSize = algorithm.startsWith('polyphonic') ? 4096 : 2048;
  const hopSize = algorithm.startsWith('polyphonic') ? 1024 : 512;
  const hopSec = hopSize / sampleRate;
  const binHz = sampleRate / fftSize;
  const numFrames = Math.max(1, Math.floor((mono.length - fftSize) / hopSize));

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

  // For melodic mode
  const monoMidi = new Float32Array(numFrames);
  const monoConf = new Float32Array(numFrames);
  const frameHarmonics: number[][] = [];

  // For polyphonic DNA mode: track active pitch trajectories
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

  // Precompute candidate pitch grid in 0.25-semitone resolution for DNA salience
  const midiStep = 0.25;
  const midiGrid: number[] = [];
  const hzGrid: number[] = [];
  if (algorithm.startsWith('polyphonic')) {
    for (let m = MIN_MIDI; m <= MAX_MIDI; m += midiStep) {
      midiGrid.push(m);
      hzGrid.push(midiToHz(m, referenceHz));
    }
  }
  const residual = new Float32Array(fftSize >> 1);
  const salienceArr = new Float32Array(midiGrid.length);

  const highBinStart = Math.floor(3200 / binHz);
  const maxPolyVoices = 5;
  const maxGhostVoices = 2;

  for (let f = 0; f < numFrames; f++) {
    const offset = f * hopSize;
    let sumSq = 0;
    let zcr = 0;
    for (let i = 0; i < fftSize; i++) {
      const s = mono[offset + i];
      frameBuf[i] = s;
      sumSq += s * s;
      if (i > 0 && ((s >= 0 && frameBuf[i - 1] < 0) || (s < 0 && frameBuf[i - 1] >= 0))) {
        zcr++;
      }
    }
    const rms = Math.sqrt(sumSq / fftSize);
    rmsArr[f] = rms;
    if (rms > maxRms) maxRms = rms;

    computeMagnitudeSpectrum(frameBuf, window, real, imag, mag);

    // Spectral flux & high-frequency sibilance ratio
    let flux = 0;
    let totalE = 1e-9;
    let highE = 0;
    for (let b = 1; b < mag.length; b++) {
      const m = mag[b];
      const diff = m - prevMag[b];
      if (diff > 0) flux += diff;
      prevMag[b] = m;
      const e = m * m;
      totalE += e;
      if (b >= highBinStart) highE += e;
    }
    fluxArr[f] = flux;
    const hfRatio = highE / totalE;
    const zcrRate = zcr / fftSize;
    sibArr[f] = clamp((hfRatio * 2.4 + Math.max(0, zcrRate - 0.14) * 3.0) * (rms > 0.008 ? 1 : 0), 0, 1);

    if (algorithm === 'melodic' || algorithm === 'universal') {
      if (rms > 0.01) {
        const res = estimatePitchYin(frameBuf, sampleRate);
        monoMidi[f] = res.hz > 0 ? hzToMidi(res.hz, referenceHz) : 0;
        monoConf[f] = res.confidence;
        frameHarmonics[f] = res.hz > 0 ? extract16Harmonics(mag, res.hz, binHz) : new Array(16).fill(0);
      } else {
        monoMidi[f] = 0;
        monoConf[f] = 0;
        frameHarmonics[f] = [];
      }
    } else if (algorithm.startsWith('polyphonic')) {
      if (rms > 0.012) {
        residual.set(mag);
        const peaks: { midi: number; salience: number; harmonics: number[]; isGhost: boolean }[] = [];
        let firstPeakSalience = 0;

        for (let iter = 0; iter < maxPolyVoices + maxGhostVoices; iter++) {
          let bestIdx = -1;
          let bestSal = 0;
          for (let g = 0; g < hzGrid.length; g++) {
            const f0 = hzGrid[g];
            let sal = 0;
            // Weight fundamental + harmonics 2..6
            for (let h = 1; h <= 6; h++) {
              const fh = f0 * h;
              if (fh >= sampleRate * 0.42) break;
              const weight = h === 1 ? 1.0 : 0.78 / Math.pow(h, 0.72);
              sal += sampleSpectrumAtHz(residual, fh, binHz) * weight;
            }
            salienceArr[g] = sal;
            if (sal > bestSal) {
              bestSal = sal;
              bestIdx = g;
            }
          }

          if (bestIdx < 0 || bestSal < 0.008) break;
          if (iter === 0) firstPeakSalience = bestSal;
          const relSal = bestSal / Math.max(1e-6, firstPeakSalience);
          if (relSal < 0.17) break;

          const f0 = hzGrid[bestIdx];
          const midi = midiGrid[bestIdx];
          const harmonics = extract16Harmonics(mag, f0, binHz);

          // Avoid duplicate peaks within 0.65 semitone
          const tooClose = peaks.some((p) => Math.abs(p.midi - midi) < 0.65);
          if (!tooClose) {
            peaks.push({
              midi,
              salience: bestSal,
              harmonics,
              isGhost: iter >= maxPolyVoices || relSal < 0.28,
            });
          }

          // Subtract harmonic comb from residual spectrum (DNA source cancellation)
          for (let h = 1; h <= 10; h++) {
            const centerBin = (f0 * h) / binHz;
            if (centerBin >= residual.length - 2) break;
            const bw = Math.max(1.8, 1.2 + h * 0.25);
            const lo = Math.max(0, Math.floor(centerBin - bw * 2));
            const hi = Math.min(residual.length - 1, Math.ceil(centerBin + bw * 2));
            const peakAmp = sampleSpectrumAtHz(residual, f0 * h, binHz);
            for (let b = lo; b <= hi; b++) {
              const dist = (b - centerBin) / bw;
              const mask = Math.exp(-0.5 * dist * dist) * 0.88;
              residual[b] = Math.max(0, residual[b] - peakAmp * mask);
            }
          }
        }

        // Match peaks to ongoing DNA trajectories
        const usedTracks = new Set<PitchTrack>();
        const isReattack = algorithm === 'polyphonic-decay' && f > 2 && fluxArr[f] > fluxArr[f - 1] * 2.1 && fluxArr[f] > 0.35;

        for (const peak of peaks) {
          let matched: PitchTrack | null = null;
          let bestDist = 0.72;
          for (const tr of activeTracks) {
            if (usedTracks.has(tr)) continue;
            if (f - tr.lastFrame > 2) continue;
            const dist = Math.abs(tr.lastMidi - peak.midi);
            if (dist < bestDist && !(isReattack && peak.salience > tr.frames[tr.frames.length - 1].salience * 1.6)) {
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

      // Close stale tracks
      for (let i = activeTracks.length - 1; i >= 0; i--) {
        if (f - activeTracks[i].lastFrame > 2) {
          finishedTracks.push(activeTracks[i]);
          activeTracks.splice(i, 1);
        }
      }
    }

    if (f % 45 === 0) {
      onProgress?.(Math.min(0.92, f / numFrames));
      await yieldFrame();
    }
  }

  finishedTracks.push(...activeTracks);

  const notes: NoteBlob[] = [];
  const noiseFloor = maxRms * 0.065;

  if (algorithm === 'melodic' || algorithm === 'universal') {
    let segStart = -1;
    let segPitches: number[] = [];
    let segFrames: number[] = [];

    const flushSegment = () => {
      if (segFrames.length < 4) {
        segStart = -1;
        segPitches = [];
        segFrames = [];
        return;
      }
      const firstF = segFrames[0];
      const lastF = segFrames[segFrames.length - 1];
      const startSec = firstF * hopSec;
      const durSec = Math.max(0.08, (lastF - firstF + 1) * hopSec);

      const voiced = segPitches.filter((p) => p > 20 && p < 105);
      if (voiced.length === 0) {
        segStart = -1;
        segPitches = [];
        segFrames = [];
        return;
      }
      const sorted = [...voiced].sort((a, b) => a - b);
      const center = sorted[Math.floor(sorted.length / 2)];
      const filledPitches = segPitches.map((p) => (p > 20 ? p : center));
      const { driftCurve, modCurve } = decomposePitchCurves(filledPitches, center);

      const rawEnv = segFrames.map((fi) => rmsArr[fi]);
      const peakRms = Math.max(1e-6, ...rawEnv);
      const env = resampleArray(rawEnv.map((v) => clamp(v / peakRms, 0.05, 1)), 36);
      const sib = resampleArray(segFrames.map((fi) => sibArr[fi]), 36);

      // Average harmonics across voiced frames
      const avgH = new Array<number>(16).fill(0);
      let hCount = 0;
      for (const fi of segFrames) {
        const fh = frameHarmonics[fi];
        if (fh && fh.length === 16) {
          for (let k = 0; k < 16; k++) avgH[k] += fh[k];
          hCount++;
        }
      }
      const harmonics = hCount > 0 ? avgH.map((v) => v / hCount) : [1, 0.5, 0.3, 0.15, ...new Array(12).fill(0.02)];
      const hMax = Math.max(1e-4, ...harmonics);

      const prev = notes[notes.length - 1];
      const isConnected = prev && startSec - (prev.startSec + prev.durationSec) < 0.08;

      notes.push({
        id: nextNoteId('mel'),
        origStartSec: startSec,
        origDurationSec: durSec,
        startSec,
        durationSec: durSec,
        origPitch: center,
        pitchShift: 0,
        envelope: env,
        waveDetail: buildWaveDetail(env, startSec * 13),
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
        energy: clamp(peakRms / maxRms, 0.15, 1),
        harmonics: harmonics.map((v) => v / hMax),
        harmonicEq: defaultHarmonicEq(),
        timbre: 'analyzed',
        voiceIndex: 1,
        linkedPrevId: isConnected ? prev.id : null,
        separationStyle: 'soft',
        muted: false,
        isGhost: false,
        confidence: 0.9,
      });

      segStart = -1;
      segPitches = [];
      segFrames = [];
    };

    for (let f = 0; f < numFrames; f++) {
      const loud = rmsArr[f] > noiseFloor;
      const p = monoMidi[f];
      if (!loud) {
        if (segStart !== -1) flushSegment();
        continue;
      }
      if (segStart === -1) {
        segStart = f;
        segFrames = [f];
        segPitches = [p];
      } else {
        // Check if pitch jumped by >= 0.85 semitone from recent median
        const recent = segPitches.slice(-4).filter((v) => v > 20);
        const recentAvg = recent.length > 0 ? recent.reduce((s, v) => s + v, 0) / recent.length : 0;
        const pitchJump = p > 20 && recentAvg > 20 && Math.abs(p - recentAvg) > 0.88 && monoConf[f] > 0.72;
        const strongOnset = f > segStart + 4 && fluxArr[f] > fluxArr[f - 1] * 2.8 && fluxArr[f] > 0.65 && rmsArr[f] > rmsArr[f - 1] * 1.35;
        if (pitchJump || strongOnset) {
          flushSegment();
          segStart = f;
          segFrames = [f];
          segPitches = [p];
        } else {
          segFrames.push(f);
          segPitches.push(p);
        }
      }
    }
    flushSegment();
  } else if (algorithm.startsWith('polyphonic')) {
    const maxTrackSal = Math.max(1e-5, ...finishedTracks.map((t) => t.peakSalience));
    for (const tr of finishedTracks) {
      if (tr.frames.length < 3) continue;
      const startF = tr.frames[0].frame;
      const endF = tr.frames[tr.frames.length - 1].frame;
      const startSec = startF * hopSec;
      const durSec = Math.max(0.1, (endF - startF + 1) * hopSec);
      const pitches = tr.frames.map((tf) => tf.midi);
      const sorted = [...pitches].sort((a, b) => a - b);
      const center = sorted[Math.floor(sorted.length / 2)];
      const { driftCurve, modCurve } = decomposePitchCurves(pitches, center);

      const rawEnv = tr.frames.map((tf) => tf.salience);
      const peak = Math.max(1e-6, ...rawEnv);
      const env = resampleArray(rawEnv.map((v) => clamp(v / peak, 0.08, 1)), 32);
      const sib = resampleArray(tr.frames.map((tf) => sibArr[tf.frame] * 0.45), 32);

      const avgH = new Array<number>(16).fill(0);
      for (const tf of tr.frames) {
        for (let k = 0; k < 16; k++) avgH[k] += tf.harmonics[k];
      }
      const hMax = Math.max(1e-4, ...avgH);
      const conf = clamp(tr.peakSalience / maxTrackSal, 0.05, 1);
      const ghostVotes = tr.frames.filter((tf) => tf.isGhostCandidate).length;
      const isGhost = conf < 0.24 || ghostVotes > tr.frames.length * 0.65;

      notes.push({
        id: tr.id,
        origStartSec: startSec,
        origDurationSec: durSec,
        startSec,
        durationSec: durSec,
        origPitch: center,
        pitchShift: 0,
        envelope: env,
        waveDetail: buildWaveDetail(env, startSec * 9 + center),
        sibilanceMask: sib,
        driftCurve,
        modCurve,
        driftScale: 1,
        modulationScale: 1,
        formantCents: 0,
        gainDb: 0,
        sibilanceGainDb: 0,
        fadeIn: 0.01,
        fadeOut: 0.04,
        attackSpeed: 1,
        energy: clamp(Math.pow(conf, 0.65), 0.14, 1),
        harmonics: avgH.map((v) => v / hMax),
        harmonicEq: defaultHarmonicEq(),
        timbre: algorithm === 'polyphonic-sustain' ? 'choir' : 'piano',
        voiceIndex: 1,
        linkedPrevId: null,
        separationStyle: 'hard',
        muted: false,
        isGhost,
        confidence: conf,
      });
    }

    // Sort by start time and assign voice indices (1..6) for simultaneous blobs
    notes.sort((a, b) => a.startSec - b.startSec || a.origPitch - b.origPitch);
    for (let i = 0; i < notes.length; i++) {
      let rank = 1;
      for (let j = 0; j < i; j++) {
        if (!notes[j].isGhost && notes[j].startSec + notes[j].durationSec > notes[i].startSec + 0.05) {
          rank++;
        }
      }
      notes[i].voiceIndex = Math.min(6, rank);
    }

    // Cap extreme density so UI stays crisp
    if (notes.length > 260) {
      notes.sort((a, b) => b.confidence - a.confidence);
      notes.length = 260;
      notes.sort((a, b) => a.startSec - b.startSec);
    }
  } else {
    // Percussive onset slicing placed on neutral center row C4 (60)
    const meanFlux = fluxArr.reduce((s, v) => s + v, 0) / fluxArr.length;
    const onsets: number[] = [];
    for (let f = 2; f < numFrames - 1; f++) {
      if (
        rmsArr[f] > noiseFloor * 1.4 &&
        fluxArr[f] > meanFlux * 2.1 &&
        fluxArr[f] > fluxArr[f - 1] &&
        fluxArr[f] >= fluxArr[f + 1]
      ) {
        if (onsets.length === 0 || (f - onsets[onsets.length - 1]) * hopSec > 0.09) {
          onsets.push(f);
        }
      }
    }
    for (let i = 0; i < onsets.length; i++) {
      const f0 = onsets[i];
      const f1 = i + 1 < onsets.length ? Math.min(onsets[i + 1], f0 + Math.ceil(0.6 / hopSec)) : Math.min(numFrames - 1, f0 + Math.ceil(0.6 / hopSec));
      const startSec = f0 * hopSec;
      const durSec = Math.max(0.08, (f1 - f0) * hopSec);
      const sliceRms = Array.from(rmsArr.subarray(f0, f1 + 1));
      const peak = Math.max(1e-5, ...sliceRms);
      const env = resampleArray(sliceRms.map((v) => clamp(v / peak, 0.04, 1)), 28);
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
        waveDetail: buildWaveDetail(env, i * 3.1),
        sibilanceMask: sib,
        driftCurve: new Array(28).fill(0),
        modCurve: new Array(28).fill(0),
        driftScale: 1,
        modulationScale: 1,
        formantCents: 0,
        gainDb: 0,
        sibilanceGainDb: 0,
        fadeIn: 0,
        fadeOut: 0.02,
        attackSpeed: 1,
        energy: clamp(peak / maxRms, 0.18, 1),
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
  };
}
