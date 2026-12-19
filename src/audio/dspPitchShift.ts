import type { AlgorithmType, InstrumentProfile, NoteBlob, ProjectState } from '../types/melodyne';
import { createHannWindow, fftInPlace, ifftInPlace } from './fft';
import { resolveEffectiveProfile } from './instrumentProfiles';
import { dbToGain, midiToHz } from './musicTheory';
import { clamp, evaluateNotePitch, lerp, sampleArrayLinear } from './noteUtils';

export const SPLICE_XFADE_SEC = 0.016;

export interface PcmAudioLike {
  readonly sampleRate: number;
  readonly length: number;
  readonly numberOfChannels: number;
  getChannelData(channel: number): Float32Array;
}

/**
 * Evaluates the original (unedited) MIDI pitch at normalized time u in [0..1].
 */
export function evaluateOriginalPitch(note: NoteBlob, u: number): number {
  const drift = sampleArrayLinear(note.driftCurve, u);
  const mod = sampleArrayLinear(note.modCurve, u);
  return note.origPitch + drift + mod;
}

/**
 * Evaluates instantaneous pitch delta (edited - original) in semitones at u in [0..1].
 */
export function evaluatePitchDelta(note: NoteBlob, u: number): number {
  return evaluateNotePitch(note, u) - evaluateOriginalPitch(note, u);
}

/**
 * Evaluates ONLY the user-applied envelope edits (fadeIn, fadeOut, attackSpeed),
 * without re-applying the audio's own natural amplitude envelope.
 */
function evaluateEditEnvelopeMul(note: NoteBlob, u: number): number {
  const cu = clamp(u, 0, 1);
  let mul = 1;
  if (Math.abs(note.attackSpeed - 1) > 0.02 && cu < 0.18) {
    const t = Math.max(0.0001, cu / 0.18);
    mul *= Math.pow(t, 1 / Math.max(0.2, note.attackSpeed)) / Math.pow(t, 0.35);
    mul = clamp(mul, 0, 1.8);
  }
  if (note.fadeIn > 0.002 && cu < note.fadeIn) {
    const t = cu / note.fadeIn;
    mul *= 0.5 - 0.5 * Math.cos(t * Math.PI);
  }
  if (note.fadeOut > 0.002 && cu > 1 - note.fadeOut) {
    const t = (1 - cu) / note.fadeOut;
    mul *= 0.5 - 0.5 * Math.cos(t * Math.PI);
  }
  return mul;
}

function hasHarmonicEqEdits(note: NoteBlob, globalHarmonicEq: number[]): boolean {
  for (let i = 0; i < 16; i++) {
    if (Math.abs((note.harmonicEq[i] ?? 1) - 1) > 0.02) return true;
    if (Math.abs((globalHarmonicEq[i] ?? 1) - 1) > 0.02) return true;
  }
  return false;
}

/**
 * Returns true if the note has any user edit relative to the raw original recording.
 * Unedited notes are left 100% untouched in playback & export (bit-transparent).
 */
export function isNoteEdited(note: NoteBlob, globalHarmonicEq: number[]): boolean {
  if (note.isGhost) return false;
  if (note.muted) return true;
  if (Math.abs(note.pitchShift) > 0.008) return true;
  if (Math.abs(note.driftScale - 1) > 0.015) return true;
  if (Math.abs(note.modulationScale - 1) > 0.015) return true;
  if (Math.abs(note.formantCents) > 1.5) return true;
  if (Math.abs(note.startSec - note.origStartSec) > 0.002) return true;
  if (Math.abs(note.durationSec - note.origDurationSec) > 0.002) return true;
  if (Math.abs(note.gainDb) > 0.05) return true;
  if (Math.abs(note.sibilanceGainDb) > 0.1) return true;
  if (note.fadeIn > 0.002 || note.fadeOut > 0.002) return true;
  if (Math.abs(note.attackSpeed - 1) > 0.02) return true;
  if (hasHarmonicEqEdits(note, globalHarmonicEq)) return true;
  return false;
}

export function getNoteEditKey(
  note: NoteBlob,
  globalHarmonicEq: number[],
  algorithm: AlgorithmType,
  referenceHz: number,
  instrumentProfile: InstrumentProfile = 'auto'
): string {
  const nEq = note.harmonicEq.map((v) => v.toFixed(2)).join(',');
  const gEq = globalHarmonicEq.map((v) => v.toFixed(2)).join(',');
  return [
    algorithm,
    instrumentProfile,
    referenceHz.toFixed(1),
    note.id,
    note.origStartSec.toFixed(4),
    note.origDurationSec.toFixed(4),
    note.startSec.toFixed(4),
    note.durationSec.toFixed(4),
    note.origPitch.toFixed(3),
    note.pitchShift.toFixed(4),
    note.driftScale.toFixed(3),
    note.modulationScale.toFixed(3),
    note.formantCents.toFixed(1),
    note.gainDb.toFixed(2),
    note.sibilanceGainDb.toFixed(2),
    note.fadeIn.toFixed(3),
    note.fadeOut.toFixed(3),
    note.attackSpeed.toFixed(3),
    note.muted ? '1' : '0',
    nEq,
    gEq,
  ].join('|');
}

/**
 * Merges sorted [start, end] intervals that touch or fall within `minGap`.
 */
export function mergeIntervals(raw: [number, number][], minGap: number): [number, number][] {
  if (raw.length === 0) return [];
  const sorted = [...raw].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [[sorted[0][0], sorted[0][1]]];
  for (let i = 1; i < sorted.length; i++) {
    const last = merged[merged.length - 1];
    if (sorted[i][0] <= last[1] + minGap) {
      last[1] = Math.max(last[1], sorted[i][1]);
    } else {
      merged.push([sorted[i][0], sorted[i][1]]);
    }
  }
  return merged;
}

export interface PolyClusterDef {
  key: string;
  startSec: number;
  endSec: number;
  notes: NoteBlob[];
}

export function buildPolyClusters(
  editedNotes: NoteBlob[],
  globalHarmonicEq: number[],
  algorithm: AlgorithmType,
  referenceHz: number,
  instrumentProfile: InstrumentProfile = 'auto'
): PolyClusterDef[] {
  if (editedNotes.length === 0) return [];
  const sorted = [...editedNotes].sort((a, b) => a.origStartSec - b.origStartSec);
  const clusters: { startSec: number; endSec: number; notes: NoteBlob[] }[] = [];

  for (const n of sorted) {
    const nStart = n.origStartSec;
    const nEnd = n.origStartSec + n.origDurationSec;
    const last = clusters[clusters.length - 1];
    if (last && nStart <= last.endSec + 0.08) {
      last.endSec = Math.max(last.endSec, nEnd);
      last.notes.push(n);
    } else {
      clusters.push({ startSec: nStart, endSec: nEnd, notes: [n] });
    }
  }

  return clusters.map((c) => ({
    ...c,
    key: c.notes.map((n) => getNoteEditKey(n, globalHarmonicEq, algorithm, referenceHz, instrumentProfile)).join('##'),
  }));
}

function readLinear(arr: Float32Array, pos: number): number {
  const i = Math.floor(pos);
  if (i < 0) return arr[0] ?? 0;
  if (i >= arr.length - 1) return arr[arr.length - 1] ?? 0;
  const f = pos - i;
  return arr[i] + (arr[i + 1] - arr[i]) * f;
}

function wrapPhase(p: number): number {
  const twoPi = Math.PI * 2;
  let r = (p + Math.PI) % twoPi;
  if (r < 0) r += twoPi;
  return r - Math.PI;
}

/**
 * Parabolic sub-bin interpolation around a spectral magnitude peak `pk`
 * returning refined fractional bin offset in [-0.5, +0.5].
 */
function parabolicBinOffset(mag: Float32Array, pk: number, maxBin: number): number {
  if (pk <= 0 || pk >= maxBin) return 0;
  const a = mag[pk - 1];
  const b = mag[pk];
  const c = mag[pk + 1];
  const denom = a - 2 * b + c;
  if (Math.abs(denom) < 1e-12) return 0;
  return clamp((0.5 * (a - c)) / denom, -0.5, 0.5);
}

