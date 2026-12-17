import type { DemoTrackId, NoteBlob, ProjectState, VoiceTimbre } from '../types/melodyne';
import { beatToSec, detectChordsFromNotes } from './musicTheory';
import { buildWaveDetail, clamp, defaultHarmonicEq } from './noteUtils';

export interface DemoMeta {
  id: DemoTrackId;
  title: string;
  subtitle: string;
}

export const DEMO_TRACKS: DemoMeta[] = [
  {
    id: 'poly-piano',
    title: 'Поліфонічне піаніно',
    subtitle: 'DNA · Am9 – Fmaj7 – Cmaj7 – E7',
  },
  {
    id: 'vocal-lead',
    title: 'Лід-вокал (сухий)',
    subtitle: 'Мелодійний · вібрато та сибілянти',
  },
  {
    id: 'poly-guitar',
    title: 'Акустична гітара',
    subtitle: 'DNA затухання · перебір G маж',
  },
  {
    id: 'vocal-harmony',
    title: 'Вокальний квартет',
    subtitle: 'DNA · 4-голосна гармонія',
  },
];

const HARMONICS: Record<VoiceTimbre, number[]> = {
  piano: [1.0, 0.56, 0.34, 0.22, 0.14, 0.09, 0.055, 0.035, 0.022, 0.015, 0.01, 0.007, 0.005, 0.003, 0.002, 0.001],
  vocal: [1.0, 0.78, 0.62, 0.45, 0.36, 0.26, 0.18, 0.13, 0.09, 0.06, 0.04, 0.025, 0.016, 0.01, 0.006, 0.004],
  guitar: [1.0, 0.84, 0.66, 0.52, 0.39, 0.29, 0.22, 0.16, 0.12, 0.09, 0.065, 0.048, 0.035, 0.025, 0.018, 0.012],
  choir: [1.0, 0.62, 0.38, 0.24, 0.15, 0.1, 0.06, 0.04, 0.025, 0.015, 0.01, 0.006, 0.004, 0.002, 0.001, 0.001],
  analyzed: [1.0, 0.55, 0.32, 0.2, 0.12, 0.08, 0.05, 0.03, 0.02, 0.01, 0.008, 0.005, 0.003, 0.002, 0.001, 0.001],
  perc: [1.0, 0.72, 0.52, 0.42, 0.3, 0.25, 0.2, 0.15, 0.12, 0.09, 0.07, 0.05, 0.04, 0.03, 0.02, 0.01],
};

function makeEnvelope(type: 'piano' | 'vocal' | 'guitar' | 'choir', count = 36, seed = 1): number[] {
  const out = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    const u = i / (count - 1);
    let v = 0;
    if (type === 'piano') {
      const atk = u < 0.06 ? u / 0.06 : 1;
      const dec = Math.exp(-Math.max(0, u - 0.06) * 2.15) * 0.78 + 0.22 * (1 - u);
      const rel = u > 0.9 ? (1 - u) / 0.1 : 1;
      v = atk * dec * rel;
    } else if (type === 'guitar') {
      const atk = u < 0.04 ? u / 0.04 : 1;
      const dec = Math.exp(-Math.max(0, u - 0.04) * 3.1) * 0.88 + 0.12 * (1 - u);
      const rel = u > 0.92 ? (1 - u) / 0.08 : 1;
      v = atk * dec * rel;
    } else if (type === 'vocal') {
      const atk = u < 0.12 ? Math.pow(u / 0.12, 0.8) : 1;
      const swell = 0.78 + 0.22 * Math.sin(u * Math.PI) + 0.06 * Math.sin(u * 11 + seed);
      const rel = u > 0.82 ? Math.pow((1 - u) / 0.18, 1.1) : 1;
      v = atk * swell * rel;
    } else {
      const atk = u < 0.22 ? Math.pow(u / 0.22, 1.2) : 1;
      const swell = 0.82 + 0.18 * Math.sin(u * Math.PI);
      const rel = u > 0.8 ? (1 - u) / 0.2 : 1;
      v = atk * swell * rel;
    }
    out[i] = clamp(v, 0.04, 1);
  }
  return out;
}

