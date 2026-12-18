import type {
  ChordEvent,
  ChordQuality,
  NoteBlob,
  PitchSnapMode,
  ScaleConfig,
  ScaleId,
  TimeGridMode,
} from '../types/melodyne';

export const NOTE_NAMES_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

export const BLACK_KEYS = new Set([1, 3, 6, 8, 10]);

export interface ScaleDefinition {
  id: ScaleId;
  nameUk: string;
  shortUk: string;
  intervals: number[];
}

export const SCALES: ScaleDefinition[] = [
  { id: 'major', nameUk: 'Мажор (іонійський)', shortUk: 'маж', intervals: [0, 2, 4, 5, 7, 9, 11] },
  { id: 'minor', nameUk: 'Натуральний мінор', shortUk: 'мін', intervals: [0, 2, 3, 5, 7, 8, 10] },
  { id: 'harmonic-minor', nameUk: 'Гармонійний мінор', shortUk: 'гарм. мін', intervals: [0, 2, 3, 5, 7, 8, 11] },
  { id: 'dorian', nameUk: 'Дорійський', shortUk: 'дор', intervals: [0, 2, 3, 5, 7, 9, 10] },
  { id: 'mixolydian', nameUk: 'Міксолідійський', shortUk: 'міксо', intervals: [0, 2, 4, 5, 7, 9, 10] },
  { id: 'pentatonic-major', nameUk: 'Мажорна пентатоніка', shortUk: 'пент+', intervals: [0, 2, 4, 7, 9] },
  { id: 'pentatonic-minor', nameUk: 'Мінорна пентатоніка', shortUk: 'пент-', intervals: [0, 3, 5, 7, 10] },
  { id: 'blues', nameUk: 'Блюзова', shortUk: 'блюз', intervals: [0, 3, 5, 6, 7, 10] },
  { id: 'chromatic', nameUk: 'Хроматична', shortUk: 'хром', intervals: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] },
];

export const CHORD_TEMPLATES: { quality: ChordQuality; suffix: string; intervals: number[] }[] = [
  { quality: 'maj', suffix: '', intervals: [0, 4, 7] },
  { quality: 'min', suffix: 'm', intervals: [0, 3, 7] },
  { quality: 'maj7', suffix: 'maj7', intervals: [0, 4, 7, 11] },
  { quality: 'min7', suffix: 'm7', intervals: [0, 3, 7, 10] },
  { quality: '7', suffix: '7', intervals: [0, 4, 7, 10] },
  { quality: 'min9', suffix: 'm9', intervals: [0, 3, 7, 10, 2] },
  { quality: 'sus2', suffix: 'sus2', intervals: [0, 2, 7] },
  { quality: 'sus4', suffix: 'sus4', intervals: [0, 5, 7] },
  { quality: '6', suffix: '6', intervals: [0, 4, 7, 9] },
  { quality: 'dim', suffix: 'dim', intervals: [0, 3, 6] },
  { quality: 'aug', suffix: 'aug', intervals: [0, 4, 8] },
];

export function midiToHz(midi: number, referenceHz = 440): number {
  return referenceHz * Math.pow(2, (midi - 69) / 12);
}

export function hzToMidi(hz: number, referenceHz = 440): number {
  if (hz <= 0) return 60;
  return 69 + 12 * Math.log2(hz / referenceHz);
}

export function isBlackKey(midi: number): boolean {
  const pc = ((Math.round(midi) % 12) + 12) % 12;
  return BLACK_KEYS.has(pc);
}

export function midiToNoteName(midi: number): { name: string; pitchClass: string; octave: number; cents: number } {
  const nearest = Math.round(midi);
  const cents = Math.round((midi - nearest) * 100);
  const pc = ((nearest % 12) + 12) % 12;
  const octave = Math.floor(nearest / 12) - 1;
  const pitchClass = NOTE_NAMES_SHARP[pc];
  return { name: `${pitchClass}${octave}`, pitchClass, octave, cents };
}