/**
 * Smoothly matches processed slice RMS back toward the source slice RMS so heavy
 * pitch shifts or formant edits do not dip or swell against neighboring original notes.
 */
function matchSliceRms(
  inChannels: Float32Array[],
  inOffset: number,
  inLen: number,
  outChannels: Float32Array[],
  outOffset: number,
  outLen: number,
  minGain = 0.72,
  maxGain = 1.42
): void {
  const numCh = Math.min(inChannels.length, outChannels.length);
  if (numCh === 0 || inLen < 64 || outLen < 64) return;
  let inSum = 0;
  let outSum = 0;
  let inCount = 0;
  let outCount = 0;
  const inStep = Math.max(1, Math.floor(inLen / 2048));
  const outStep = Math.max(1, Math.floor(outLen / 2048));

  for (let c = 0; c < numCh; c++) {
    const ic = inChannels[c];
    const iEnd = Math.min(ic.length, inOffset + inLen);
    for (let i = Math.max(0, inOffset); i < iEnd; i += inStep) {
      inSum += ic[i] * ic[i];
      inCount++;
    }
    const oc = outChannels[c];
    const oEnd = Math.min(oc.length, outOffset + outLen);
    for (let i = Math.max(0, outOffset); i < oEnd; i += outStep) {
      outSum += oc[i] * oc[i];
      outCount++;
    }
  }
  if (inCount === 0 || outCount === 0) return;
  const inRms = Math.sqrt(inSum / inCount);
  const outRms = Math.sqrt(outSum / outCount);
  if (inRms < 1e-4 || outRms < 1e-4) return;
  const rawGain = clamp(inRms / outRms, minGain, maxGain);
  // Apply gentle damping (75%) so natural dynamic character stays intact
  const gain = lerp(1, rawGain, 0.75);
  if (Math.abs(gain - 1) < 0.03) return;
  for (let c = 0; c < outChannels.length; c++) {
    const oc = outChannels[c];
    for (let i = 0; i < oc.length; i++) {
      oc[i] *= gain;
    }
  }
}

/**
 * Extracts padded stereo/mono channels from a PCM audio buffer plus a mono sum for analysis.
 */
function extractPaddedSlice(
  original: PcmAudioLike,
  origStartSec: number,
  origDurSec: number,
  padSec: number
): { channels: Float32Array[]; mono: Float32Array; padSamples: number; origLen: number; srcStartIdx: number } {
  const sr = original.sampleRate;
  const numCh = Math.min(2, original.numberOfChannels);
  const padSamples = Math.round(padSec * sr);
  const origLen = Math.max(64, Math.round(origDurSec * sr));
  const totalLen = origLen + padSamples * 2;
  const srcStartIdx = Math.round(origStartSec * sr) - padSamples;

  const channels: Float32Array[] = [];
  const mono = new Float32Array(totalLen);

  for (let c = 0; c < numCh; c++) {
    const src = original.getChannelData(c);
    const dst = new Float32Array(totalLen);
    for (let i = 0; i < totalLen; i++) {
      const si = srcStartIdx + i;
      const v = si >= 0 && si < src.length ? src[si] : 0;
      dst[i] = v;
      mono[i] += v / numCh;
    }
    channels.push(dst);
  }
  return { channels, mono, padSamples, origLen, srcStartIdx };
}

/**
 * Zero-phase one-pole lowpass copy used strictly to locate smooth glottal pitch marks.
 */
function lowpassForPitchMarks(mono: Float32Array, sr: number, cutoffHz: number): Float32Array {
  const out = new Float32Array(mono.length);
  const a = Math.exp((-2 * Math.PI * clamp(cutoffHz, 120, 2600)) / sr);
  let y = 0;
  for (let i = 0; i < mono.length; i++) {
    y = (1 - a) * mono[i] + a * y;
    out[i] = y;
  }
  // Backward pass for zero phase lag
  y = 0;
  for (let i = mono.length - 1; i >= 0; i--) {
    y = (1 - a) * out[i] + a * y;
    out[i] = y;
  }
  return out;
}

/**
 * Formant-preserving TD-PSOLA for voiced monophonic audio (vocals, sax, bass, flute, solo strings/guitar).
 * Uses sub-sample parabolic pitch-mark refinement and a legato boundary phase anchor so splices
 * remain phase-coherent with the surrounding original waveform.
 */
function tdPsolaShift(
  channels: Float32Array[],
  mono: Float32Array,
  padSamples: number,
  origLen: number,
  outLen: number,
  xfadeSamples: number,
  sr: number,
  note: NoteBlob,
  referenceHz: number,
  minHz = 28,
  maxHz = 2100,
  useSibilanceProtection = true
): Float32Array[] {
  const numCh = channels.length;
  const totalOut = outLen + xfadeSamples * 2;
  const outChannels = channels.map(() => new Float32Array(totalOut));
  const norm = new Float32Array(totalOut);

  const safeMinHz = clamp(minHz, 26, 120);
  const safeMaxHz = clamp(maxHz, 400, 2600);
  const centerHz = clamp(midiToHz(note.origPitch, referenceHz), safeMinHz, safeMaxHz);
  const lp = lowpassForPitchMarks(mono, sr, Math.min(2600, centerHz * 2.6));

  const periodAtU = (u: number) => {
    const hz = clamp(midiToHz(evaluateOriginalPitch(note, u), referenceHz), safeMinHz, safeMaxHz);
    return clamp(sr / hz, sr / safeMaxHz, sr / safeMinHz);
  };

  // Detect pitch marks anchored to strongest positive/negative polarity
  let posPeak = 0;
  let negPeak = 0;
  for (let i = 0; i < lp.length; i++) {
    if (lp[i] > posPeak) posPeak = lp[i];
    if (-lp[i] > negPeak) negPeak = -lp[i];
  }
  const sign = negPeak > posPeak * 1.15 ? -1 : 1;

  const refinePeak = (idx: number): number => {
    if (idx <= 0 || idx >= lp.length - 1) return idx;
    const a = lp[idx - 1] * sign;
    const b = lp[idx] * sign;
    const c = lp[idx + 1] * sign;
    const denom = a - 2 * b + c;
    if (denom >= -1e-12) return idx;
    return idx + clamp((0.5 * (a - c)) / denom, -0.5, 0.5);
  };

  const marks: number[] = [];
  const markPeriods: number[] = [];

  const t0Init = periodAtU(0);
  let bestStart = 0;
  let bestVal = -Infinity;
  const initLimit = Math.min(lp.length - 2, Math.round(t0Init * 1.2));
  for (let i = 1; i <= initLimit; i++) {
    const v = lp[i] * sign;
    if (v > bestVal) {
      bestVal = v;
      bestStart = i;
    }
  }

  let cur = refinePeak(bestStart);
  while (cur < mono.length - 4) {
    const u = clamp((cur - padSamples) / origLen, 0, 1);
    const t0 = periodAtU(u);
    marks.push(cur);
    markPeriods.push(t0);

    const nominalNext = cur + t0;
    const rad = Math.max(4, Math.round(t0 * 0.3));
    const lo = Math.max(Math.ceil(cur + t0 * 0.55), Math.floor(nominalNext - rad));
    const hi = Math.min(mono.length - 2, Math.ceil(nominalNext + rad));
    if (lo >= hi) break;

    let pick = Math.round(nominalNext);
    let pickVal = -Infinity;
    for (let i = lo; i <= hi; i++) {
      const v = lp[i] * sign;
      if (v > pickVal) {
        pickVal = v;
        pick = i;
      }
    }
    const refined = refinePeak(pick);
    cur = Math.max(cur + 12, refined);
  }

  if (marks.length < 3) {
    return wsolaPitchTimeShift(channels, mono, padSamples, origLen, outLen, xfadeSamples, sr, note, 0.032);
  }

  // Legato boundary phase anchor: align synthesis grid to the pitch mark closest to `padSamples`
  let anchorMark = marks[0];
  let bestAnchorDist = Math.abs(anchorMark - padSamples);
  for (let i = 1; i < marks.length; i++) {
    const d = Math.abs(marks[i] - padSamples);
    if (d < bestAnchorDist) {
      bestAnchorDist = d;
      anchorMark = marks[i];
    } else if (marks[i] > padSamples) {
      break;
    }
  }
  const anchorOffset = (((anchorMark - padSamples) % t0Init) + t0Init) % t0Init;
  let synPos = xfadeSamples - Math.floor(xfadeSamples / t0Init) * t0Init + anchorOffset;
  if (synPos > t0Init) synPos -= t0Init;

  const formantRatioBase = Math.pow(2, clamp(note.formantCents, -1200, 1200) / 1200);
  const stretchRatio = origLen / outLen;
  const attackGuardU = clamp((0.018 * sr) / Math.max(1, outLen), 0, 0.22);
  let markIdx = 0;

  while (synPos < totalOut) {
    const u = clamp((synPos - xfadeSamples) / outLen, 0, 1);
    const targetSrc = padSamples + (synPos - xfadeSamples) * stretchRatio;

    while (markIdx + 1 < marks.length && marks[markIdx + 1] <= targetSrc) {
      markIdx++;
    }
    let m = markIdx;
    if (m + 1 < marks.length && Math.abs(marks[m + 1] - targetSrc) < Math.abs(marks[m] - targetSrc)) {
      m++;
    }

    const markPos = marks[m];
    const t0 = markPeriods[m];
    const sib = useSibilanceProtection ? sampleArrayLinear(note.sibilanceMask, u) : 0;
    const isUnvoiced = useSibilanceProtection && sib > 0.56;
    const pitchBlend = useSibilanceProtection ? (isUnvoiced ? 0 : clamp(1 - (sib - 0.36) * 4.5, 0, 1)) : 1;
    const deltaSemi = evaluatePitchDelta(note, u) * pitchBlend;
    const pitchRatio = Math.pow(2, clamp(deltaSemi, -24, 24) / 12);
    const formantRatio = isUnvoiced ? 1 : lerp(1, formantRatioBase, pitchBlend);
    // Attack-transient guard: keep initial consonant/hammer/pick onset un-duplicated on downward shifts
    const inAttackGuard = useSibilanceProtection && u < attackGuardU && pitchRatio < 1;
    const effectivePitchRatio = inAttackGuard ? lerp(1, pitchRatio, clamp(u / Math.max(1e-4, attackGuardU), 0, 1)) : pitchRatio;

    const halfWin = Math.max(16, Math.round(t0));
    const invHalf = Math.PI / halfWin;
    const synCenter = Math.round(synPos);
    const fracShift = synPos - synCenter;

    for (let k = -halfWin; k <= halfWin; k++) {
      const oi = synCenter + k;
      if (oi < 0 || oi >= totalOut) continue;
      const w = 0.5 * (1 + Math.cos(k * invHalf));
      const si = markPos + (k - fracShift) * formantRatio;
      for (let c = 0; c < numCh; c++) {
        outChannels[c][oi] += readLinear(channels[c], si) * w;
      }
      norm[oi] += w;
    }

    const synStep = clamp(t0 / effectivePitchRatio, sr / (safeMaxHz * 1.25), sr / Math.max(22, safeMinHz * 0.78));
    synPos += synStep;
  }

  for (let i = 0; i < totalOut; i++) {
    const inv = 1 / Math.max(0.18, norm[i]);
    for (let c = 0; c < numCh; c++) {
      outChannels[c][i] *= inv;
    }
  }

  return outChannels;
}

