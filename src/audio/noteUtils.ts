import type { NoteBlob } from '../types/melodyne';

let idCounter = 1;
export function nextNoteId(prefix = 'note'): string {
  return `${prefix}-${Date.now().toString(36)}-${idCounter++}`;
}

export function defaultHarmonicEq(): number[] {
  return new Array(16).fill(1);
}

export function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function sampleArrayLinear(arr: number[], u: number): number {
  if (arr.length === 0) return 0;
  if (arr.length === 1) return arr[0];
  const x = clamp(u, 0, 1) * (arr.length - 1);
  const i = Math.floor(x);
  const f = x - i;
  const a = arr[i];
  const b = arr[Math.min(arr.length - 1, i + 1)];
  return a + (b - a) * f;
}

export function resampleArray(arr: number[], count: number): number[] {
  const out = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    const u = count <= 1 ? 0 : i / (count - 1);
    out[i] = sampleArrayLinear(arr, u);
  }
  return out;
}

/**
 * Evaluates the instantaneous edited MIDI pitch at normalized time u in [0..1].
 */
export function evaluateNotePitch(note: NoteBlob, u: number): number {
  const drift = sampleArrayLinear(note.driftCurve, u) * note.driftScale;
  const mod = sampleArrayLinear(note.modCurve, u) * note.modulationScale;
  return note.origPitch + note.pitchShift + drift + mod;
}

/**
 * Melodyne 5-style musically weighted pitch center:
 * Weights voiced frames by energy^1.5 and local pitch stability so brief
 * attack scoops, release falls, and vibrato swings don't skew perceived intonation.
 */
export function computeMusicallyWeightedPitch(note: NoteBlob): number {
  const steps = Math.max(8, Math.min(32, note.driftCurve.length || 12));
  let weightedSum = 0;
  let totalWeight = 0;
  const pitches = new Float32Array(steps);
  const envs = new Float32Array(steps);

  for (let i = 0; i < steps; i++) {
    const u = i / (steps - 1);
    pitches[i] = evaluateNotePitch(note, u);
    envs[i] = Math.max(0, sampleArrayLinear(note.envelope, u));
  }

  for (let i = 0; i < steps; i++) {
    const u = i / (steps - 1);
    // Down-weight opening 12% and closing 12% where scoops/falls typically live
    const edgeWeight = u < 0.12 ? 0.35 + (u / 0.12) * 0.65 : u > 0.88 ? 0.35 + ((1 - u) / 0.12) * 0.65 : 1;
    const prev = pitches[Math.max(0, i - 1)];
    const next = pitches[Math.min(steps - 1, i + 1)];
    const slope = Math.abs(next - prev);
    const stability = 1 / (1 + slope * 14);
    const sib = sampleArrayLinear(note.sibilanceMask, u);
    const voiced = Math.max(0.05, 1 - sib * 0.9);
    const w = Math.pow(envs[i], 1.5) * edgeWeight * stability * voiced;
    if (w > 1e-4) {
      weightedSum += pitches[i] * w;
      totalWeight += w;
    }
  }

  if (totalWeight <= 1e-4) {
    return note.origPitch + note.pitchShift;
  }
  return weightedSum / totalWeight;
}

/**
 * Evaluates the effective visual/audio envelope amplitude at normalized time u in [0..1],
 * factoring in fadeIn, fadeOut, and attackSpeed.
 */
export function evaluateNoteEnvelope(note: NoteBlob, u: number): number {
  const clampedU = clamp(u, 0, 1);
  const base = sampleArrayLinear(note.envelope, clampedU);

  // Attack speed shaping on the opening 18% of the note
  let attackMul = 1;
  if (note.attackSpeed !== 1 && clampedU < 0.18) {
    const t = clampedU / 0.18;
    attackMul = Math.pow(t, 1 / Math.max(0.2, note.attackSpeed));
  }

  let fadeMul = 1;
  if (note.fadeIn > 0.002 && clampedU < note.fadeIn) {
    fadeMul *= clampedU / note.fadeIn;
  }
  if (note.fadeOut > 0.002 && clampedU > 1 - note.fadeOut) {
    fadeMul *= (1 - clampedU) / note.fadeOut;
  }

  return clamp(base * attackMul * fadeMul, 0, 1.4);
}

/**
 * Splits a single NoteBlob into two independent notes at `splitSec`.
 */