export function formatCents(cents: number): string {
  const r = Math.round(cents);
  if (r === 0) return '0 ct';
  return `${r > 0 ? '+' : ''}${r} ct`;
}

export function formatDb(db: number): string {
  if (Math.abs(db) < 0.05) return '0.0 dB';
  return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

export function dbToGain(db: number): number {
  if (db <= -48) return 0;
  return Math.pow(10, db / 20);
}

export function getScaleDef(scaleId: ScaleId): ScaleDefinition {
  return SCALES.find((s) => s.id === scaleId) ?? SCALES[0];
}

export function formatScaleLabel(scale: ScaleConfig): string {
  return `${NOTE_NAMES_SHARP[scale.root]} ${getScaleDef(scale.scaleId).shortUk}`;
}

export function isMidiInScale(midi: number, scale: ScaleConfig): boolean {
  const def = getScaleDef(scale.scaleId);
  const pc = ((Math.round(midi) - scale.root) % 12 + 12) % 12;
  return def.intervals.includes(pc);
}

export function snapMidiToScale(midi: number, scale: ScaleConfig): number {
  const def = getScaleDef(scale.scaleId);
  let best = Math.round(midi);
  let bestDist = Infinity;
  const base = Math.floor(midi);
  for (let m = base - 12; m <= base + 12; m++) {
    const pc = ((m - scale.root) % 12 + 12) % 12;
    if (def.intervals.includes(pc)) {
      const dist = Math.abs(m - midi);
      if (dist < bestDist) {
        bestDist = dist;
        best = m;
      }
    }
  }
  return best;
}

export function snapMidiToChord(midi: number, chord: ChordEvent | undefined): number {
  if (!chord) return Math.round(midi);
  let best = Math.round(midi);
  let bestDist = Infinity;
  const base = Math.floor(midi);
  for (let m = base - 12; m <= base + 12; m++) {
    const pc = ((m - chord.root) % 12 + 12) % 12;
    if (chord.intervals.includes(pc)) {
      const dist = Math.abs(m - midi);
      if (dist < bestDist) {
        bestDist = dist;
        best = m;
      }
    }
  }
  return best;
}

export function getChordAtBeat(chords: ChordEvent[], beat: number): ChordEvent | undefined {
  return chords.find((c) => beat >= c.startBeat - 0.001 && beat < c.endBeat - 0.001);
}

export function snapPitch(
  midi: number,
  mode: PitchSnapMode,
  scale: ScaleConfig,
  chord?: ChordEvent
): number {
  switch (mode) {
    case 'none':
      return midi;
    case 'chromatic':
      return Math.round(midi);
    case 'scale':
      return snapMidiToScale(midi, scale);
    case 'chord':
      return chord ? snapMidiToChord(midi, chord) : snapMidiToScale(midi, scale);
  }
}

export function secToBeat(sec: number, bpm: number): number {
  return (sec * bpm) / 60;
}

export function beatToSec(beat: number, bpm: number): number {
  return (beat * 60) / bpm;
}

export function gridToBeats(grid: TimeGridMode, pxPerBeat = 90): number {
  switch (grid) {
    case 'free':
      return 0;
    case '1':
      return 4;
    case '1/2':
      return 2;
    case '1/4':
      return 1;
    case '1/8':
      return 0.5;
    case '1/16':
      return 0.25;
    case '1/8T':
      return 1 / 3;
    case 'auto':
      if (pxPerBeat < 4) return 32;
      if (pxPerBeat < 8) return 16;
      if (pxPerBeat < 16) return 8;
      if (pxPerBeat < 26) return 4;
      if (pxPerBeat < 42) return 2;
      if (pxPerBeat < 72) return 1;
      if (pxPerBeat < 125) return 0.5;
      return 0.25;
  }
}

export function snapSecToGrid(sec: number, bpm: number, grid: TimeGridMode, pxPerBeat = 90): number {
  const stepBeats = gridToBeats(grid, pxPerBeat);
  if (stepBeats <= 0) return Math.max(0, sec);
  const beat = secToBeat(sec, bpm);
  const snappedBeat = Math.round(beat / stepBeats) * stepBeats;
  return Math.max(0, beatToSec(snappedBeat, bpm));
}

export function formatBarsBeats(sec: number, bpm: number, timeSigNum: number): string {
  const totalBeats = Math.max(0, secToBeat(sec, bpm));
  const bar = Math.floor(totalBeats / timeSigNum) + 1;
  const beatInBar = Math.floor(totalBeats % timeSigNum) + 1;
  const ticks = Math.floor((totalBeats - Math.floor(totalBeats)) * 960);
  return `${String(bar).padStart(3, '0')}.${beatInBar}.${String(ticks).padStart(3, '0')}`;
}

export function formatTimecode(sec: number): string {
  const clamped = Math.max(0, sec);
  const mins = Math.floor(clamped / 60);
  const secs = Math.floor(clamped % 60);
  const hundredths = Math.floor((clamped - Math.floor(clamped)) * 100);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(hundredths).padStart(2, '0')}`;
}

export function makeChordLabel(root: number, quality: ChordQuality): string {
  const tpl = CHORD_TEMPLATES.find((t) => t.quality === quality) ?? CHORD_TEMPLATES[0];
  return `${NOTE_NAMES_SHARP[root]}${tpl.suffix}`;
}

/**
 * Automatic chord recognition (Melodyne 5-style harmonic track analyzer).
 * Groups active non-ghost notes into per-bar (or half-bar) windows and finds the
 * best-matching chord template using duration-, energy-, and bass-weighted chroma.
 */
export function detectChordsFromNotes(
  notes: NoteBlob[],
  bpm: number,
  durationSec: number,
  timeSigNum: number
): ChordEvent[] {
  const active = notes.filter((n) => !n.isGhost && !n.muted).sort((a, b) => a.startSec - b.startSec);
  if (active.length === 0) return [];

  const totalBeats = Math.ceil(secToBeat(durationSec, bpm) / timeSigNum) * timeSigNum;
  const stepBeats = timeSigNum; // 1 bar per chord analysis window
  const raw: ChordEvent[] = [];
  let cursor = 0;

  for (let startBeat = 0; startBeat < totalBeats; startBeat += stepBeats) {
    const endBeat = Math.min(totalBeats, startBeat + stepBeats);
    const wStart = beatToSec(startBeat, bpm);
    const wEnd = beatToSec(endBeat, bpm);

    while (cursor < active.length && active[cursor].startSec + active[cursor].durationSec <= wStart - 0.5) {
      cursor++;
    }

    const chroma = new Float64Array(12);
    let lowestMidi = 127;
    let lowestPc = -1;
    let totalWeight = 0;

    for (let i = Math.max(0, cursor - 12); i < active.length; i++) {
      const note = active[i];
      const nStart = note.startSec;
      if (nStart >= wEnd) break;
      const nEnd = nStart + note.durationSec;
      const overlap = Math.min(wEnd, nEnd) - Math.max(wStart, nStart);
      if (overlap <= 0.02) continue;

      const midi = note.origPitch + note.pitchShift;
      const pc = ((Math.round(midi) % 12) + 12) % 12;
      const gain = dbToGain(note.gainDb);
      const weight = overlap * note.energy * gain * (midi < 54 ? 1.45 : 1.0);
      chroma[pc] += weight;
      totalWeight += weight;

      if (midi < lowestMidi && overlap > 0.12) {
        lowestMidi = midi;
        lowestPc = pc;
      }
    }

    if (totalWeight < 0.04) continue;

    // Count distinct strong pitch classes
    let strongCount = 0;
    for (let i = 0; i < 12; i++) {
      if (chroma[i] > totalWeight * 0.1) strongCount++;
    }

    let bestScore = -Infinity;
    let bestRoot = 0;
    let bestTpl = CHORD_TEMPLATES[0];

    for (let root = 0; root < 12; root++) {
      for (const tpl of CHORD_TEMPLATES) {
        // Avoid over-complex 7/9 chords when only 1-2 pitch classes exist
        if (strongCount < 3 && tpl.intervals.length > 3) continue;
        if (strongCount < 4 && tpl.intervals.length > 4) continue;

        let matched = 0;
        let present = 0;
        for (const iv of tpl.intervals) {
          const v = chroma[(root + iv) % 12] / totalWeight;
          matched += v;
          if (v > 0.06) present++;
        }
        const coverage = present / tpl.intervals.length;
        const unmatched = 1 - matched;
        const bassBonus = root === lowestPc ? 0.22 : 0;
        const rootWeight = (chroma[root] / totalWeight) * 0.18;
        const simplicityBonus = tpl.intervals.length === 3 ? 0.06 : tpl.intervals.length === 4 ? 0.03 : 0;

        const score = matched * 1.15 + coverage * 0.35 - unmatched * 0.55 + bassBonus + rootWeight + simplicityBonus;
        if (score > bestScore) {
          bestScore = score;
          bestRoot = root;
          bestTpl = tpl;
        }
      }
    }

    raw.push({
      id: `chord-${startBeat}`,
      startBeat,
      endBeat,
      root: bestRoot,
      quality: bestTpl.quality,
      label: `${NOTE_NAMES_SHARP[bestRoot]}${bestTpl.suffix}`,
      intervals: [...bestTpl.intervals],
    });
  }

  return raw;
}

/**
 * Estimates musical key/scale using Krumhansl-Schmuckler tonal profiles.
 */
export function detectKeyFromNotes(notes: NoteBlob[], referenceHz = 440): ScaleConfig {
  const active = notes.filter((n) => !n.isGhost && !n.muted);
  if (active.length === 0) {
    return { root: 0, scaleId: 'major', referenceHz };
  }

  const chroma = new Array(12).fill(0);
  for (const n of active) {
    const pc = ((Math.round(n.origPitch + n.pitchShift) % 12) + 12) % 12;
    chroma[pc] += n.durationSec * n.energy;
  }

  const majorProfile = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const minorProfile = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

  const correlate = (profile: number[], root: number) => {
    let sum = 0;
    for (let i = 0; i < 12; i++) {
      sum += chroma[(root + i) % 12] * profile[i];
    }
    return sum;
  };

  let bestScore = -Infinity;
  let bestRoot = 0;
  let bestScale: ScaleId = 'major';

  for (let r = 0; r < 12; r++) {
    const maj = correlate(majorProfile, r);
    if (maj > bestScore) {
      bestScore = maj;
      bestRoot = r;
      bestScale = 'major';
    }
    const min = correlate(minorProfile, r);
    if (min > bestScore) {
      bestScore = min;
      bestRoot = r;
      bestScale = 'minor';
    }
  }

  return { root: bestRoot, scaleId: bestScale, referenceHz };
}

/**
 * Re-harmonizes active notes overlapping a chord to its nearest chord tones.
 */
export function adaptNotesToChord(notes: NoteBlob[], chord: ChordEvent, bpm: number): NoteBlob[] {
  const cStart = beatToSec(chord.startBeat, bpm);
  const cEnd = beatToSec(chord.endBeat, bpm);
  return notes.map((note) => {
    if (note.isGhost || note.muted) return note;
    const mid = note.startSec + note.durationSec * 0.35;
    if (mid >= cStart - 0.01 && mid < cEnd - 0.01) {
      const current = note.origPitch + note.pitchShift;
      const target = snapMidiToChord(current, chord);
      return { ...note, pitchShift: target - note.origPitch };
    }
    return note;
  });
}