function makeCurves(
  count: number,
  opts: {
    scoopStart?: number; // semitones at u=0
    fallEnd?: number; // semitones at u=1
    arch?: number;
    vibDepth?: number; // semitones
    vibRate?: number; // Hz
    durSec: number;
    vibDelay?: number; // 0..1
    seed?: number;
  }
): { driftCurve: number[]; modCurve: number[] } {
  const driftCurve = new Array<number>(count);
  const modCurve = new Array<number>(count);
  const { scoopStart = 0, fallEnd = 0, arch = 0, vibDepth = 0, vibRate = 5.4, durSec, vibDelay = 0.22, seed = 0 } = opts;

  for (let i = 0; i < count; i++) {
    const u = i / (count - 1);
    const scoop = scoopStart * Math.exp(-u * 6.5);
    const fall = fallEnd * Math.exp(-(1 - u) * 5.8);
    const arc = arch * Math.sin(u * Math.PI) * 0.5;
    const micro = Math.sin(u * 4.2 + seed) * 0.015 * (Math.abs(scoopStart) + Math.abs(arch) > 0.02 ? 1 : 0.2);
    driftCurve[i] = scoop + fall + arc + micro;

    const vibEnv = u < vibDelay ? 0 : Math.min(1, (u - vibDelay) / 0.25) * (u > 0.9 ? (1 - u) / 0.1 : 1);
    modCurve[i] = Math.sin(u * durSec * vibRate * Math.PI * 2 + seed) * vibDepth * vibEnv;
  }
  return { driftCurve, modCurve };
}

function makeSibilance(
  count: number,
  leadSib = 0,
  trailSib = 0,
  leadLen = 0.16,
  trailLen = 0.18
): number[] {
  const out = new Array<number>(count).fill(0);
  for (let i = 0; i < count; i++) {
    const u = i / (count - 1);
    if (leadSib > 0 && u < leadLen) {
      out[i] = Math.max(out[i], leadSib * Math.sin((u / leadLen) * Math.PI));
    }
    if (trailSib > 0 && u > 1 - trailLen) {
      out[i] = Math.max(out[i], trailSib * Math.sin(((1 - u) / trailLen) * Math.PI));
    }
  }
  return out;
}

function createBlob(params: {
  id: string;
  startBeat: number;
  durBeats: number;
  bpm: number;
  midi: number;
  centsOffset?: number;
  energy: number;
  timbre: VoiceTimbre;
  voiceIndex: number;
  scoopStart?: number;
  fallEnd?: number;
  arch?: number;
  vibDepth?: number;
  vibRate?: number;
  leadSib?: number;
  trailSib?: number;
  leadSibLen?: number;
  trailSibLen?: number;
  linkedPrevId?: string | null;
  vowel?: 'a' | 'e' | 'i' | 'o' | 'u';
  isGhost?: boolean;
  confidence?: number;
  seed?: number;
}): NoteBlob {
  const count = 36;
  const startSec = beatToSec(params.startBeat, params.bpm);
  const durationSec = beatToSec(params.durBeats, params.bpm);
  const seed = params.seed ?? params.startBeat * 3.7 + params.midi * 0.5;
  const envType = params.timbre === 'analyzed' || params.timbre === 'perc' ? 'piano' : params.timbre;
  const envelope = makeEnvelope(envType, count, seed);
  const { driftCurve, modCurve } = makeCurves(count, {
    scoopStart: params.scoopStart ?? 0,
    fallEnd: params.fallEnd ?? 0,
    arch: params.arch ?? 0,
    vibDepth: params.vibDepth ?? 0,
    vibRate: params.vibRate ?? 5.4,
    durSec: durationSec,
    seed,
  });

  // Slightly tailor harmonics for register realism (lower piano strings carry richer upper partials)
  const baseH = HARMONICS[params.timbre];
  const regFactor = clamp((76 - params.midi) / 36, -0.35, 0.5);
  const harmonics = baseH.map((h, idx) =>
    idx === 0 ? 1 : clamp(h * Math.pow(1 + regFactor * 0.25, Math.min(idx, 6)), 0.001, 1)
  );

  return {
    id: params.id,
    origStartSec: startSec,
    origDurationSec: durationSec,
    startSec,
    durationSec,
    origPitch: params.midi + (params.centsOffset ?? 0) / 100,
    pitchShift: 0,
    envelope,
    waveDetail: buildWaveDetail(envelope, seed),
    sibilanceMask: makeSibilance(
      count,
      params.leadSib ?? 0,
      params.trailSib ?? 0,
      params.leadSibLen ?? 0.15,
      params.trailSibLen ?? 0.18
    ),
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
    energy: params.energy,
    harmonics,
    harmonicEq: defaultHarmonicEq(),
    timbre: params.timbre,
    voiceIndex: params.voiceIndex,
    linkedPrevId: params.linkedPrevId ?? null,
    separationStyle: params.timbre === 'vocal' || params.timbre === 'choir' ? 'soft' : 'hard',
    muted: false,
    isGhost: params.isGhost ?? false,
    confidence: params.confidence ?? (params.isGhost ? 0.22 : 0.92),
    vowel: params.vowel,
  };
}