export function splitNoteAt(note: NoteBlob, splitSec: number): [NoteBlob, NoteBlob] | null {
  const minDur = 0.06;
  const rel = splitSec - note.startSec;
  if (rel < minDur || note.durationSec - rel < minDur) return null;

  const frac = rel / note.durationSec;
  const origSplitDur = note.origDurationSec * frac;

  const sliceResample = (arr: number[], startU: number, endU: number, count = 32) => {
    const out = new Array<number>(count);
    for (let i = 0; i < count; i++) {
      const u = startU + (endU - startU) * (count <= 1 ? 0 : i / (count - 1));
      out[i] = sampleArrayLinear(arr, u);
    }
    return out;
  };

  // Re-center drift curves around each half's mean so each split half has an authentic pitch center
  const driftA = sliceResample(note.driftCurve, 0, frac);
  const driftB = sliceResample(note.driftCurve, frac, 1);
  const meanA = driftA.reduce((s, v) => s + v, 0) / driftA.length;
  const meanB = driftB.reduce((s, v) => s + v, 0) / driftB.length;

  const left: NoteBlob = {
    ...note,
    id: note.id,
    durationSec: rel,
    origDurationSec: origSplitDur,
    origPitch: note.origPitch + meanA * note.driftScale,
    envelope: sliceResample(note.envelope, 0, frac),
    waveDetail: sliceResample(note.waveDetail, 0, frac),
    sibilanceMask: sliceResample(note.sibilanceMask, 0, frac),
    driftCurve: driftA.map((v) => v - meanA),
    modCurve: sliceResample(note.modCurve, 0, frac),
    harmonics: [...note.harmonics],
    harmonicEq: [...note.harmonicEq],
    fadeIn: clamp(note.fadeIn / frac, 0, 0.45),
    fadeOut: 0.02,
  };

  const right: NoteBlob = {
    ...note,
    id: nextNoteId('split'),
    startSec: splitSec,
    durationSec: note.durationSec - rel,
    origStartSec: note.origStartSec + origSplitDur,
    origDurationSec: note.origDurationSec - origSplitDur,
    origPitch: note.origPitch + meanB * note.driftScale,
    envelope: sliceResample(note.envelope, frac, 1),
    waveDetail: sliceResample(note.waveDetail, frac, 1),
    sibilanceMask: sliceResample(note.sibilanceMask, frac, 1),
    driftCurve: driftB.map((v) => v - meanB),
    modCurve: sliceResample(note.modCurve, frac, 1),
    harmonics: [...note.harmonics],
    harmonicEq: [...note.harmonicEq],
    linkedPrevId: left.id,
    separationStyle: 'soft',
    fadeIn: 0.02,
    fadeOut: clamp(note.fadeOut / (1 - frac), 0, 0.45),
  };

  return [left, right];
}

/**
 * Joins two adjacent NoteBlobs back into one unified note.
 */
export function joinNotes(left: NoteBlob, right: NoteBlob): NoteBlob {
  const startSec = Math.min(left.startSec, right.startSec);
  const endSec = Math.max(left.startSec + left.durationSec, right.startSec + right.durationSec);
  const totalDur = endSec - startSec;
  const splitFrac = clamp(left.durationSec / totalDur, 0.1, 0.9);
  const pitchDiff = (right.origPitch + right.pitchShift) - (left.origPitch + left.pitchShift);
  const avgPitch = left.origPitch * splitFrac + (right.origPitch) * (1 - splitFrac);

  const mergeArr = (a: number[], b: number[], count = 40) => {
    const out = new Array<number>(count);
    for (let i = 0; i < count; i++) {
      const u = i / (count - 1);
      if (u <= splitFrac) {
        out[i] = sampleArrayLinear(a, u / splitFrac);
      } else {
        out[i] = sampleArrayLinear(b, (u - splitFrac) / (1 - splitFrac));
      }
    }
    return out;
  };

  const driftA = left.driftCurve.map((v) => v + (left.origPitch - avgPitch));
  const driftB = right.driftCurve.map((v) => v + (right.origPitch - avgPitch) + (right.pitchShift - left.pitchShift) * 0.5);

  return {
    ...left,
    startSec,
    durationSec: totalDur,
    origStartSec: Math.min(left.origStartSec, right.origStartSec),
    origDurationSec: left.origDurationSec + right.origDurationSec,
    origPitch: avgPitch,
    pitchShift: left.pitchShift + (pitchDiff - (right.origPitch - left.origPitch)) * 0.5,
    envelope: mergeArr(left.envelope, right.envelope),
    waveDetail: mergeArr(left.waveDetail, right.waveDetail),
    sibilanceMask: mergeArr(left.sibilanceMask, right.sibilanceMask),
    driftCurve: mergeArr(driftA, driftB),
    modCurve: mergeArr(left.modCurve, right.modCurve),
    fadeIn: left.fadeIn * splitFrac,
    fadeOut: right.fadeOut * (1 - splitFrac),
    energy: Math.max(left.energy, right.energy),
    harmonics: left.harmonics.map((h, i) => (h + right.harmonics[i]) * 0.5),
    harmonicEq: [...left.harmonicEq],
  };
}

export function resetNoteEdits(note: NoteBlob): NoteBlob {
  return {
    ...note,
    startSec: note.origStartSec,
    durationSec: note.origDurationSec,
    pitchShift: 0,
    driftScale: 1,
    modulationScale: 1,
    formantCents: 0,
    gainDb: 0,
    sibilanceGainDb: 0,
    fadeIn: 0,
    fadeOut: 0,
    attackSpeed: 1,
    harmonicEq: defaultHarmonicEq(),
    muted: false,
  };
}

export function cloneNotes(notes: NoteBlob[]): NoteBlob[] {
  return notes.map((n) => ({
    ...n,
    envelope: [...n.envelope],
    waveDetail: [...n.waveDetail],
    sibilanceMask: [...n.sibilanceMask],
    driftCurve: [...n.driftCurve],
    modCurve: [...n.modCurve],
    harmonics: [...n.harmonics],
    harmonicEq: [...n.harmonicEq],
  }));
}

/**
 * Generates deterministic micro-waveform detail peaks inside an envelope.
 */
export function buildWaveDetail(envelope: number[], seed: number): number[] {
  return envelope.map((e, i) => {
    const ripple = 0.52 + 0.36 * Math.abs(Math.sin((i + 1) * 2.17 + seed * 4.3));
    return clamp(e * ripple, 0.04, 1);
  });
}
