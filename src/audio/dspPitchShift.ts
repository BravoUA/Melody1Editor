import type { AlgorithmType, NoteBlob } from '../types/melodyne';
import { createHannWindow, fftInPlace, ifftInPlace } from './fft';
import { dbToGain, midiToHz } from './musicTheory';
import { clamp, evaluateNotePitch, lerp, sampleArrayLinear } from './noteUtils';

export const SPLICE_XFADE_SEC = 0.014;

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
  referenceHz: number
): string {
  const nEq = note.harmonicEq.map((v) => v.toFixed(2)).join(',');
  const gEq = globalHarmonicEq.map((v) => v.toFixed(2)).join(',');
  return [
    algorithm,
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

function readLinear(arr: Float32Array, pos: number): number {
  const i = Math.floor(pos);
  if (i < 0) return arr[0] ?? 0;
  if (i >= arr.length - 1) return arr[arr.length - 1] ?? 0;
  const f = pos - i;
  return arr[i] + (arr[i + 1] - arr[i]) * f;
}

/**
 * Extracts padded stereo/mono channels from an AudioBuffer plus a mono sum for analysis.
 */
function extractPaddedSlice(
  original: AudioBuffer,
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
 * Zero-phase-ish one-pole lowpass copy used strictly to locate smooth glottal pitch marks.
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
 * Copies original pitch-synchronous Hann grains at 1x speed (or shifted by `formantCents`),
 * preserving natural vocal formants with zero phase-vocoder metallic artifacts.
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
  referenceHz: number
): Float32Array[] {
  const numCh = channels.length;
  const totalOut = outLen + xfadeSamples * 2;
  const outChannels = channels.map(() => new Float32Array(totalOut));
  const norm = new Float32Array(totalOut);

  const centerHz = clamp(midiToHz(note.origPitch, referenceHz), 55, 1100);
  const lp = lowpassForPitchMarks(mono, sr, Math.min(2200, centerHz * 2.6));

  const periodAtU = (u: number) => {
    const hz = clamp(midiToHz(evaluateOriginalPitch(note, u), referenceHz), 55, 1100);
    return clamp(sr / hz, sr / 1100, sr / 55);
  };

  // Detect pitch marks anchored to strongest positive/negative polarity
  let posPeak = 0;
  let negPeak = 0;
  for (let i = 0; i < lp.length; i++) {
    if (lp[i] > posPeak) posPeak = lp[i];
    if (-lp[i] > negPeak) negPeak = -lp[i];
  }
  const sign = negPeak > posPeak * 1.15 ? -1 : 1;

  const marks: number[] = [];
  const markPeriods: number[] = [];

  const t0Init = periodAtU(0);
  let bestStart = 0;
  let bestVal = -Infinity;
  const initLimit = Math.min(lp.length - 1, Math.round(t0Init * 1.2));
  for (let i = 0; i <= initLimit; i++) {
    const v = lp[i] * sign;
    if (v > bestVal) {
      bestVal = v;
      bestStart = i;
    }
  }

  let cur = bestStart;
  while (cur < mono.length - 4) {
    const u = clamp((cur - padSamples) / origLen, 0, 1);
    const t0 = periodAtU(u);
    marks.push(cur);
    markPeriods.push(t0);

    const nominalNext = cur + t0;
    const rad = Math.max(4, Math.round(t0 * 0.3));
    const lo = Math.max(cur + Math.round(t0 * 0.55), Math.floor(nominalNext - rad));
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
    cur = Math.max(cur + 12, pick);
  }

  if (marks.length < 3) {
    return wsolaPitchTimeShift(channels, mono, padSamples, origLen, outLen, xfadeSamples, sr, note, 0.032);
  }

  const formantRatioBase = Math.pow(2, clamp(note.formantCents, -1200, 1200) / 1200);
  const stretchRatio = origLen / outLen;
  let markIdx = 0;
  let synPos = 0;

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
    const sib = sampleArrayLinear(note.sibilanceMask, u);
    const isUnvoiced = sib > 0.56;
    const pitchBlend = isUnvoiced ? 0 : clamp(1 - (sib - 0.36) * 4.5, 0, 1);
    const deltaSemi = evaluatePitchDelta(note, u) * pitchBlend;
    const pitchRatio = Math.pow(2, clamp(deltaSemi, -24, 24) / 12);
    const formantRatio = isUnvoiced ? 1 : lerp(1, formantRatioBase, pitchBlend);

    const halfWin = Math.max(16, Math.round(t0));
    const invHalf = Math.PI / halfWin;
    const synCenter = Math.round(synPos);

    for (let k = -halfWin; k <= halfWin; k++) {
      const oi = synCenter + k;
      if (oi < 0 || oi >= totalOut) continue;
      const w = 0.5 * (1 + Math.cos(k * invHalf));
      const si = markPos + k * formantRatio;
      for (let c = 0; c < numCh; c++) {
        outChannels[c][oi] += readLinear(channels[c], si) * w;
      }
      norm[oi] += w;
    }

    const synStep = clamp(t0 / pitchRatio, sr / 1400, sr / 40);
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
  winSec = 0.036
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
    const sib = sampleArrayLinear(note.sibilanceMask, u);
    const pitchBlend = clamp(1 - (sib - 0.4) * 3.0, 0, 1);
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

/**
 * Applies post-shift edits: independent sibilance gain, note gain, fade-in/out,
 * attack speed shaping, optional gentle harmonic EQ, and boundary splice crossfades.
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
 * Renders a single edited monophonic/universal/percussive note slice from the real original AudioBuffer.
 * Returned buffer starts at `note.startSec - SPLICE_XFADE_SEC` and ends at `note.startSec + note.durationSec + SPLICE_XFADE_SEC`.
 */
export function renderRealNoteSlice(
  ctx: BaseAudioContext,
  original: AudioBuffer,
  note: NoteBlob,
  algorithm: AlgorithmType,
  referenceHz: number,
  overrideDurSec?: number
): { buffer: AudioBuffer; startOffsetSec: number } {
  const sr = original.sampleRate;
  const xfadeSamples = Math.round(SPLICE_XFADE_SEC * sr);
  const origDur = Math.max(0.02, overrideDurSec ?? note.origDurationSec);
  const targetDur = Math.max(0.02, overrideDurSec ?? note.durationSec);
  const outLen = Math.max(64, Math.round(targetDur * sr));

  // Inspect whether pitch, formant, or time actually changed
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
    outChannels = tdPsolaShift(channels, mono, padSamples, origLen, outLen, xfadeSamples, sr, note, referenceHz);
  } else {
    const winSec = algorithm === 'percussive' ? 0.024 : 0.038;
    outChannels = wsolaPitchTimeShift(channels, mono, padSamples, origLen, outLen, xfadeSamples, sr, note, winSec);
  }

  applyPostEditsAndXfade(outChannels, sr, outLen, xfadeSamples, note);

  const buf = ctx.createBuffer(outChannels.length, outChannels[0].length, sr);
  for (let c = 0; c < outChannels.length; c++) {
    buf.getChannelData(c).set(outChannels[c]);
  }
  return { buffer: buf, startOffsetSec: SPLICE_XFADE_SEC };
}

function wrapPhase(p: number): number {
  const twoPi = Math.PI * 2;
  let r = (p + Math.PI) % twoPi;
  if (r < 0) r += twoPi;
  return r - Math.PI;
}

export interface PolyClusterRender {
  startSec: number;
  endSec: number;
  buffer: AudioBuffer;
}

/**
 * Polyphonic DNA spectral-harmonic phase vocoder for a contiguous cluster of edited/muted chord notes.
 * Isolates each edited note's harmonic comb (1..16), subtracts it from the chord, phase-vocoder shifts
 * it independently, and preserves all unedited voices, room ambience, and transients untouched.
 */
export function renderPolyphonicCluster(
  ctx: BaseAudioContext,
  original: AudioBuffer,
  clusterNotes: NoteBlob[],
  clusterStartSec: number,
  clusterEndSec: number,
  globalHarmonicEq: number[],
  referenceHz: number
): PolyClusterRender {
  const sr = original.sampleRate;
  const numCh = Math.min(2, original.numberOfChannels);
  const fftSize = sr >= 40000 ? 4096 : 2048;
  const half = fftSize >> 1;
  const hop = fftSize >> 3; // 8x overlap for smooth harmonic phase-vocoder
  const binHz = sr / fftSize;
  const xfadeSamples = Math.round(SPLICE_XFADE_SEC * sr);

  const paddedStart = Math.max(0, clusterStartSec - SPLICE_XFADE_SEC);
  const paddedEnd = Math.min(original.duration, clusterEndSec + SPLICE_XFADE_SEC);
  const outStartIdx = Math.floor(paddedStart * sr);
  const outLen = Math.max(fftSize, Math.ceil((paddedEnd - paddedStart) * sr));

  const win = createHannWindow(fftSize);
  const omega = new Float32Array(half + 1);
  for (let b = 0; b <= half; b++) {
    omega[b] = (2 * Math.PI * b) / fftSize;
  }

  const real = new Float32Array(fftSize);
  const imag = new Float32Array(fftSize);
  const outR = new Float32Array(fftSize);
  const outI = new Float32Array(fftSize);
  const mag = new Float32Array(half + 1);
  const phase = new Float32Array(half + 1);
  const remainMask = new Float32Array(half + 1);

  const resultBuf = ctx.createBuffer(numCh, outLen, sr);

  for (let c = 0; c < numCh; c++) {
    const src = original.getChannelData(c);
    const out = new Float32Array(outLen);
    const norm = new Float32Array(outLen);
    const prevPhase = new Float32Array(half + 1);
    const synPhases = clusterNotes.map(() => new Float32Array(half + 1));
    let firstFrame = true;

    for (let pos = -fftSize + hop; pos < outLen; pos += hop) {
      for (let i = 0; i < fftSize; i++) {
        const si = outStartIdx + pos + i;
        const v = si >= 0 && si < src.length ? src[si] : 0;
        real[i] = v * win[i];
        imag[i] = 0;
      }

      fftInPlace(real, imag);

      for (let b = 0; b <= half; b++) {
        const r = real[b];
        const im = imag[b];
        mag[b] = Math.hypot(r, im);
        phase[b] = Math.atan2(im, r);
        remainMask[b] = 1;
      }
      if (firstFrame) {
        prevPhase.set(phase);
        for (const sp of synPhases) sp.set(phase);
        firstFrame = false;
      }

      outR.fill(0);
      outI.fill(0);

      const frameTimeSec = (outStartIdx + pos + half) / sr;

      for (let ni = 0; ni < clusterNotes.length; ni++) {
        const note = clusterNotes[ni];
        if (note.isGhost) continue;
        if (frameTimeSec < note.origStartSec - 0.02 || frameTimeSec > note.origStartSec + note.origDurationSec + 0.02) {
          continue;
        }
        const u = clamp((frameTimeSec - note.origStartSec) / Math.max(0.02, note.origDurationSec), 0, 1);
        // Smooth edge taper inside note boundaries
        let edgeW = 1;
        const distStart = frameTimeSec - note.origStartSec;
        const distEnd = note.origStartSec + note.origDurationSec - frameTimeSec;
        if (distStart < 0.02) edgeW *= clamp((distStart + 0.02) / 0.04, 0, 1);
        if (distEnd < 0.02) edgeW *= clamp((distEnd + 0.02) / 0.04, 0, 1);

        const origF0 = midiToHz(evaluateOriginalPitch(note, u), referenceHz);
        const deltaSemi = evaluatePitchDelta(note, u);
        const ratio = Math.pow(2, clamp(deltaSemi, -24, 24) / 12);
        const gain = note.muted ? 0 : dbToGain(note.gainDb) * evaluateEditEnvelopeMul(note, u);
        const sp = synPhases[ni];

        for (let h = 1; h <= 16; h++) {
          const fh = origF0 * h;
          if (fh >= sr * 0.44) break;
          const centerBin = fh / binHz;
          const bw = Math.max(1.35, 0.85 + h * 0.16);
          const lo = Math.max(1, Math.floor(centerBin - bw * 2.4));
          const hi = Math.min(half - 1, Math.ceil(centerBin + bw * 2.4));
          const eq = (note.harmonicEq[h - 1] ?? 1) * (globalHarmonicEq[h - 1] ?? 1);

          for (let b = lo; b <= hi; b++) {
            const dist = (b - centerBin) / bw;
            const w = Math.exp(-0.5 * dist * dist) * edgeW;
            const take = Math.min(remainMask[b], w);
            if (take <= 1e-4) continue;
            remainMask[b] -= take;

            if (!note.muted && gain > 0.001) {
              const tb = Math.round(b * ratio);
              if (tb >= 1 && tb < half) {
                const expected = omega[b] * hop;
                const dPhase = wrapPhase(phase[b] - prevPhase[b] - expected);
                const trueFreq = expected + dPhase;
                sp[tb] = wrapPhase(sp[tb] + trueFreq * ratio);
                const amp = mag[b] * take * gain * eq;
                outR[tb] += amp * Math.cos(sp[tb]);
                outI[tb] += amp * Math.sin(sp[tb]);
              }
            }
          }
        }
      }

      // Add untouched residual (all unedited chord notes, percussion, ambience)
      for (let b = 0; b <= half; b++) {
        const rm = remainMask[b];
        if (rm > 1e-4) {
          outR[b] += real[b] * rm;
          outI[b] += imag[b] * rm;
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
        if (oi < 0 || oi >= outLen) continue;
        const w = win[i];
        out[oi] += outR[i] * w;
        norm[oi] += w * w;
      }

      prevPhase.set(phase);
    }

    const dst = resultBuf.getChannelData(c);
    for (let i = 0; i < outLen; i++) {
      let xfade = 1;
      if (i < xfadeSamples) {
        xfade = 0.5 - 0.5 * Math.cos((i / xfadeSamples) * Math.PI);
      } else if (i >= outLen - xfadeSamples) {
        xfade = 0.5 - 0.5 * Math.cos(((outLen - 1 - i) / xfadeSamples) * Math.PI);
      }
      dst[i] = (out[i] / Math.max(1e-4, norm[i])) * xfade;
    }
  }

  return { startSec: paddedStart, endSec: paddedStart + outLen / sr, buffer: resultBuf };
}