/**
 * Cepstral (liftered) spectral-envelope formant-preserving phase vocoder with identity phase-locking.
 * Used for large melodic vocal pitch shifts (> 3.5 st) or strong formant edits (|formantCents| > 250)
 * where TD-PSOLA grain repetition starts sounding buzzy.
 */
function cepstralFormantPvShift(
  channels: Float32Array[],
  padSamples: number,
  origLen: number,
  outLen: number,
  xfadeSamples: number,
  sr: number,
  note: NoteBlob,
  referenceHz: number,
  minHz = 28,
  maxHz = 2400,
  useSibilanceProtection = true,
  isVocalEnvelope = true
): Float32Array[] {
  const numCh = channels.length;
  const totalOut = outLen + xfadeSamples * 2;
  const outChannels = channels.map(() => new Float32Array(totalOut));

  const fftSize = sr >= 40000 ? 2048 : 1024;
  const half = fftSize >> 1;
  const hop = fftSize >> 3;
  const win = createHannWindow(fftSize);

  const real = new Float32Array(fftSize);
  const imag = new Float32Array(fftSize);
  const cepR = new Float32Array(fftSize);
  const cepI = new Float32Array(fftSize);
  const outR = new Float32Array(fftSize);
  const outI = new Float32Array(fftSize);
  const mag = new Float32Array(half + 1);
  const phase = new Float32Array(half + 1);
  const env = new Float32Array(half + 1);
  const peaks = new Int32Array(half + 1);
  const peakSynPhase = new Float32Array(half + 1);
  const formantRatioBase = Math.pow(2, clamp(note.formantCents, -1200, 1200) / 1200);
  const stretchRatio = origLen / outLen;

  for (let c = 0; c < numCh; c++) {
    const src = channels[c];
    const out = outChannels[c];
    const norm = new Float32Array(totalOut);
    const prevPhase = new Float32Array(half + 1);
    const prevSynPhase = new Float32Array(half + 1);
    const nextSynPhase = new Float32Array(half + 1);
    let firstFrame = true;
    let prevOrigCenter = 0;

    for (let pos = -fftSize + hop; pos < totalOut; pos += hop) {
      const synCenter = pos + half;
      const origCenter = padSamples + (synCenter - xfadeSamples) * stretchRatio;
      const anaHop = firstFrame ? hop * stretchRatio : Math.max(1e-3, origCenter - prevOrigCenter);
      prevOrigCenter = origCenter;

      for (let i = 0; i < fftSize; i++) {
        real[i] = readLinear(src, origCenter - half + i) * win[i];
        imag[i] = 0;
      }

      fftInPlace(real, imag);

      for (let b = 0; b <= half; b++) {
        const r = real[b];
        const im = imag[b];
        const m = Math.hypot(r, im);
        mag[b] = m;
        phase[b] = Math.atan2(im, r);
        const lm = Math.log(Math.max(1e-7, m));
        cepR[b] = lm;
        if (b > 0 && b < half) cepR[fftSize - b] = lm;
      }

      if (firstFrame) {
        prevPhase.set(phase);
        prevSynPhase.set(phase);
      }

      const u = clamp((synCenter - xfadeSamples) / outLen, 0, 1);
      const sib = useSibilanceProtection ? sampleArrayLinear(note.sibilanceMask, u) : 0;
      const isUnvoiced = useSibilanceProtection && sib > 0.56;
      const pitchBlend = useSibilanceProtection ? (isUnvoiced ? 0 : clamp(1 - (sib - 0.36) * 4.5, 0, 1)) : 1;
      const deltaSemi = evaluatePitchDelta(note, u) * pitchBlend;
      const ratio = Math.pow(2, clamp(deltaSemi, -24, 24) / 12);
      const formantRatio = isUnvoiced ? 1 : lerp(1, formantRatioBase, pitchBlend);
      const applyEnvelope = !isUnvoiced && (isVocalEnvelope || Math.abs(note.formantCents) > 5);

      outR.fill(0);
      outI.fill(0);

      if (isUnvoiced && Math.abs(stretchRatio - 1) < 0.015) {
        for (let b = 0; b <= half; b++) {
          outR[b] = real[b];
          outI[b] = imag[b];
        }
        nextSynPhase.set(phase);
      } else {
        if (applyEnvelope) {
          // Real cepstrum low-quefrency lifter for smooth spectral envelope
          cepI.fill(0);
          ifftInPlace(cepR, cepI);
          const origF0 = clamp(midiToHz(evaluateOriginalPitch(note, u), referenceHz), minHz, maxHz);
          const qCut = clamp(Math.round(sr / (origF0 * (isVocalEnvelope ? 1.45 : 1.75))), 14, 140);
          const taperLo = Math.max(2, qCut - 4);
          const taperHi = Math.min(half, qCut + 4);
          const taperSpan = Math.max(1, taperHi - taperLo);
          for (let q = 1; q <= half; q++) {
            let wl = 1;
            if (q > taperHi) wl = 0;
            else if (q >= taperLo) wl = 0.5 * (1 + Math.cos(((q - taperLo) / taperSpan) * Math.PI));
            cepR[q] *= wl;
            if (q < half) cepR[fftSize - q] *= wl;
          }
          cepI.fill(0);
          fftInPlace(cepR, cepI);
          for (let b = 0; b <= half; b++) {
            env[b] = Math.exp(clamp(cepR[b], -18, 12));
          }
        }

        // Locate spectral peaks and propagate synthesis phase with identity phase-locking
        let numPeaks = 0;
        for (let b = 1; b < half; b++) {
          if (mag[b] >= mag[b - 1] && mag[b] >= mag[b + 1]) {
            peaks[numPeaks++] = b;
            if (firstFrame) {
              peakSynPhase[b] = phase[b];
            } else {
              const subOff = parabolicBinOffset(mag, b, half);
              const refOmega = (2 * Math.PI * (b + subOff)) / fftSize;
              const expected = refOmega * anaHop;
              const dPhase = wrapPhase(phase[b] - prevPhase[b] - expected);
              const instFreq = (expected + dPhase) / anaHop;
              peakSynPhase[b] = wrapPhase(prevSynPhase[b] + instFreq * hop * ratio);
            }
          }
        }
        if (numPeaks === 0) {
          peaks[numPeaks++] = 1;
          peakSynPhase[1] = phase[1];
        }

        let pIdx = 0;
        for (let b = 1; b < half; b++) {
          while (pIdx + 1 < numPeaks && peaks[pIdx + 1] <= b) {
            pIdx++;
          }
          let pk = peaks[pIdx];
          if (pIdx + 1 < numPeaks && peaks[pIdx + 1] - b < b - pk) {
            pk = peaks[pIdx + 1];
          }
          const lockedPhase = wrapPhase(peakSynPhase[pk] + (phase[b] - phase[pk]));
          nextSynPhase[b] = lockedPhase;

          const tb = Math.round(pk * ratio) + (b - pk);
          if (tb >= 1 && tb < half) {
            const envIdx = clamp(Math.round(tb / formantRatio), 0, half);
            const envGain = !applyEnvelope ? 1 : clamp(env[envIdx] / Math.max(1e-6, env[b]), 0.15, 6.0);
            const amp = mag[b] * envGain;
            outR[tb] += amp * Math.cos(lockedPhase);
            outI[tb] += amp * Math.sin(lockedPhase);
          }
        }
      }

      // Hermitian symmetry
      for (let b = 1; b < half; b++) {
        outR[fftSize - b] = outR[b];
        outI[fftSize - b] = -outI[b];
      }

      ifftInPlace(outR, outI);

      for (let i = 0; i < fftSize; i++) {
        const oi = pos + i;
        if (oi < 0 || oi >= totalOut) continue;
        const w = win[i];
        out[oi] += outR[i] * w;
        norm[oi] += w * w;
      }

      prevPhase.set(phase);
      prevSynPhase.set(nextSynPhase);
      firstFrame = false;
    }

    for (let i = 0; i < totalOut; i++) {
      out[i] /= Math.max(1e-4, norm[i]);
    }
  }

  return outChannels;
}

