import { AlgorithmType, InstrumentProfile } from '../types/melodyne';

export interface InstrumentProfileConfig {
  id: InstrumentProfile;
  label: string;
  shortLabel: string;
  description: string;
  recommendedAlgorithm: AlgorithmType;
  minMidi: number;
  maxMidi: number;
  minHz: number;
  maxHz: number;
  hpCutoffHz: number;
  yinWin22k: 1024 | 2048;
  polyFftSize: 4096 | 8192;
  /** String stiffness / inharmonicity coefficient B in f_h = h*f0*sqrt(1 + B*h^2) */
  inharmonicityB: number;
  /** Protect unvoiced vocal sibilants/breaths from pitch detection and shifting */
  useSibilanceProtection: boolean;
  /** Multiplier for adaptive re-attack flux threshold (lower = more sensitive splits) */
  reattackSensitivity: number;
  /** Maximum concurrent polyphonic voices per frame */
  maxPolyVoices: number;
  /** Use median-filter HPSS + phase-locked PV for universal/pad/mix shifting */
  useHpss: boolean;
  /** Default formant preservation behavior */
  defaultFormantPreserve: boolean;
  /** Link L/R phase delta in stereo polyphonic DNA rendering */
  useStereoLinkedPhase: boolean;
  /** Estimate reference A4 tuning during analysis */
  autoTuneA4: boolean;
  /** Minimum rms energy floor multiplier for onset/note acceptance */
  rmsGateMultiplier: number;
  /** Prefer soft shared-harmonic division instead of greedy subtraction */
  sharedHarmonicSoftness: number;
  /** Vocal-only cepstral lifter override (false = gentler/wider instrument envelope) */
  isVocalEnvelope: boolean;
  /** Suggested MIDI pitch center when creating percussion lanes */
  percussiveMode: boolean;
}

