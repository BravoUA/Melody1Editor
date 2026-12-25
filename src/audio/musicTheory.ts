import type {
  ChordEvent,
  ChordQuality,
  NoteBlob,
  PitchSnapMode,
  ScaleConfig,
  ScaleId,
  TemperamentId,
  TempoPoint,
  TimeGridMode,
} from '../types/melodyne';

export const NOTE_NAMES_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

export const BLACK_KEYS = new Set([1, 3, 6, 8, 10]);

export type ScaleGroupId = 'basic' | 'jazz' | 'tuning' | 'maqam' | 'indian';

export const SCALE_GROUPS: { id: ScaleGroupId; labelUk: string }[] = [
  { id: 'basic', labelUk: 'Основні' },
  { id: 'jazz', labelUk: 'Лади, джаз і блюз' },
  { id: 'tuning', labelUk: 'Строї' },
  { id: 'maqam', labelUk: 'Маками (Maqam)' },
  { id: 'indian', labelUk: 'Індійські (Hindustani / Carnatic)' },
];

export interface ScaleDefinition {
  id: ScaleId;
  nameUk: string;
  shortUk: string;
  intervals: number[];
  group: ScaleGroupId;
  /** Optional microtonal cent offsets relative to 12-TET for each pitch class above scale.root (length 12). Applied when temperament is 'equal'. */
  centsOffsets?: readonly number[];
}

const JUST_MAJOR_CENTS = [0, 11.7, 3.9, 15.6, -13.7, -2.0, -9.8, 2.0, 13.7, -15.6, -3.9, -11.7] as const;
const JUST_MINOR_CENTS = [0, 11.7, 3.9, 15.6, -13.7, -2.0, -9.8, 2.0, 13.7, -15.6, 17.6, -11.7] as const;
const PYTHAGOREAN_CENTS = [0, -9.8, 3.9, -5.9, 7.8, -2.0, -11.7, 2.0, -7.8, 5.9, -3.9, 9.8] as const;
const CARNATIC_CENTS = [0, 11.7, 3.9, 15.6, -13.7, -2.0, -9.8, 2.0, 13.7, -15.6, -3.9, -11.7] as const;