/**
 * Phase-locked WSOLA resampling pitch/time shifter.
 * Clean and crisp for universal material, percussion, unvoiced consonants, and broad instruments.
 */
function wsolaPitchTimeShift(
  channels: Float32Array[],
  mono: Float32Array,
  padSamples: number,
  origLen: number,
  outLen: number,
  xfadeSamples: number,
  sr: number,
  note: NoteBlob,
  winSec = 0.036,
  useSibilanceProtection = false
): Float32Array[] {
  const numCh = channels.length;
  const totalOut = outLen + xfadeSamples * 2;
  const outChannels = channels.map(() => new Float32Array(totalOut));
  const outMono = new Float32Array(totalOut);
  const norm = new Float32Array(totalOut);

  let winLen = Math.max(256, Math.round(winSec * sr));
  if (winLen % 2 === 1) winLen++;
  const halfWin = winLen >> 1;
  const synHop = halfWin;
  const hann = createHannWindow(winLen);
  const searchRad = Math.min(halfWin - 8, Math.round(sr * 0.011));
  const corrStep = Math.max(2, Math.floor(halfWin / 96));
  const stretchRatio = origLen / outLen;

  let firstFrame = true;
  for (let synStart = -halfWin; synStart < totalOut; synStart += synHop) {
    const synCenter = synStart + halfWin;
    const u = clamp((synCenter - xfadeSamples) / outLen, 0, 1);
    const sib = useSibilanceProtection ? sampleArrayLinear(note.sibilanceMask, u) : 0;
    const pitchBlend = useSibilanceProtection ? clamp(1 - (sib - 0.4) * 3.0, 0, 1) : 1;
    const deltaSemi = evaluatePitchDelta(note, u) * pitchBlend;
    const r = Math.pow(2, clamp(deltaSemi, -24, 24) / 12);

    const nomCenter = padSamples + (synCenter - xfadeSamples) * stretchRatio;
    let bestCenter = nomCenter;

    if (!firstFrame && synStart >= 0) {
      let bestCorr = -Infinity;
      const deltaStep = Math.max(2, Math.floor(searchRad / 28));
      for (let d = -searchRad; d <= searchRad; d += deltaStep) {
        const candCenter = nomCenter + d;
        let dot = 0;
        let eA = 1e-9;
        let eB = 1e-9;
        for (let k = 0; k < halfWin; k += corrStep) {
          const oi = synStart + k;
          if (oi >= totalOut) break;
          const a = outMono[oi];
          const b = readLinear(mono, candCenter + (k - halfWin) * r);
          dot += a * b;
          eA += a * a;
          eB += b * b;
        }
        const score = dot / Math.sqrt(eA * eB);
        if (score > bestCorr) {
          bestCorr = score;
          bestCenter = candCenter;
        }
      }
    }
    firstFrame = false;

    for (let k = 0; k < winLen; k++) {
      const oi = synStart + k;
      if (oi < 0 || oi >= totalOut) continue;
      const w = hann[k];
      const si = bestCenter + (k - halfWin) * r;
      let mVal = 0;
      for (let c = 0; c < numCh; c++) {
        const v = readLinear(channels[c], si) * w;
        outChannels[c][oi] += v;
        mVal += v / numCh;
      }
      outMono[oi] += mVal;
      norm[oi] += w;
    }
  }

  for (let i = 0; i < totalOut; i++) {
    const inv = 1 / Math.max(0.18, norm[i]);
    for (let c = 0; c < numCh; c++) {
      outChannels[c][i] *= inv;
    }
  }

  return outChannels;
}

function median5(a: number, b: number, c: number, d: number, e: number): number {
  let x0 = a;
  let x1 = b;
  let x2 = c;
  let x3 = d;
  let x4 = e;
  let t: number;
  if (x0 > x1) { t = x0; x0 = x1; x1 = t; }
  if (x3 > x4) { t = x3; x3 = x4; x4 = t; }
  if (x0 > x2) { t = x0; x0 = x2; x2 = t; }
  if (x1 > x2) { t = x1; x1 = x2; x2 = t; }
  if (x0 > x3) { t = x0; x0 = x3; x3 = t; }
  if (x2 > x3) { t = x2; x2 = x3; x3 = t; }
  if (x1 > x4) { t = x1; x1 = x4; x4 = t; }
  if (x1 > x2) { t = x1; x1 = x2; x2 = t; }
  if (x3 > x4) { t = x3; x3 = x4; x4 = t; }
  if (x2 > x3) { t = x2; x2 = x3; x3 = t; }
  return x2;
}

/**
 * Stereo phase-linked Harmonic-Percussive Source Separation (HPSS) phase vocoder
 * for Universal, Synth/Pad, and full Mix material.
 * Separates sustained harmonic beds (smooth identity-phase-locked PV shift) from
 * sharp percussive transients (unshifted sharp attack passthrough) with identical
 * L/R phase rotation so stereo width stays rock-solid.
 */