export const INSTRUMENT_PROFILE_LIST: InstrumentProfileConfig[] = [
  {
    id: 'auto',
    label: 'Авто (розумний вибір)',
    shortLabel: 'Авто',
    description: 'Автоматично визначає тип сигналу (вокал, інструмент, поліфонія, ударні).',
    recommendedAlgorithm: 'melodic',
    minMidi: 24,
    maxMidi: 96,
    minHz: 31,
    maxHz: 2100,
    hpCutoffHz: 32,
    yinWin22k: 2048,
    polyFftSize: 4096,
    inharmonicityB: 0.00012,
    useSibilanceProtection: true,
    reattackSensitivity: 1.0,
    maxPolyVoices: 8,
    useHpss: true,
    defaultFormantPreserve: true,
    useStereoLinkedPhase: true,
    autoTuneA4: true,
    rmsGateMultiplier: 1.0,
    sharedHarmonicSoftness: 0.65,
    isVocalEnvelope: true,
    percussiveMode: false,
  },
  {
    id: 'vocal',
    label: 'Вокал',
    shortLabel: 'Вокал',
    description: 'Формантний захист, сибілянти (с/ш/ч), точне вібрато і плавні слайди.',
    recommendedAlgorithm: 'melodic',
    minMidi: 36,
    maxMidi: 88,
    minHz: 62,
    maxHz: 1350,
    hpCutoffHz: 55,
    yinWin22k: 1024,
    polyFftSize: 4096,
    inharmonicityB: 0,
    useSibilanceProtection: true,
    reattackSensitivity: 1.05,
    maxPolyVoices: 4,
    useHpss: false,
    defaultFormantPreserve: true,
    useStereoLinkedPhase: true,
    autoTuneA4: true,
    rmsGateMultiplier: 1.0,
    sharedHarmonicSoftness: 0.45,
    isVocalEnvelope: true,
    percussiveMode: false,
  },
  {
    id: 'bass',
    label: 'Бас (4–5 струн)',
    shortLabel: 'Бас',
    description: 'Розширений низ до B0 (31 Гц), довге вікно YIN та м’який фільтр 24 Гц.',
    recommendedAlgorithm: 'melodic',
    minMidi: 23,
    maxMidi: 67,
    minHz: 29,
    maxHz: 420,
    hpCutoffHz: 24,
    yinWin22k: 2048,
    polyFftSize: 8192,
    inharmonicityB: 0.00018,
    useSibilanceProtection: false,
    reattackSensitivity: 1.0,
    maxPolyVoices: 4,
    useHpss: false,
    defaultFormantPreserve: false,
    useStereoLinkedPhase: true,
    autoTuneA4: true,
    rmsGateMultiplier: 0.9,
    sharedHarmonicSoftness: 0.65,
    isVocalEnvelope: false,
    percussiveMode: false,
  },
  {
    id: 'piano',
    label: 'Фортепіано / Rhodes',
    shortLabel: 'Піаніно',
    description: '8192-FFT для щільних нижніх акордів, урахування негармонічності струн і стерео-фази.',
    recommendedAlgorithm: 'polyphonic-decay',
    minMidi: 21,
    maxMidi: 100,
    minHz: 27,
    maxHz: 2700,
    hpCutoffHz: 25,
    yinWin22k: 2048,
    polyFftSize: 8192,
    inharmonicityB: 0.00038,
    useSibilanceProtection: false,
    reattackSensitivity: 0.9,
    maxPolyVoices: 10,
    useHpss: true,
    defaultFormantPreserve: false,
    useStereoLinkedPhase: true,
    autoTuneA4: true,
    rmsGateMultiplier: 0.85,
    sharedHarmonicSoftness: 0.72,
    isVocalEnvelope: false,
    percussiveMode: false,
  },
  {
    id: 'guitar-acoustic',
    label: 'Акустична гітара',
    shortLabel: 'Акуст. гітара',
    description: 'Негармонічність струн, захист щипка медіатора від хибного детектора сибілянтів.',
    recommendedAlgorithm: 'polyphonic-decay',
    minMidi: 36,
    maxMidi: 92,
    minHz: 62,
    maxHz: 1750,
    hpCutoffHz: 45,
    yinWin22k: 2048,
    polyFftSize: 8192,
    inharmonicityB: 0.00024,
    useSibilanceProtection: false,
    reattackSensitivity: 0.88,
    maxPolyVoices: 8,
    useHpss: true,
    defaultFormantPreserve: false,
    useStereoLinkedPhase: true,
    autoTuneA4: true,
    rmsGateMultiplier: 0.85,
    sharedHarmonicSoftness: 0.72,
    isVocalEnvelope: false,
    percussiveMode: false,
  },
  {
    id: 'guitar-electric',
    label: 'Електрогітара',
    shortLabel: 'Електрогітара',
    description: 'Стійка до яскравого перегрузу й флажолетів; без пропусків кадрів на атаках.',
    recommendedAlgorithm: 'polyphonic-sustain',
    minMidi: 36,
    maxMidi: 96,
    minHz: 62,
    maxHz: 2100,
    hpCutoffHz: 45,
    yinWin22k: 2048,
    polyFftSize: 8192,
    inharmonicityB: 0.00014,
    useSibilanceProtection: false,
    reattackSensitivity: 0.95,
    maxPolyVoices: 8,
    useHpss: true,
    defaultFormantPreserve: false,
    useStereoLinkedPhase: true,
    autoTuneA4: true,
    rmsGateMultiplier: 0.82,
    sharedHarmonicSoftness: 0.7,
    isVocalEnvelope: false,
    percussiveMode: false,
  },
  {
    id: 'strings-brass',
    label: 'Струнні / духові',
    shortLabel: 'Струнні/духові',
    description: 'Широкий діапазон, м’яка атака смичка/духового, стерео-зв’язана фаза.',
    recommendedAlgorithm: 'polyphonic-sustain',
    minMidi: 31,
    maxMidi: 98,
    minHz: 46,
    maxHz: 2400,
    hpCutoffHz: 35,
    yinWin22k: 2048,
    polyFftSize: 8192,
    inharmonicityB: 0.00004,
    useSibilanceProtection: false,
    reattackSensitivity: 1.15,
    maxPolyVoices: 10,
    useHpss: true,
    defaultFormantPreserve: false,
    useStereoLinkedPhase: true,
    autoTuneA4: true,
    rmsGateMultiplier: 0.82,
    sharedHarmonicSoftness: 0.72,
    isVocalEnvelope: false,
    percussiveMode: false,
  },
  {
    id: 'drums',
    label: 'Ударні / перкусія',
    shortLabel: 'Ударні',
    description: 'Мультибенд-транзієнти (бочка/малий/хет) з рознесенням по частотній висоті.',
    recommendedAlgorithm: 'percussive',
    minMidi: 32,
    maxMidi: 84,
    minHz: 45,
    maxHz: 1100,
    hpCutoffHz: 28,
    yinWin22k: 1024,
    polyFftSize: 4096,
    inharmonicityB: 0,
    useSibilanceProtection: false,
    reattackSensitivity: 0.85,
    maxPolyVoices: 1,
    useHpss: false,
    defaultFormantPreserve: false,
    useStereoLinkedPhase: true,
    autoTuneA4: false,
    rmsGateMultiplier: 0.9,
    sharedHarmonicSoftness: 0.5,
    isVocalEnvelope: false,
    percussiveMode: true,
  },
  {
    id: 'synth-pad',
    label: 'Синт / пед',
    shortLabel: 'Синт/пед',
    description: 'HPSS-розділення гармонік і транзієнтів для чистих довгих педів без фленджингу.',
    recommendedAlgorithm: 'universal',
    minMidi: 24,
    maxMidi: 98,
    minHz: 31,
    maxHz: 2400,
    hpCutoffHz: 28,
    yinWin22k: 2048,
    polyFftSize: 8192,
    inharmonicityB: 0,
    useSibilanceProtection: false,
    reattackSensitivity: 1.2,
    maxPolyVoices: 10,
    useHpss: true,
    defaultFormantPreserve: false,
    useStereoLinkedPhase: true,
    autoTuneA4: true,
    rmsGateMultiplier: 0.8,
    sharedHarmonicSoftness: 0.72,
    isVocalEnvelope: false,
    percussiveMode: false,
  },
  {
    id: 'mix',
    label: 'Повний мікс',
    shortLabel: 'Мікс',
    description: 'Фазово-узгоджений HPSS-зсув для цілих міксів, лупів і підгруп.',
    recommendedAlgorithm: 'universal',
    minMidi: 24,
    maxMidi: 96,
    minHz: 30,
    maxHz: 2100,
    hpCutoffHz: 25,
    yinWin22k: 2048,
    polyFftSize: 8192,
    inharmonicityB: 0.00008,
    useSibilanceProtection: false,
    reattackSensitivity: 1.05,
    maxPolyVoices: 10,
    useHpss: true,
    defaultFormantPreserve: false,
    useStereoLinkedPhase: true,
    autoTuneA4: true,
    rmsGateMultiplier: 0.9,
    sharedHarmonicSoftness: 0.7,
    isVocalEnvelope: false,
    percussiveMode: false,
  },
];