export const SCALES: ScaleDefinition[] = [
  // Basic
  { id: 'custom', nameUk: 'Власний лад (User Scale)', shortUk: 'власн', intervals: [0, 2, 4, 5, 7, 9, 11], group: 'basic' },
  { id: 'chromatic', nameUk: 'Хроматична', shortUk: 'хром', intervals: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], group: 'basic' },
  { id: 'major', nameUk: 'Мажор (Major)', shortUk: 'маж', intervals: [0, 2, 4, 5, 7, 9, 11], group: 'basic' },
  { id: 'minor', nameUk: 'Натуральний мінор', shortUk: 'мін', intervals: [0, 2, 3, 5, 7, 8, 10], group: 'basic' },
  { id: 'harmonic-minor', nameUk: 'Гармонійний мінор', shortUk: 'гарм. мін', intervals: [0, 2, 3, 5, 7, 8, 11], group: 'basic' },
  { id: 'melodic-minor-asc', nameUk: 'Мелодійний мінор (висх.)', shortUk: 'мел.↑', intervals: [0, 2, 3, 5, 7, 9, 11], group: 'basic' },
  { id: 'melodic-minor-both', nameUk: 'Мелодійний мінор (висх. і низх.)', shortUk: 'мел.↕', intervals: [0, 2, 3, 5, 7, 8, 9, 10, 11], group: 'basic' },
  { id: 'major-justonic', nameUk: 'Major Justonic (чистий)', shortUk: 'маж.J', intervals: [0, 2, 4, 5, 7, 9, 11], group: 'basic', centsOffsets: JUST_MAJOR_CENTS },
  { id: 'minor-justonic', nameUk: 'Minor Justonic (чистий)', shortUk: 'мін.J', intervals: [0, 2, 3, 5, 7, 8, 10], group: 'basic', centsOffsets: JUST_MINOR_CENTS },

  // Modes, Jazz & Blues
  { id: 'dorian', nameUk: 'Дорійський (Dorian)', shortUk: 'дор', intervals: [0, 2, 3, 5, 7, 9, 10], group: 'jazz' },
  { id: 'mixolydian', nameUk: 'Міксолідійський (Mixolydian)', shortUk: 'міксо', intervals: [0, 2, 4, 5, 7, 9, 10], group: 'jazz' },
  { id: 'blues', nameUk: 'Блюзова (Blues)', shortUk: 'блюз', intervals: [0, 3, 5, 6, 7, 10], group: 'jazz' },
  { id: 'phrygian', nameUk: 'Фригійський (Phrygian)', shortUk: 'фриг', intervals: [0, 1, 3, 5, 7, 8, 10], group: 'jazz' },
  { id: 'locrian', nameUk: 'Локрійський (Locrian)', shortUk: 'локр', intervals: [0, 1, 3, 5, 6, 8, 10], group: 'jazz' },
  { id: 'lydian', nameUk: 'Лідійський (Lydian)', shortUk: 'лід', intervals: [0, 2, 4, 6, 7, 9, 11], group: 'jazz' },
  { id: 'whole-tone', nameUk: 'Цілотонова (Whole Tone)', shortUk: 'цілот', intervals: [0, 2, 4, 6, 8, 10], group: 'jazz' },
  { id: 'diminished-wh', nameUk: 'Зменшена (W-H)', shortUk: 'зм.W-H', intervals: [0, 2, 3, 5, 6, 8, 9, 11], group: 'jazz' },
  { id: 'diminished-hw', nameUk: 'Зменшена (H-W)', shortUk: 'зм.H-W', intervals: [0, 1, 3, 4, 6, 7, 9, 10], group: 'jazz' },
  { id: 'bebop', nameUk: 'Бібоп (Bebop)', shortUk: 'бібоп', intervals: [0, 2, 4, 5, 7, 9, 10, 11], group: 'jazz' },
  { id: 'pentatonic-major', nameUk: 'Мажорна пентатоніка', shortUk: 'пент+', intervals: [0, 2, 4, 7, 9], group: 'jazz' },
  { id: 'pentatonic-minor', nameUk: 'Мінорна пентатоніка', shortUk: 'пент-', intervals: [0, 3, 5, 7, 10], group: 'jazz' },
  { id: 'pentatonic-major-b3', nameUk: 'Мажорна пентатоніка з b3', shortUk: 'пент+b3', intervals: [0, 2, 3, 4, 7, 9], group: 'jazz' },
  { id: 'pentatonic-minor-blues', nameUk: 'Мінорна пентатоніка + блюз', shortUk: 'пент-B', intervals: [0, 3, 5, 6, 7, 10], group: 'jazz' },
  { id: 'bebop-blues', nameUk: 'Бібоп + блюз (Bebop + Blues)', shortUk: 'біб+бл', intervals: [0, 2, 3, 4, 5, 6, 7, 9, 10, 11], group: 'jazz' },

  // Historical Tuning
  { id: 'pythagorean', nameUk: 'Піфагорів стрій (Pythagorean)', shortUk: 'піфаг', intervals: [0, 2, 4, 5, 7, 9, 11], group: 'tuning', centsOffsets: PYTHAGOREAN_CENTS },

  // Arabic Maqamat (with quarter-tone microtonal offsets)
  {
    id: 'maqam-rast',
    nameUk: 'Maqam Rast (Rast-Rast)',
    shortUk: 'Раст',
    intervals: [0, 2, 4, 5, 7, 9, 11],
    group: 'maqam',
    centsOffsets: [0, 0, 0, 0, -50, 0, 0, 0, 0, 0, 0, -50],
  },
  {
    id: 'maqam-saba',
    nameUk: 'Maqam Saba',
    shortUk: 'Саба',
    intervals: [0, 2, 3, 4, 7, 8, 10],
    group: 'maqam',
    centsOffsets: [0, 0, -50, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  },
  {
    id: 'maqam-bayati',
    nameUk: 'Maqam Bayati',
    shortUk: 'Баяті',
    intervals: [0, 2, 3, 5, 7, 8, 10],
    group: 'maqam',
    centsOffsets: [0, 0, -50, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  },
  {
    id: 'maqam-nahawand',
    nameUk: 'Maqam Nahawand',
    shortUk: 'Нахав',
    intervals: [0, 2, 3, 5, 7, 8, 11],
    group: 'maqam',
  },
  {
    id: 'maqam-hijaz',
    nameUk: 'Maqam Hijaz',
    shortUk: 'Хіджаз',
    intervals: [0, 1, 4, 5, 7, 8, 10],
    group: 'maqam',
  },
  {
    id: 'maqam-kurd',
    nameUk: 'Maqam Kurd',
    shortUk: 'Курд',
    intervals: [0, 1, 3, 5, 7, 8, 10],
    group: 'maqam',
  },
  {
    id: 'maqam-huzam',
    nameUk: 'Maqam Huzam',
    shortUk: 'Хузам',
    intervals: [0, 2, 4, 5, 8, 9, 11],
    group: 'maqam',
    centsOffsets: [0, 0, -50, 0, -50, -50, 0, 0, -50, -50, 0, -50],
  },

  // Indian Thaats & Melakarta equivalents (Hindustani & Carnatic)
  { id: 'bilawal-hindustani', nameUk: 'Bilawal (Hindustani)', shortUk: 'Білав.H', intervals: [0, 2, 4, 5, 7, 9, 11], group: 'indian' },
  { id: 'bilawal-carnatic', nameUk: 'Bilawal (Carnatic)', shortUk: 'Білав.C', intervals: [0, 2, 4, 5, 7, 9, 11], group: 'indian', centsOffsets: CARNATIC_CENTS },
  { id: 'kafi-hindustani', nameUk: 'Kafi (Hindustani)', shortUk: 'Кафі.H', intervals: [0, 2, 3, 5, 7, 9, 10], group: 'indian' },
  { id: 'kafi-carnatic', nameUk: 'Kafi (Carnatic)', shortUk: 'Кафі.C', intervals: [0, 2, 3, 5, 7, 9, 10], group: 'indian', centsOffsets: CARNATIC_CENTS },
  { id: 'bhairavi-hindustani', nameUk: 'Bhairavi (Hindustani)', shortUk: 'Бхайр.H', intervals: [0, 1, 3, 5, 7, 8, 10], group: 'indian' },
  { id: 'bhairavi-carnatic', nameUk: 'Bhairavi (Carnatic)', shortUk: 'Бхайр.C', intervals: [0, 2, 3, 5, 7, 8, 10], group: 'indian', centsOffsets: CARNATIC_CENTS },
  { id: 'kalyan-hindustani', nameUk: 'Kalyan (Hindustani)', shortUk: 'Кальян.H', intervals: [0, 2, 4, 6, 7, 9, 11], group: 'indian' },
  { id: 'kalyan-carnatic', nameUk: 'Kalyan (Carnatic)', shortUk: 'Кальян.C', intervals: [0, 2, 4, 6, 7, 9, 11], group: 'indian', centsOffsets: CARNATIC_CENTS },
  { id: 'khamaj-hindustani', nameUk: 'Khamaj (Hindustani)', shortUk: 'Кхамадж.H', intervals: [0, 2, 4, 5, 7, 9, 10], group: 'indian' },
  { id: 'khamaj-carnatic', nameUk: 'Khamaj (Carnatic)', shortUk: 'Кхамадж.C', intervals: [0, 2, 4, 5, 7, 9, 10], group: 'indian', centsOffsets: CARNATIC_CENTS },
  { id: 'asavari-hindustani', nameUk: 'Asavari (Hindustani)', shortUk: 'Асав.H', intervals: [0, 2, 3, 5, 7, 8, 10], group: 'indian' },
  { id: 'asavari-carnatic', nameUk: 'Asavari (Carnatic)', shortUk: 'Асав.C', intervals: [0, 2, 3, 5, 7, 8, 10], group: 'indian', centsOffsets: CARNATIC_CENTS },
];

export interface TemperamentDefinition {
  id: TemperamentId;
  nameUk: string;
  /** Cent offsets relative to 12-TET for each pitch class above scale.root (length 12). */
  offsetsCents: readonly number[];
}

export const TEMPERAMENTS: TemperamentDefinition[] = [
  { id: 'equal', nameUk: 'Рівномірна (12-TET)', offsetsCents: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  {
    id: 'just-major',
    nameUk: 'Чистий мажор (Just)',
    offsetsCents: [0, 11.7, 3.9, 15.6, -13.7, -2.0, -9.8, 2.0, 13.7, -15.6, -3.9, -11.7],
  },
  {
    id: 'just-minor',
    nameUk: 'Чистий мінор (Just)',
    offsetsCents: [0, 11.7, 3.9, 15.6, -13.7, -2.0, -9.8, 2.0, 13.7, -15.6, 17.6, -11.7],
  },
  {
    id: 'pythagorean',
    nameUk: 'Піфагорів стрій',
    offsetsCents: [0, -9.8, 3.9, -5.9, 7.8, -2.0, -11.7, 2.0, -7.8, 5.9, -3.9, 9.8],
  },
  {
    id: 'meantone',
    nameUk: 'Середньотоновий (1/4)',
    offsetsCents: [0, -24.0, -6.8, 10.3, -13.7, 3.4, -20.5, -3.4, -27.4, -10.3, 6.8, -17.1],
  },
  {
    id: 'werckmeister3',
    nameUk: 'Веркмайстер III',
    offsetsCents: [0, -9.8, -7.8, -5.9, -9.8, -2.0, -11.7, -3.9, -7.8, -11.7, -3.9, -7.8],
  },
];

export function getTemperamentOffsetCents(midi: number, scale: ScaleConfig): number {
  const rel = ((Math.round(midi) - scale.root) % 12 + 12) % 12;
  const id = scale.temperament ?? 'equal';
  if (id === 'equal') {
    const def = SCALES.find((s) => s.id === scale.scaleId);
    return def?.centsOffsets?.[rel] ?? 0;
  }
  const tpl = TEMPERAMENTS.find((t) => t.id === id);
  if (!tpl) return 0;
  return tpl.offsetsCents[rel] ?? 0;
}

export function midiToHzWithScale(midi: number, scale: ScaleConfig): number {
  const offset = getTemperamentOffsetCents(midi, scale) / 100;
  return midiToHz(midi + offset, scale.referenceHz);
}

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

export function getScaleIntervals(scale: ScaleConfig): number[] {
  if (scale.scaleId === 'custom' && scale.customIntervals && scale.customIntervals.length > 0) {
    return scale.customIntervals;
  }
  return getScaleDef(scale.scaleId).intervals;
}

export function formatScaleLabel(scale: ScaleConfig): string {
  return `${NOTE_NAMES_SHARP[scale.root]} ${getScaleDef(scale.scaleId).shortUk}`;
}

export function isMidiInScale(midi: number, scale: ScaleConfig): boolean {
  const intervals = getScaleIntervals(scale);
  const pc = ((Math.round(midi) - scale.root) % 12 + 12) % 12;
  return intervals.includes(pc);
}

export function snapMidiToScale(midi: number, scale: ScaleConfig): number {
  const intervals = getScaleIntervals(scale);
  let best = Math.round(midi);
  let bestDist = Infinity;
  const base = Math.floor(midi);
  for (let m = base - 12; m <= base + 12; m++) {
    const pc = ((m - scale.root) % 12 + 12) % 12;
    if (intervals.includes(pc)) {
      const target = m + getTemperamentOffsetCents(m, scale) / 100;
      const dist = Math.abs(target - midi);
      if (dist < bestDist) {
        bestDist = dist;
        best = target;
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

export function getBpmAtSec(sec: number, baseBpm: number, tempoMap?: TempoPoint[]): number {
  if (!tempoMap || tempoMap.length === 0) return baseBpm;
  const sorted = [...tempoMap].sort((a, b) => a.sec - b.sec);
  if (sec <= sorted[0].sec) return sorted[0].bpm;
  for (let i = 0; i < sorted.length - 1; i++) {
    const cur = sorted[i];
    const next = sorted[i + 1];
    if (sec >= cur.sec && sec < next.sec) {
      if (cur.curve === 'linear' && next.sec > cur.sec) {
        const t = (sec - cur.sec) / (next.sec - cur.sec);
        return cur.bpm + (next.bpm - cur.bpm) * t;
      }
      return cur.bpm;
    }
  }
  return sorted[sorted.length - 1].bpm;
}

export function secToBeatWithMap(sec: number, baseBpm: number, tempoMap?: TempoPoint[], beatPhaseSec = 0): number {
  const rel = sec - beatPhaseSec;
  if (!tempoMap || tempoMap.length === 0) return (rel * baseBpm) / 60;
  if (rel <= 0) return (rel * tempoMap[0].bpm) / 60;
  const sorted = [...tempoMap].sort((a, b) => a.sec - b.sec);
  let beats = 0;
  let prevSec = 0;
  let prevBpm = sorted[0].sec <= 0 ? sorted[0].bpm : baseBpm;
  let prevCurve: 'step' | 'linear' = sorted[0].sec <= 0 ? sorted[0].curve : 'step';

  for (const pt of sorted) {
    if (pt.sec <= 0) continue;
    const segEnd = Math.min(sec, pt.sec);
    if (segEnd > prevSec) {
      const avgBpm = prevCurve === 'linear' ? (prevBpm + pt.bpm) * 0.5 : prevBpm;
      beats += ((segEnd - prevSec) * avgBpm) / 60;
      prevSec = segEnd;
    }
    if (sec <= pt.sec) return beats;
    prevBpm = pt.bpm;
    prevCurve = pt.curve;
  }
  if (sec > prevSec) {
    beats += ((sec - prevSec) * prevBpm) / 60;
  }
  return beats;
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

export function snapSecToGrid(
  sec: number,
  bpm: number,
  grid: TimeGridMode,
  pxPerBeat = 90,
  beatPhaseSec = 0
): number {
  const stepBeats = gridToBeats(grid, pxPerBeat);
  if (stepBeats <= 0) return Math.max(0, sec);
  const beat = secToBeat(sec - beatPhaseSec, bpm);
  const snappedBeat = Math.round(beat / stepBeats) * stepBeats;
  return Math.max(0, beatPhaseSec + beatToSec(snappedBeat, bpm));
}

export function formatBarsBeats(sec: number, bpm: number, timeSigNum: number, beatPhaseSec = 0): string {
  const totalBeats = Math.max(0, secToBeat(sec - beatPhaseSec, bpm));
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
  timeSigNum: number,
  beatPhaseSec = 0
): ChordEvent[] {
  const active = notes.filter((n) => !n.isGhost && !n.muted).sort((a, b) => a.startSec - b.startSec);
  if (active.length === 0) return [];

  const totalBeats = Math.ceil(secToBeat(Math.max(0, durationSec - beatPhaseSec), bpm) / timeSigNum) * timeSigNum;
  const stepBeats = timeSigNum; // 1 bar per chord analysis window
  const raw: ChordEvent[] = [];
  let cursor = 0;

  for (let startBeat = 0; startBeat < totalBeats; startBeat += stepBeats) {
    const endBeat = Math.min(totalBeats, startBeat + stepBeats);
    const wStart = beatPhaseSec + beatToSec(startBeat, bpm);
    const wEnd = beatPhaseSec + beatToSec(endBeat, bpm);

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
 * Extracts a custom scale directly from the actual pitch classes present in the audio.
 */
export function extractScaleFromNotes(
  notes: NoteBlob[],
  referenceHz = 440,
  temperament: TemperamentId = 'equal'
): ScaleConfig {
  const active = notes.filter((n) => !n.isGhost && !n.muted);
  if (active.length === 0) {
    return { root: 0, scaleId: 'custom', referenceHz, customIntervals: [0, 2, 4, 5, 7, 9, 11], temperament };
  }
  const detected = detectKeyFromNotes(active, referenceHz);
  const chroma = new Array<number>(12).fill(0);
  let total = 0;
  for (const n of active) {
    const pc = ((Math.round(n.origPitch + n.pitchShift) % 12) + 12) % 12;
    const w = Math.max(0.05, n.durationSec) * Math.max(0.1, n.energy);
    chroma[pc] += w;
    total += w;
  }
  const intervals: number[] = [0];
  for (let i = 1; i < 12; i++) {
    const pc = (detected.root + i) % 12;
    if (chroma[pc] >= total * 0.035) {
      intervals.push(i);
    }
  }
  return {
    root: detected.root,
    scaleId: 'custom',
    referenceHz,
    customIntervals: intervals.length >= 2 ? intervals : [0, 2, 4, 5, 7, 9, 11],
    temperament,
  };
}

/**
 * Re-harmonizes active notes overlapping a chord to its nearest chord tones.
 */
export function adaptNotesToChord(notes: NoteBlob[], chord: ChordEvent, bpm: number, beatPhaseSec = 0): NoteBlob[] {
  const cStart = beatPhaseSec + beatToSec(chord.startBeat, bpm);
  const cEnd = beatPhaseSec + beatToSec(chord.endBeat, bpm);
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