function hpssUniversalShift(
  channels: Float32Array[],
  mono: Float32Array,
  padSamples: number,
  origLen: number,
  outLen: number,
  xfadeSamples: number,
  sr: number,
  note: NoteBlob
): Float32Array[] {
  const numCh = channels.length;
  const totalOut = outLen + xfadeSamples * 2;
  const outChannels = channels.map(() => new Float32Array(totalOut));
  const norm = new Float32Array(totalOut);

  const fftSize = sr >= 40000 ? 2048 : 1024;
  const half = fftSize >> 1;
  const hop = fftSize >> 3;
  const win = createHannWindow(fftSize);

  // Rolling 5-frame magnitude buffer for fast temporal harmonic median
  const magRing: Float32Array[] = [
    new Float32Array(half + 1),
    new Float32Array(half + 1),
    new Float32Array(half + 1),
    new Float32Array(half + 1),
    new Float32Array(half + 1),
  ];
  let ringIdx = 0;
  let ringFilled = 0;

  const midR = new Float32Array(fftSize);
  const midI = new Float32Array(fftSize);
  const midMag = new Float32Array(half + 1);
  const midPhase = new Float32Array(half + 1);
  const prevMidPhase = new Float32Array(half + 1);
  const prevSynPhase = new Float32Array(half + 1);
  const nextSynPhase = new Float32Array(half + 1);
  const peaks = new Int32Array(half + 1);
  const peakSynPhase = new Float32Array(half + 1);
  const binPhaseDelta = new Float32Array(half + 1);
  const binTarget = new Int32Array(half + 1);
  const hMask = new Float32Array(half + 1);

  const chR = channels.map(() => new Float32Array(fftSize));
  const chI = channels.map(() => new Float32Array(fftSize));
  const outR = channels.map(() => new Float32Array(fftSize));
  const outI = channels.map(() => new Float32Array(fftSize));

  const stretchRatio = origLen / outLen;
  let firstFrame = true;
  let prevOrigCenter = 0;

  for (let pos = -fftSize + hop; pos < totalOut; pos += hop) {
    const synCenter = pos + half;
    const origCenter = padSamples + (synCenter - xfadeSamples) * stretchRatio;
    const anaHop = firstFrame ? hop * stretchRatio : Math.max(1e-3, origCenter - prevOrigCenter);
    prevOrigCenter = origCenter;

    for (let i = 0; i < fftSize; i++) {
      const si = origCenter - half + i;
      const w = win[i];
      midR[i] = readLinear(mono, si) * w;
      midI[i] = 0;
      for (let c = 0; c < numCh; c++) {
        chR[c][i] = readLinear(channels[c], si) * w;
        chI[c][i] = 0;
      }
    }

    fftInPlace(midR, midI);
    for (let c = 0; c < numCh; c++) {
      fftInPlace(chR[c], chI[c]);
      outR[c].fill(0);
      outI[c].fill(0);
    }

    for (let b = 0; b <= half; b++) {
      const m = Math.hypot(midR[b], midI[b]);
      midMag[b] = m;
      midPhase[b] = Math.atan2(midI[b], midR[b]);
    }
    magRing[ringIdx].set(midMag);
    ringIdx = (ringIdx + 1) % 5;
    if (ringFilled < 5) ringFilled++;

    if (firstFrame) {
      prevMidPhase.set(midPhase);
      prevSynPhase.set(midPhase);
      for (let k = 1; k < 5; k++) magRing[k].set(midMag);
    }

    // Soft Wiener HPSS mask using temporal median (harmonic) vs frequency median (percussive)
    const r0 = magRing[0];
    const r1 = magRing[1];
    const r2 = magRing[2];
    const r3 = magRing[3];
    const r4 = magRing[4];
    for (let b = 0; b <= half; b++) {
      const hm = ringFilled >= 3 ? median5(r0[b], r1[b], r2[b], r3[b], r4[b]) : midMag[b];
      const b0 = Math.max(0, b - 2);
      const b1 = Math.max(0, b - 1);
      const b3 = Math.min(half, b + 1);
      const b4 = Math.min(half, b + 2);
      const pm = median5(midMag[b0], midMag[b1], midMag[b], midMag[b3], midMag[b4]);
      const h2 = hm * hm;
      const p2 = pm * pm;
      hMask[b] = h2 + p2 > 1e-12 ? h2 / (h2 + p2) : 0.5;
    }

    const u = clamp((synCenter - xfadeSamples) / outLen, 0, 1);
    const deltaSemi = evaluatePitchDelta(note, u);
    const ratio = Math.pow(2, clamp(deltaSemi, -24, 24) / 12);

    // Peak detection and phase-locking computed once on mono/Mid spectrum
    let numPeaks = 0;
    for (let b = 1; b < half; b++) {
      if (midMag[b] >= midMag[b - 1] && midMag[b] >= midMag[b + 1]) {
        peaks[numPeaks++] = b;
        if (firstFrame) {
          peakSynPhase[b] = midPhase[b];
        } else {
          const subOff = parabolicBinOffset(midMag, b, half);
          const refOmega = (2 * Math.PI * (b + subOff)) / fftSize;
          const expected = refOmega * anaHop;
          const dPhase = wrapPhase(midPhase[b] - prevMidPhase[b] - expected);
          const instFreq = (expected + dPhase) / anaHop;
          peakSynPhase[b] = wrapPhase(prevSynPhase[b] + instFreq * hop * ratio);
        }
      }
    }
    if (numPeaks === 0) {
      peaks[numPeaks++] = 1;
      peakSynPhase[1] = midPhase[1];
    }

    let pIdx = 0;
    for (let b = 1; b < half; b++) {
      while (pIdx + 1 < numPeaks && peaks[pIdx + 1] <= b) pIdx++;
      let pk = peaks[pIdx];
      if (pIdx + 1 < numPeaks && peaks[pIdx + 1] - b < b - pk) pk = peaks[pIdx + 1];
      nextSynPhase[b] = wrapPhase(peakSynPhase[pk] + (midPhase[b] - midPhase[pk]));
      binPhaseDelta[b] = wrapPhase(nextSynPhase[b] - midPhase[b]);
      binTarget[b] = Math.round(pk * ratio) + (b - pk);
    }

    // Apply identical stereo phase shift delta to harmonic component; keep percussive transient unshifted
    for (let c = 0; c < numCh; c++) {
      const cr = chR[c];
      const ci = chI[c];
      const oR = outR[c];
      const oI = outI[c];
      oR[0] = cr[0];
      oI[0] = ci[0];
      oR[half] = cr[half];
      oI[half] = ci[half];

      for (let b = 1; b < half; b++) {
        const hm = hMask[b];
        const pm = 1 - hm;
        const rr = cr[b];
        const ii = ci[b];

        // Percussive/transient energy stays at original bin with crisp phase
        if (pm > 0.01) {
          oR[b] += rr * pm;
          oI[b] += ii * pm;
        }
        // Harmonic bed shifts pitch with stereo-linked identity phase-locking
        const tb = binTarget[b];
        if (hm > 0.01 && tb >= 1 && tb < half) {
          const dPhi = binPhaseDelta[b];
          const cosD = Math.cos(dPhi);
          const sinD = Math.sin(dPhi);
          oR[tb] += (rr * cosD - ii * sinD) * hm;
          oI[tb] += (rr * sinD + ii * cosD) * hm;
        }
      }

      for (let b = 1; b < half; b++) {
        oR[fftSize - b] = oR[b];
        oI[fftSize - b] = -oI[b];
      }
      ifftInPlace(oR, oI);

      const dst = outChannels[c];
      for (let i = 0; i < fftSize; i++) {
        const oi = pos + i;
        if (oi < 0 || oi >= totalOut) continue;
        const w = win[i];
        dst[oi] += oR[i] * w;
        if (c === 0) norm[oi] += w * w;
      }
    }

    prevMidPhase.set(midPhase);
    prevSynPhase.set(nextSynPhase);
    firstFrame = false;
  }

  for (let i = 0; i < totalOut; i++) {
    const inv = 1 / Math.max(1e-4, norm[i]);
    for (let c = 0; c < numCh; c++) {
      outChannels[c][i] *= inv;
    }
  }
  return outChannels;
}

/**
 * Applies post-shift edits: independent sibilance gain, note gain, fade-in/out,
 * attack speed shaping, and boundary splice crossfades.
 */