export const INSTRUMENT_PROFILE_MAP: Record<InstrumentProfile, InstrumentProfileConfig> =
  INSTRUMENT_PROFILE_LIST.reduce(
    (acc, cfg) => {
      acc[cfg.id] = cfg;
      return acc;
    },
    {} as Record<InstrumentProfile, InstrumentProfileConfig>,
  );

export function getInstrumentProfileConfig(
  profile?: InstrumentProfile | null,
  fallbackAlgorithm?: AlgorithmType,
): InstrumentProfileConfig {
  if (profile && INSTRUMENT_PROFILE_MAP[profile]) {
    return INSTRUMENT_PROFILE_MAP[profile];
  }
  if (fallbackAlgorithm === 'percussive') return INSTRUMENT_PROFILE_MAP.drums;
  if (fallbackAlgorithm === 'polyphonic-decay') return INSTRUMENT_PROFILE_MAP.piano;
  if (fallbackAlgorithm === 'polyphonic-sustain') return INSTRUMENT_PROFILE_MAP['strings-brass'];
  if (fallbackAlgorithm === 'universal') return INSTRUMENT_PROFILE_MAP.mix;
  return INSTRUMENT_PROFILE_MAP.auto;
}

export function resolveEffectiveProfile(
  profile: InstrumentProfile | undefined,
  detectedAlgorithm: AlgorithmType,
): InstrumentProfileConfig {
  const base = getInstrumentProfileConfig(profile, detectedAlgorithm);
  if (base.id !== 'auto') return base;
  if (detectedAlgorithm === 'percussive') return INSTRUMENT_PROFILE_MAP.drums;
  if (detectedAlgorithm === 'polyphonic-decay') return INSTRUMENT_PROFILE_MAP.piano;
  if (detectedAlgorithm === 'polyphonic-sustain') return INSTRUMENT_PROFILE_MAP['strings-brass'];
  if (detectedAlgorithm === 'universal') return INSTRUMENT_PROFILE_MAP.mix;
  return INSTRUMENT_PROFILE_MAP.vocal;
}