export function buildDemoProject(id: DemoTrackId): ProjectState {
  if (id === 'poly-piano') {
    const bpm = 92;
    const notes: NoteBlob[] = [];
    let n = 1;

    // 4-bar lush cinematic piano progression: Am9 -> Fmaj7 -> Cmaj7 -> E7 (plus 1 ghost overtone per bar for Note Assignment Mode)
    const chords: { bar: number; tones: { m: number; off: number; e: number; v: number; delay?: number; dur?: number }[]; ghost: number }[] = [
      {
        bar: 0,
        tones: [
          { m: 45, off: -3, e: 0.88, v: 1, delay: 0.0, dur: 3.85 }, // A2
          { m: 52, off: 4, e: 0.68, v: 2, delay: 0.03, dur: 3.8 }, // E3
          { m: 60, off: -6, e: 0.78, v: 3, delay: 0.05, dur: 3.75 }, // C4
          { m: 62, off: 5, e: 0.58, v: 4, delay: 0.08, dur: 3.7 }, // D4 (slightly quirky 11th/9th sparkle -> E4/B4)
          { m: 64, off: -2, e: 0.72, v: 5, delay: 0.1, dur: 3.68 }, // E4
          { m: 71, off: 3, e: 0.76, v: 6, delay: 0.5, dur: 1.45 }, // B4
          { m: 72, off: -4, e: 0.82, v: 6, delay: 2.0, dur: 0.95 }, // C5
          { m: 76, off: 6, e: 0.86, v: 6, delay: 3.0, dur: 0.9 }, // E5
        ],
        ghost: 57, // A3 octave overtone
      },
      {
        bar: 1,
        tones: [
          { m: 41, off: -2, e: 0.9, v: 1, delay: 0.0, dur: 3.85 }, // F2
          { m: 48, off: 3, e: 0.7, v: 2, delay: 0.03, dur: 3.8 }, // C3
          { m: 57, off: -5, e: 0.76, v: 3, delay: 0.06, dur: 3.75 }, // A3
          { m: 60, off: 2, e: 0.68, v: 4, delay: 0.09, dur: 3.7 }, // C4
          { m: 64, off: -11, e: 0.74, v: 5, delay: 0.12, dur: 3.65 }, // E4 (noticeably slightly flat for demo)
          { m: 74, off: 4, e: 0.8, v: 6, delay: 0.02, dur: 1.9 }, // D5
          { m: 72, off: -3, e: 0.78, v: 6, delay: 2.0, dur: 1.85 }, // C5
        ],
        ghost: 53,
      },
      {
        bar: 2,
        tones: [
          { m: 48, off: 1, e: 0.9, v: 1, delay: 0.0, dur: 3.85 }, // C3
          { m: 55, off: -4, e: 0.72, v: 2, delay: 0.03, dur: 3.8 }, // G3
          { m: 59, off: 5, e: 0.74, v: 3, delay: 0.06, dur: 3.75 }, // B3
          { m: 64, off: 18, e: 0.78, v: 4, delay: 0.09, dur: 3.7 }, // E4 (sharp +18ct — easy to spot & tweak!)
          { m: 67, off: -2, e: 0.66, v: 5, delay: 0.12, dur: 3.65 }, // G4
          { m: 71, off: 2, e: 0.82, v: 6, delay: 1.0, dur: 1.45 }, // B4
          { m: 72, off: -2, e: 0.84, v: 6, delay: 2.5, dur: 1.38 }, // C5
        ],
        ghost: 60,
      },
      {
        bar: 3,
        tones: [
          { m: 40, off: -3, e: 0.92, v: 1, delay: 0.0, dur: 3.88 }, // E2
          { m: 52, off: 2, e: 0.72, v: 2, delay: 0.03, dur: 3.82 }, // E3
          { m: 56, off: -8, e: 0.76, v: 3, delay: 0.06, dur: 3.78 }, // G#3
          { m: 62, off: 4, e: 0.74, v: 4, delay: 0.09, dur: 3.72 }, // D4
          { m: 64, off: -1, e: 0.68, v: 5, delay: 0.12, dur: 3.68 }, // E4
          { m: 68, off: 6, e: 0.8, v: 6, delay: 0.02, dur: 1.9 }, // G#4
          { m: 71, off: -4, e: 0.84, v: 6, delay: 2.0, dur: 1.85 }, // B4
        ],
        ghost: 64,
      },
    ];

    // Swap D4 -> B3 in bar 0 so Am9 is super harmonious
    chords[0].tones[3] = { m: 59, off: 5, e: 0.66, v: 4, delay: 0.08, dur: 3.7 };

    for (const c of chords) {
      const baseBeat = c.bar * 4;
      for (const t of c.tones) {
        notes.push(
          createBlob({
            id: `pp-${n++}`,
            startBeat: baseBeat + (t.delay ?? 0),
            durBeats: t.dur ?? 3.8,
            bpm,
            midi: t.m,
            centsOffset: t.off,
            energy: t.e,
            timbre: 'piano',
            voiceIndex: t.v,
            arch: (t.off / 100) * 0.25,
            leadSib: 0.26,
            leadSibLen: 0.06,
          })
        );
      }
      // Subtle sub-threshold harmonic ghost visible in Note Assignment Mode
      notes.push(
        createBlob({
          id: `pp-g-${c.bar}`,
          startBeat: baseBeat + 0.05,
          durBeats: 2.6,
          bpm,
          midi: c.ghost,
          centsOffset: 2,
          energy: 0.28,
          timbre: 'piano',
          voiceIndex: 6,
          isGhost: true,
          confidence: 0.22,
        })
      );
    }

    const durationSec = beatToSec(16, bpm);
    const chordsDetected = detectChordsFromNotes(notes, bpm, durationSec, 4);
    return {
      name: 'Поліфонічне піаніно (DNA)',
      sourceId: 'poly-piano',
      algorithm: 'polyphonic-sustain',
      bpm,
      timeSigNum: 4,
      timeSigDen: 4,
      durationSec,
      sampleRate: 48000,
      scale: { root: 9, scaleId: 'minor', referenceHz: 440 }, // A minor
      notes,
      chords: chordsDetected,
      globalHarmonicEq: defaultHarmonicEq(),
      detectionThreshold: 0.32,
    };
  }

  if (id === 'vocal-lead') {
    const bpm = 104;
    const phrase: {
      b: number;
      d: number;
      m: number;
      off: number;
      e: number;
      scoop?: number;
      fall?: number;
      arch?: number;
      vib?: number;
      ls?: number;
      ts?: number;
      vowel: 'a' | 'e' | 'i' | 'o' | 'u';
      link?: boolean;
    }[] = [
      { b: 0.5, d: 1.3, m: 62, off: -28, e: 0.72, scoop: -0.75, vib: 0.14, ls: 0.85, vowel: 'a' }, // D4 (slightly flat + "s" onset)
      { b: 1.85, d: 0.9, m: 65, off: 16, e: 0.84, scoop: -0.25, arch: 0.12, vib: 0.08, vowel: 'e', link: true }, // F4
      { b: 2.8, d: 1.1, m: 69, off: 24, e: 0.94, scoop: -0.35, fall: -0.2, vib: 0.22, ts: 0.75, vowel: 'a', link: true }, // A4 (sharp + vibrant)

      { b: 4.25, d: 0.7, m: 67, off: -14, e: 0.58, scoop: 0.18, vib: 0.06, ls: 0.65, vowel: 'o' }, // G4 (quieter note for Leveling macro!)
      { b: 5.0, d: 0.85, m: 65, off: -22, e: 0.62, arch: -0.1, vib: 0.1, vowel: 'i', link: true }, // F4
      { b: 5.9, d: 1.85, m: 64, off: 19, e: 0.88, scoop: -0.2, fall: -0.35, vib: 0.28, ts: 0.9, vowel: 'e', link: true }, // E4 (strong vibrato + "s" tail)

      { b: 8.5, d: 0.9, m: 65, off: -19, e: 0.68, scoop: -0.45, vib: 0.1, ls: 0.78, vowel: 'u' }, // F4
      { b: 9.45, d: 0.95, m: 67, off: 12, e: 0.78, arch: 0.15, vib: 0.12, vowel: 'o', link: true }, // G4
      { b: 10.45, d: 1.4, m: 70, off: 32, e: 0.98, scoop: -0.4, vib: 0.3, ts: 0.68, vowel: 'a', link: true }, // Bb4 (loudest peak, sharp +32ct)

      { b: 12.15, d: 0.8, m: 69, off: -11, e: 0.74, scoop: 0.22, vib: 0.1, ls: 0.55, vowel: 'e' }, // A4
      { b: 13.0, d: 0.75, m: 67, off: 15, e: 0.54, vib: 0.08, vowel: 'o', link: true }, // G4 (quiet)
      { b: 13.8, d: 1.95, m: 62, off: -24, e: 0.82, scoop: -0.5, fall: -0.42, vib: 0.26, ts: 0.88, vowel: 'a', link: true }, // D4
    ];

    const notes: NoteBlob[] = [];
    phrase.forEach((p, idx) => {
      notes.push(
        createBlob({
          id: `vl-${idx + 1}`,
          startBeat: p.b,
          durBeats: p.d,
          bpm,
          midi: p.m,
          centsOffset: p.off,
          energy: p.e,
          timbre: 'vocal',
          voiceIndex: 1,
          scoopStart: p.scoop ?? 0,
          fallEnd: p.fall ?? 0,
          arch: p.arch ?? 0,
          vibDepth: p.vib ?? 0.12,
          vibRate: 5.5 + (idx % 3) * 0.25,
          leadSib: p.ls ?? 0,
          trailSib: p.ts ?? 0,
          leadSibLen: 0.18,
          trailSibLen: 0.2,
          linkedPrevId: p.link && idx > 0 ? `vl-${idx}` : null,
          vowel: p.vowel,
        })
      );
    });

    const durationSec = beatToSec(16, bpm);
    return {
      name: 'Лід-вокал (сухий дубль)',
      sourceId: 'vocal-lead',
      algorithm: 'melodic',
      bpm,
      timeSigNum: 4,
      timeSigDen: 4,
      durationSec,
      sampleRate: 48000,
      scale: { root: 2, scaleId: 'minor', referenceHz: 440 }, // D minor
      notes,
      chords: detectChordsFromNotes(notes, bpm, durationSec, 4),
      globalHarmonicEq: defaultHarmonicEq(),
      detectionThreshold: 0.3,
    };
  }

  if (id === 'poly-guitar') {
    const bpm = 100;
    const notes: NoteBlob[] = [];
    let n = 1;
    // Fingerstyle G -> Em -> C -> D7 ringing arpeggios
    const bars: number[][] = [
      [43, 50, 55, 59, 62, 59, 55, 67], // G
      [40, 47, 52, 55, 59, 55, 52, 64], // Em
      [48, 52, 55, 60, 64, 60, 55, 67], // C
      [50, 57, 62, 66, 60, 62, 66, 69], // D7
    ];

    bars.forEach((pattern, barIdx) => {
      pattern.forEach((midi, step) => {
        const isBass = step === 0;
        const startBeat = barIdx * 4 + step * 0.5 + (step % 2 === 1 ? 0.02 : 0);
        const durBeats = isBass ? 3.6 : 1.75;
        const detune = ((barIdx * 7 + step * 11) % 19) - 9;
        notes.push(
          createBlob({
            id: `pg-${n++}`,
            startBeat,
            durBeats,
            bpm,
            midi,
            centsOffset: detune,
            energy: isBass ? 0.88 : 0.62 + (step === 4 || step === 7 ? 0.16 : 0),
            timbre: 'guitar',
            voiceIndex: (step % 5) + 1,
            scoopStart: 0.14, // realistic slight sharp string pluck attack
            leadSib: 0.55,
            leadSibLen: 0.08,
          })
        );
      });
    });

    const durationSec = beatToSec(16, bpm);
    return {
      name: 'Акустична гітара (DNA)',
      sourceId: 'poly-guitar',
      algorithm: 'polyphonic-decay',
      bpm,
      timeSigNum: 4,
      timeSigDen: 4,
      durationSec,
      sampleRate: 48000,
      scale: { root: 7, scaleId: 'major', referenceHz: 440 }, // G major
      notes,
      chords: detectChordsFromNotes(notes, bpm, durationSec, 4),
      globalHarmonicEq: defaultHarmonicEq(),
      detectionThreshold: 0.3,
    };
  }

  // vocal-harmony: 4-part a-cappella choir (C -> G -> Am -> F)
  const bpm = 84;
  const voices: { bar: number; satb: number[]; vowel: 'a' | 'e' | 'i' | 'o' | 'u' }[] = [
    { bar: 0, satb: [48, 55, 60, 64], vowel: 'a' }, // C
    { bar: 1, satb: [43, 55, 59, 62], vowel: 'o' }, // G
    { bar: 2, satb: [45, 52, 60, 64], vowel: 'u' }, // Am
    { bar: 3, satb: [41, 53, 57, 65], vowel: 'a' }, // F
  ];
  const notes: NoteBlob[] = [];
  let n = 1;
  voices.forEach((v, bi) => {
    v.satb.forEach((midi, vi) => {
      const detune = ((bi * 13 + vi * 17) % 27) - 13;
      notes.push(
        createBlob({
          id: `vh-${n++}`,
          startBeat: v.bar * 4 + vi * 0.03,
          durBeats: 3.85,
          bpm,
          midi,
          centsOffset: detune,
          energy: vi === 3 ? 0.78 : vi === 0 ? 0.8 : 0.62,
          timbre: 'choir',
          voiceIndex: vi + 1,
          scoopStart: -0.18 + (vi % 2) * 0.1,
          vibDepth: 0.11 + vi * 0.03,
          vibRate: 5.0 + vi * 0.25,
          leadSib: 0.28,
          leadSibLen: 0.1,
          vowel: v.vowel,
        })
      );
    });
  });

  const durationSec = beatToSec(16, bpm);
  return {
    name: 'Вокальний квартет (DNA)',
    sourceId: 'vocal-harmony',
    algorithm: 'polyphonic-sustain',
    bpm,
    timeSigNum: 4,
    timeSigDen: 4,
    durationSec,
    sampleRate: 48000,
    scale: { root: 0, scaleId: 'major', referenceHz: 440 }, // C major
    notes,
    chords: detectChordsFromNotes(notes, bpm, durationSec, 4),
    globalHarmonicEq: defaultHarmonicEq(),
    detectionThreshold: 0.3,
  };
}