function applyPostEditsAndXfade(
  outChannels: Float32Array[],
  sr: number,
  outLen: number,
  xfadeSamples: number,
  note: NoteBlob
): void {
  const totalOut = outLen + xfadeSamples * 2;
  const noteGain = dbToGain(note.gainDb);
  const sibGainDb = note.sibilanceGainDb;
  const doSib = Math.abs(sibGainDb) > 0.1;
  const sibTargetGain = dbToGain(sibGainDb);
  const hpAlpha = Math.exp((-2 * Math.PI * 3600) / sr);

  for (let c = 0; c < outChannels.length; c++) {
    const data = outChannels[c];
    let lpState = 0;
    for (let i = 0; i < totalOut; i++) {
      let s = data[i];
      const u = clamp((i - xfadeSamples) / outLen, 0, 1);

      if (doSib) {
        lpState = (1 - hpAlpha) * s + hpAlpha * lpState;
        const hi = s - lpState;
        const sibAmt = clamp(sampleArrayLinear(note.sibilanceMask, u) * 1.4, 0, 1);
        const hiMul = lerp(1, sibTargetGain, sibAmt);
        s = lpState + hi * hiMul;
      }

      const envMul = evaluateEditEnvelopeMul(note, u);
      let xfadeMul = 1;
      if (i < xfadeSamples) {
        const t = i / xfadeSamples;
        xfadeMul = 0.5 - 0.5 * Math.cos(t * Math.PI);
      } else if (i >= totalOut - xfadeSamples) {
        const t = (totalOut - 1 - i) / xfadeSamples;
        xfadeMul = 0.5 - 0.5 * Math.cos(t * Math.PI);
      }

      data[i] = s * noteGain * envMul * xfadeMul;
    }
  }
}

/**
 * Worker-safe monophonic/universal/percussive note slice renderer returning raw PCM channels.
 */
export function renderRealNoteSliceRaw(
  original: PcmAudioLike,
  note: NoteBlob,
  algorithm: AlgorithmType,
  referenceHz: number,
  overrideDurSec?: number,
  instrumentProfile: InstrumentProfile = 'auto'
): { channels: Float32Array[]; startOffsetSec: number } {
  const sr = original.sampleRate;
  const xfadeSamples = Math.round(SPLICE_XFADE_SEC * sr);
  const origDur = Math.max(0.02, overrideDurSec ?? note.origDurationSec);
  const targetDur = Math.max(0.02, overrideDurSec ?? note.durationSec);
  const outLen = Math.max(64, Math.round(targetDur * sr));
  const profileCfg = resolveEffectiveProfile(instrumentProfile, algorithm);

  let maxDelta = Math.abs(note.pitchShift);
  for (let i = 0; i <= 8; i++) {
    maxDelta = Math.max(maxDelta, Math.abs(evaluatePitchDelta(note, i / 8)));
  }
  const stretchRatio = targetDur / origDur;
  const needsPitchOrTime =
    maxDelta > 0.015 || Math.abs(note.formantCents) > 2 || Math.abs(stretchRatio - 1) > 0.004;

  const padSec = needsPitchOrTime ? 0.06 : SPLICE_XFADE_SEC + 0.005;
  const { channels, mono, padSamples, origLen } = extractPaddedSlice(original, note.origStartSec, origDur, padSec);

  let outChannels: Float32Array[];
  if (!needsPitchOrTime) {
    const totalOut = outLen + xfadeSamples * 2;
    outChannels = channels.map((ch) => {
      const dst = new Float32Array(totalOut);
      for (let i = 0; i < totalOut; i++) {
        const si = padSamples - xfadeSamples + i;
        dst[i] = si >= 0 && si < ch.length ? ch[si] : 0;
      }
      return dst;
    });
  } else if (algorithm === 'melodic' && note.confidence >= 0.42) {
    const usePv = maxDelta > 3.5 || Math.abs(note.formantCents) > 250;
    if (usePv) {
      outChannels = cepstralFormantPvShift(
        channels,
        padSamples,
        origLen,
        outLen,
        xfadeSamples,
        sr,
        note,
        referenceHz,
        profileCfg.minHz,
        profileCfg.maxHz,
        profileCfg.useSibilanceProtection,
        profileCfg.isVocalEnvelope
      );
    } else {
      outChannels = tdPsolaShift(
        channels,
        mono,
        padSamples,
        origLen,
        outLen,
        xfadeSamples,
        sr,
        note,
        referenceHz,
        profileCfg.minHz,
        profileCfg.maxHz,
        profileCfg.useSibilanceProtection
      );
    }
  } else if (algorithm === 'universal' && profileCfg.useHpss) {
    outChannels = hpssUniversalShift(channels, mono, padSamples, origLen, outLen, xfadeSamples, sr, note);
  } else {
    const winSec = algorithm === 'percussive' ? 0.024 : 0.038;
    outChannels = wsolaPitchTimeShift(
      channels,
      mono,
      padSamples,
      origLen,
      outLen,
      xfadeSamples,
      sr,
      note,
      winSec,
      algorithm === 'melodic' && profileCfg.useSibilanceProtection
    );
  }

  if (needsPitchOrTime) {
    matchSliceRms(channels, padSamples, origLen, outChannels, xfadeSamples, outLen);
  }
  applyPostEditsAndXfade(outChannels, sr, outLen, xfadeSamples, note);
  return { channels: outChannels, startOffsetSec: xfadeSamples / sr };
}

/**
 * Renders a single edited monophonic/universal/percussive note slice from the real original AudioBuffer.
 * Returned buffer starts at `note.startSec - startOffsetSec` and ends at `note.startSec + note.durationSec + startOffsetSec`.
 */
export function renderRealNoteSlice(
  ctx: BaseAudioContext,
  original: AudioBuffer,
  note: NoteBlob,
  algorithm: AlgorithmType,
  referenceHz: number,
  overrideDurSec?: number,
  instrumentProfile: InstrumentProfile = 'auto'
): { buffer: AudioBuffer; startOffsetSec: number } {
  const raw = renderRealNoteSliceRaw(original, note, algorithm, referenceHz, overrideDurSec, instrumentProfile);
  const buf = ctx.createBuffer(raw.channels.length, raw.channels[0].length, original.sampleRate);
  for (let c = 0; c < raw.channels.length; c++) {
    buf.getChannelData(c).set(raw.channels[c]);
  }
  return { buffer: buf, startOffsetSec: raw.startOffsetSec };
}

export interface PolyClusterRender {
  startSec: number;
  endSec: number;
  buffer: AudioBuffer;
}

export interface PolyClusterRenderRaw {
  startSec: number;
  endSec: number;
  channels: Float32Array[];
}

/**
 * Worker-safe Polyphonic DNA spectral-harmonic phase vocoder for a contiguous cluster of edited chord notes.
 * Uses identity phase-locking (Laroche & Dolson) per harmonic peak and spectral-flux transient preservation
 * so piano hammers, guitar plucks, unedited voices, and room ambience stay crisp.
 */
export function renderPolyphonicClusterRaw(
  original: PcmAudioLike,
  clusterNotes: NoteBlob[],
  clusterStartSec: number,
  clusterEndSec: number,
  globalHarmonicEq: number[],
  referenceHz: number,
  instrumentProfile: InstrumentProfile = 'auto'
): PolyClusterRenderRaw {
  const sr = original.sampleRate;
  const origDuration = original.length / sr;
  const numCh = Math.min(2, original.numberOfChannels);
  const profileCfg = resolveEffectiveProfile(instrumentProfile, 'polyphonic-decay');
  const inharmB = profileCfg.inharmonicityB;
  const useLinkedStereo = profileCfg.useStereoLinkedPhase && numCh === 2;

  const fftSize = sr >= 40000 ? 4096 : 2048;
  const half = fftSize >> 1;
  const hop = fftSize >> 3;
  const binHz = sr / fftSize;
  const xfadeSamples = Math.round(SPLICE_XFADE_SEC * sr);

  const paddedStart = Math.max(0, clusterStartSec - SPLICE_XFADE_SEC);
  const paddedEnd = Math.min(origDuration, clusterEndSec + SPLICE_XFADE_SEC);
  const outStartIdx = Math.floor(paddedStart * sr);
  const outLen = Math.max(fftSize, Math.ceil((paddedEnd - paddedStart) * sr));

  const win = createHannWindow(fftSize);

  const srcChs: Float32Array[] = [];
  const outAccum: Float32Array[] = [];
  const chR: Float32Array[] = [];
  const chI: Float32Array[] = [];
  const outR: Float32Array[] = [];
  const outI: Float32Array[] = [];
  for (let c = 0; c < numCh; c++) {
    srcChs.push(original.getChannelData(c));
    outAccum.push(new Float32Array(outLen));
    chR.push(new Float32Array(fftSize));
    chI.push(new Float32Array(fftSize));
    outR.push(new Float32Array(fftSize));
    outI.push(new Float32Array(fftSize));
  }

  const norm = new Float32Array(outLen);
  const midR = new Float32Array(fftSize);
  const midI = new Float32Array(fftSize);
  const midMag = new Float32Array(half + 1);
  const prevMag = new Float32Array(half + 1);
  const midPhase = new Float32Array(half + 1);
  const prevPhase = new Float32Array(half + 1);
  const claimSum = new Float32Array(half + 1);

  const synHarmPhase = new Float32Array(clusterNotes.length * 16);
  const synHarmInit = new Uint8Array(clusterNotes.length * 16);

  // Per-frame active harmonic contributions for proportional shared-harmonic splitting
  interface HarmClaim {
    lo: number;
    hi: number;
    centerBin: number;
    bw: number;
    pk: number;
    targetPk: number;
    edgeW: number;
    dPhi: number;
    gain: number;
    eq: number;
    muted: boolean;
  }
  const claims: HarmClaim[] = [];

  let firstFrame = true;
  let avgFlux = 0;

  for (let pos = -fftSize + hop; pos < outLen; pos += hop) {
    for (let i = 0; i < fftSize; i++) {
      const si = outStartIdx + pos + i;
      const w = win[i];
      let mSum = 0;
      for (let c = 0; c < numCh; c++) {
        const s = srcChs[c];
        const v = si >= 0 && si < s.length ? s[si] : 0;
        chR[c][i] = v * w;
        chI[c][i] = 0;
        mSum += v;
      }
      midR[i] = (mSum / numCh) * w;
      midI[i] = 0;
    }

    if (useLinkedStereo) {
      fftInPlace(midR, midI);
    }
    for (let c = 0; c < numCh; c++) {
      fftInPlace(chR[c], chI[c]);
      outR[c].fill(0);
      outI[c].fill(0);
    }

    const anaR = useLinkedStereo ? midR : chR[0];
    const anaI = useLinkedStereo ? midI : chI[0];
    for (let b = 0; b <= half; b++) {
      const r = anaR[b];
      const im = anaI[b];
      midMag[b] = Math.hypot(r, im);
      midPhase[b] = Math.atan2(im, r);
      claimSum[b] = 0;
    }

    let flux = 0;
    if (firstFrame) {
      prevPhase.set(midPhase);
      prevMag.set(midMag);
    } else {
      for (let b = 1; b < half; b++) {
        const diff = midMag[b] - prevMag[b];
        if (diff > 0) flux += diff;
      }
      flux /= half;
    }
    const isTransient = !firstFrame && avgFlux > 0 && flux > avgFlux * 2.8 && flux > 1e-3;
    avgFlux = firstFrame ? flux : avgFlux * 0.85 + flux * 0.15;
    const transientKeep = isTransient ? 0.72 : 0;
    firstFrame = false;

    const frameTimeSec = (outStartIdx + pos + half) / sr;
    claims.length = 0;

    // Pass 1: locate inharmonicity-compensated harmonic peaks & accumulate shared bin claims
    for (let ni = 0; ni < clusterNotes.length; ni++) {
      const note = clusterNotes[ni];
      if (note.isGhost) continue;
      if (frameTimeSec < note.origStartSec - 0.02 || frameTimeSec > note.origStartSec + note.origDurationSec + 0.02) {
        synHarmInit.fill(0, ni * 16, (ni + 1) * 16);
        continue;
      }
      const u = clamp((frameTimeSec - note.origStartSec) / Math.max(0.02, note.origDurationSec), 0, 1);
      let edgeW = 1;
      const distStart = frameTimeSec - note.origStartSec;
      const distEnd = note.origStartSec + note.origDurationSec - frameTimeSec;
      if (distStart < 0.02) edgeW *= clamp((distStart + 0.02) / 0.04, 0, 1);
      if (distEnd < 0.02) edgeW *= clamp((distEnd + 0.02) / 0.04, 0, 1);

      const origF0 = midiToHz(evaluateOriginalPitch(note, u), referenceHz);
      const deltaSemi = evaluatePitchDelta(note, u);
      const ratio = Math.pow(2, clamp(deltaSemi, -24, 24) / 12);
      const gain = note.muted ? 0 : dbToGain(note.gainDb) * evaluateEditEnvelopeMul(note, u);

      for (let h = 1; h <= 16; h++) {
        const fh = inharmB > 0 ? origF0 * h * Math.sqrt(1 + inharmB * h * h) : origF0 * h;
        if (fh >= sr * 0.44) break;
        const centerBin = fh / binHz;
        const bw = Math.max(1.35, 0.85 + h * 0.16);
        const peakLo = Math.max(1, Math.floor(centerBin - bw));
        const peakHi = Math.min(half - 1, Math.ceil(centerBin + bw));
        let pk = Math.round(clamp(centerBin, peakLo, peakHi));
        let pkMag = -1;
        for (let b = peakLo; b <= peakHi; b++) {
          if (midMag[b] > pkMag) {
            pkMag = midMag[b];
            pk = b;
          }
        }

        const slot = ni * 16 + (h - 1);
        if (!synHarmInit[slot] || isTransient) {
          synHarmPhase[slot] = midPhase[pk];
          synHarmInit[slot] = 1;
        } else {
          const subOff = parabolicBinOffset(midMag, pk, half);
          const refOmega = (2 * Math.PI * (pk + subOff)) / fftSize;
          const expected = refOmega * hop;
          const dPhase = wrapPhase(midPhase[pk] - prevPhase[pk] - expected);
          synHarmPhase[slot] = wrapPhase(synHarmPhase[slot] + (expected + dPhase) * ratio);
        }

        const lo = Math.max(1, Math.floor(centerBin - bw * 2.4));
        const hi = Math.min(half - 1, Math.ceil(centerBin + bw * 2.4));
        const wBase = edgeW * (1 - transientKeep);
        for (let b = lo; b <= hi; b++) {
          const dist = (b - centerBin) / bw;
          claimSum[b] += Math.exp(-0.5 * dist * dist) * wBase;
        }

        claims.push({
          lo,
          hi,
          centerBin,
          bw,
          pk,
          targetPk: Math.round(pk * ratio),
          edgeW: wBase,
          dPhi: wrapPhase(synHarmPhase[slot] - midPhase[pk]),
          gain,
          eq: (note.harmonicEq[h - 1] ?? 1) * (globalHarmonicEq[h - 1] ?? 1),
          muted: note.muted,
        });
      }
    }

    // Pass 2: proportionally split shared harmonics & rotate BOTH L/R channels by identical phase delta
    for (let i = 0; i < claims.length; i++) {
      const cl = claims[i];
      if (cl.muted || cl.gain <= 0.001) continue;
      const cosD = Math.cos(cl.dPhi);
      const sinD = Math.sin(cl.dPhi);
      for (let b = cl.lo; b <= cl.hi; b++) {
        const dist = (b - cl.centerBin) / cl.bw;
        const w = Math.exp(-0.5 * dist * dist) * cl.edgeW;
        if (w <= 1e-4) continue;
        const totalClaim = claimSum[b];
        const share = totalClaim > 1 ? w / totalClaim : w;
        const tb = cl.targetPk + (b - cl.pk);
        if (tb < 1 || tb >= half) continue;
        const mul = share * cl.gain * cl.eq;
        for (let c = 0; c < numCh; c++) {
          const rr = chR[c][b];
          const ii = chI[c][b];
          outR[c][tb] += (rr * cosD - ii * sinD) * mul;
          outI[c][tb] += (rr * sinD + ii * cosD) * mul;
        }
      }
    }

    // Pass 3: add untouched residual (all unedited chord notes, percussion, transients, ambience)
    for (let b = 0; b <= half; b++) {
      const rm = Math.max(0, 1 - claimSum[b]);
      if (rm > 1e-4) {
        for (let c = 0; c < numCh; c++) {
          outR[c][b] += chR[c][b] * rm;
          outI[c][b] += chI[c][b] * rm;
        }
      }
    }

    for (let c = 0; c < numCh; c++) {
      const oR = outR[c];
      const oI = outI[c];
      for (let b = 1; b < half; b++) {
        oR[fftSize - b] = oR[b];
        oI[fftSize - b] = -oI[b];
      }
      ifftInPlace(oR, oI);

      const out = outAccum[c];
      for (let i = 0; i < fftSize; i++) {
        const oi = pos + i;
        if (oi < 0 || oi >= outLen) continue;
        const w = win[i];
        out[oi] += oR[i] * w;
        if (c === 0) norm[oi] += w * w;
      }
    }

    prevPhase.set(midPhase);
    prevMag.set(midMag);
  }

  const resultChannels: Float32Array[] = [];
  for (let c = 0; c < numCh; c++) {
    const out = outAccum[c];
    const dst = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      let xfade = 1;
      if (i < xfadeSamples) {
        xfade = 0.5 - 0.5 * Math.cos((i / xfadeSamples) * Math.PI);
      } else if (i >= outLen - xfadeSamples) {
        xfade = 0.5 - 0.5 * Math.cos(((outLen - 1 - i) / xfadeSamples) * Math.PI);
      }
      dst[i] = (out[i] / Math.max(1e-4, norm[i])) * xfade;
    }
    resultChannels.push(dst);
  }

  const exactStartSec = outStartIdx / sr;
  return { startSec: exactStartSec, endSec: exactStartSec + outLen / sr, channels: resultChannels };
}

export function renderPolyphonicCluster(
  ctx: BaseAudioContext,
  original: AudioBuffer,
  clusterNotes: NoteBlob[],
  clusterStartSec: number,
  clusterEndSec: number,
  globalHarmonicEq: number[],
  referenceHz: number,
  instrumentProfile: InstrumentProfile = 'auto'
): PolyClusterRender {
  const raw = renderPolyphonicClusterRaw(
    original,
    clusterNotes,
    clusterStartSec,
    clusterEndSec,
    globalHarmonicEq,
    referenceHz,
    instrumentProfile
  );
  const resultBuf = ctx.createBuffer(raw.channels.length, raw.channels[0].length, original.sampleRate);
  for (let c = 0; c < raw.channels.length; c++) {
    resultBuf.getChannelData(c).set(raw.channels[c]);
  }
  return { startSec: raw.startSec, endSec: raw.endSec, buffer: resultBuf };
}

/**
 * Sample-accurate full or partial-range offline mix renderer (worker-safe).
 * Returns exact sample-aligned `startSec = startIdx / sampleRate` so native range-patch splicing is seamless.
 */
export function renderMixRangeRaw(
  original: PcmAudioLike,
  project: ProjectState,
  bypass: boolean,
  rangeStartSec?: number,
  rangeEndSec?: number
): { channels: Float32Array[]; startSec: number; sampleRate: number } {
  const sr = original.sampleRate;
  const numCh = Math.min(2, original.numberOfChannels);
  const edited = bypass ? [] : project.notes.filter((n) => isNoteEdited(n, project.globalHarmonicEq));
  const isPoly = project.algorithm.startsWith('polyphonic');

  let maxEndSec = original.length / sr;
  if (!isPoly) {
    for (const n of edited) {
      if (!n.muted) maxEndSec = Math.max(maxEndSec, n.startSec + n.durationSec + SPLICE_XFADE_SEC);
    }
  }
  const fullLen = Math.max(1, Math.ceil(maxEndSec * sr));

  const isRange = rangeStartSec !== undefined && rangeEndSec !== undefined;
  const startIdx = isRange ? clamp(Math.floor(rangeStartSec * sr), 0, fullLen - 1) : 0;
  const endIdx = isRange ? clamp(Math.ceil(rangeEndSec * sr), startIdx + 1, fullLen) : fullLen;
  const totalLen = endIdx - startIdx;
  const exactStartSec = startIdx / sr;
  const exactEndSec = endIdx / sr;

  const outChannels: Float32Array[] = [];
  for (let c = 0; c < numCh; c++) {
    const src = original.getChannelData(c);
    const dst = new Float32Array(totalLen);
    const copyEnd = Math.min(src.length, endIdx);
    if (copyEnd > startIdx) {
      dst.set(src.subarray(startIdx, copyEnd), 0);
    }
    outChannels.push(dst);
  }

  if (edited.length === 0) {
    return { channels: outChannels, startSec: exactStartSec, sampleRate: sr };
  }

  const xfadeSamples = Math.round(SPLICE_XFADE_SEC * sr);
  const applyDuck = (windows: [number, number][]) => {
    const merged = mergeIntervals(windows, SPLICE_XFADE_SEC * 2.2);
    for (const [aSec, bSec] of merged) {
      const a = Math.round(aSec * sr);
      const b = Math.round(bSec * sr);
      const lo = Math.max(startIdx, a - xfadeSamples);
      const hi = Math.min(endIdx, b + xfadeSamples);
      if (lo >= hi) continue;
      for (let i = lo; i < hi; i++) {
        let g = 0;
        if (i < a) {
          const t = (i - (a - xfadeSamples)) / xfadeSamples;
          g = 0.5 * (1 + Math.cos(t * Math.PI));
        } else if (i > b) {
          const t = (i - b) / xfadeSamples;
          g = 0.5 * (1 - Math.cos(t * Math.PI));
        }
        const oi = i - startIdx;
        for (let c = 0; c < numCh; c++) outChannels[c][oi] *= g;
      }
    }
  };

  const addClipRaw = (clipChannels: Float32Array[], clipStartSec: number) => {
    const clipStartIdx = Math.round(clipStartSec * sr);
    const clipLen = clipChannels[0]?.length ?? 0;
    const clipCh = clipChannels.length;
    const lo = Math.max(startIdx, clipStartIdx);
    const hi = Math.min(endIdx, clipStartIdx + clipLen);
    if (lo >= hi) return;
    for (let c = 0; c < numCh; c++) {
      const src = clipChannels[c % clipCh];
      const dst = outChannels[c];
      for (let gi = lo; gi < hi; gi++) {
        dst[gi - startIdx] += src[gi - clipStartIdx];
      }
    }
  };

  if (isPoly) {
    const clusters = buildPolyClusters(
      edited,
      project.globalHarmonicEq,
      project.algorithm,
      project.scale.referenceHz,
      project.instrumentProfile
    );
    applyDuck(clusters.map((c) => [c.startSec, c.endSec]));
    for (const c of clusters) {
      if (c.endSec + SPLICE_XFADE_SEC <= exactStartSec || c.startSec - SPLICE_XFADE_SEC >= exactEndSec) continue;
      const res = renderPolyphonicClusterRaw(
        original,
        c.notes,
        c.startSec,
        c.endSec,
        project.globalHarmonicEq,
        project.scale.referenceHz,
        project.instrumentProfile
      );
      addClipRaw(res.channels, res.startSec);
    }
  } else {
    applyDuck(edited.map((n) => [n.origStartSec, n.origStartSec + n.origDurationSec]));
    for (const n of edited) {
      if (n.muted) continue;
      if (n.startSec + n.durationSec + SPLICE_XFADE_SEC <= exactStartSec || n.startSec - SPLICE_XFADE_SEC >= exactEndSec) {
        continue;
      }
      const slice = renderRealNoteSliceRaw(
        original,
        n,
        project.algorithm,
        project.scale.referenceHz,
        undefined,
        project.instrumentProfile
      );
      addClipRaw(slice.channels, n.startSec - slice.startOffsetSec);
    }
  }

  for (let c = 0; c < numCh; c++) {
    const dst = outChannels[c];
    for (let i = 0; i < totalLen; i++) {
      const s = dst[i];
      if (s > 0.99 || s < -0.99) dst[i] = Math.tanh(s);
    }
  }

  return { channels: outChannels, startSec: exactStartSec, sampleRate: sr };
}
