export type AlgorithmType =
  | 'polyphonic-sustain'
  | 'polyphonic-decay'
  | 'melodic'
  | 'percussive'
  | 'universal';

export type InstrumentProfile =
  | 'auto'
  | 'vocal'
  | 'bass'
  | 'piano'
  | 'guitar-acoustic'
  | 'guitar-electric'
  | 'strings-brass'
  | 'drums'
  | 'synth-pad'
  | 'mix';

export type ToolGroupId =
  | 'main'
  | 'pitch'
  | 'formant'
  | 'amplitude'
  | 'time'
  | 'separation';

export type SubToolId =
  | 'main'
  | 'pitch'
  | 'pitch-modulation'
  | 'pitch-drift'
  | 'formant'
  | 'amplitude'
  | 'sibilance'
  | 'fade'
  | 'time'
  | 'attack-speed'
  | 'separation'
  | 'separation-type';

export type PitchSnapMode = 'none' | 'chromatic' | 'scale' | 'chord';

export type TimeGridMode = 'free' | 'auto' | '1' | '1/2' | '1/4' | '1/8' | '1/16' | '1/8T';

export type TimeDisplayMode = 'bars' | 'time';

export type ScaleId =
  | 'custom'
  | 'chromatic'
  | 'major'
  | 'minor'
  | 'harmonic-minor'
  | 'melodic-minor-asc'
  | 'melodic-minor-both'
  | 'major-justonic'
  | 'minor-justonic'
  | 'dorian'
  | 'mixolydian'
  | 'blues'
  | 'phrygian'
  | 'locrian'
  | 'lydian'
  | 'whole-tone'
  | 'diminished-wh'
  | 'diminished-hw'
  | 'bebop'
  | 'pentatonic-major'
  | 'pentatonic-minor'
  | 'pentatonic-major-b3'
  | 'pentatonic-minor-blues'
  | 'bebop-blues'
  | 'pythagorean'
  | 'maqam-rast'
  | 'maqam-saba'
  | 'maqam-bayati'
  | 'maqam-nahawand'
  | 'maqam-hijaz'
  | 'maqam-kurd'
  | 'maqam-huzam'
  | 'bilawal-hindustani'
  | 'bilawal-carnatic'
  | 'kafi-hindustani'
  | 'kafi-carnatic'
  | 'bhairavi-hindustani'
  | 'bhairavi-carnatic'
  | 'kalyan-hindustani'
  | 'kalyan-carnatic'
  | 'khamaj-hindustani'
  | 'khamaj-carnatic'
  | 'asavari-hindustani'
  | 'asavari-carnatic';

export type TemperamentId =
  | 'equal'
  | 'just-major'
  | 'just-minor'
  | 'pythagorean'
  | 'meantone'
  | 'werckmeister3';

export interface ScaleConfig {
  root: number; // 0 = C .. 11 = B
  scaleId: ScaleId;
  referenceHz: number; // default 440
  customIntervals?: number[];
  temperament?: TemperamentId;
}

export interface TempoPoint {
  id: string;
  sec: number;
  bpm: number;
  curve: 'step' | 'linear';
}

export interface ChordEvent {
  id: string;
  startBeat: number;
  endBeat: number;
  root: number; // 0..11
  quality: ChordQuality;
  label: string;
  intervals: number[];
}

export type ChordQuality =
  | 'maj'
  | 'min'
  | 'maj7'
  | 'min7'
  | '7'
  | 'sus2'
  | 'sus4'
  | 'dim'
  | 'aug'
  | '6'
  | 'min9';

export type SeparationStyle = 'soft' | 'hard';

export type VoiceTimbre = 'piano' | 'vocal' | 'guitar' | 'choir' | 'analyzed' | 'perc';

/**
 * Single detected/editable audio note ("blob") inside Melodyne.
 * All time values are in seconds (synced to BPM when beat grids are drawn).
 * All pitch values are fractional MIDI note numbers (e.g. 60.0 = C4, 60.25 = C4 + 25 ct).
 */
export interface NoteBlob {
  id: string;
  /** Original detected start time in seconds (for ghost frame & reset) */
  origStartSec: number;
  /** Original detected duration in seconds */
  origDurationSec: number;
  /** Current edited start time in seconds */
  startSec: number;
  /** Current edited duration in seconds */
  durationSec: number;

  /** Original detected musical pitch center (fractional MIDI) */
  origPitch: number;
  /** Pitch shift applied by the user (in semitones, fractional) */
  pitchShift: number;

  /** Normalized time-series [0..1] amplitude envelope (32–64 samples) */
  envelope: number[];
  /** Raw detected waveform peaks inside blob [-1..1] magnitude profile */
  waveDetail: number[];
  /** Sibilance / unvoiced energy mask [0..1] at each envelope sample */
  sibilanceMask: number[];

  /**
   * Slow pitch drift curve (in semitones relative to origPitch).
   * Scaled by `driftScale` (1.0 = original, 0.0 = completely flattened).
   */
  driftCurve: number[];
  /**
   * Fast pitch modulation / vibrato curve (in semitones relative to drift).
   * Scaled by `modulationScale` (1.0 = original, 0.0 = flat, 2.0 = doubled).
   */
  modCurve: number[];

  driftScale: number; // 0..2, default 1
  modulationScale: number; // 0..2, default 1

  /** Formant shift in cents (-1200..+1200) */
  formantCents: number;
  /** Tonal/overall amplitude gain in dB (-24..+12) */
  gainDb: number;
  /** Unvoiced sibilance balance gain in dB (-24..+12) */
  sibilanceGainDb: number;
  /** Linear fade-in fraction of duration (0..0.45) */
  fadeIn: number;
  /** Linear fade-out fraction of duration (0..0.45) */
  fadeOut: number;
  /** Attack speed factor (0.25 = very slow swell, 1 = normal, 2.5 = snappy) */
  attackSpeed: number;

  /** Peak RMS intensity (0.05..1) detected from source audio */
  energy: number;
  /** 16-harmonic relative spectral amplitudes (index 0 = fundamental, normalized) */
  harmonics: number[];
  /** Optional per-note spectral EQ multiplier (16 floats, default 1.0) */
  harmonicEq: number[];

  /** Synthesis character hint */
  timbre: VoiceTimbre;
  /** Optional voice index (1..6) for polyphonic DNA voicing display */
  voiceIndex: number;
  /** Whether connected via smooth pitch glide to a previous note */
  linkedPrevId?: string | null;
  separationStyle: SeparationStyle;

  /** Whether muted (excluded from playback & export) */
  muted: boolean;
  /** Whether this is a potential/deactivated DNA overtone visible in Note Assignment Mode */
  isGhost: boolean;
  /** Detection salience confidence (0..1) for Note Assignment threshold slider */
  confidence: number;
  /** Vowel character for vocal/choir formant placement */
  vowel?: 'a' | 'e' | 'i' | 'o' | 'u';
}

export interface ViewOptions {
  showChordTrack: boolean;
  showInspector: boolean;
  showPitchCurve: boolean;
  showSibilants: boolean;
  showNoteSeparations: boolean;
  showScaleGrid: boolean;
  showOriginalFrames: boolean;
  showHarmonics: boolean;
}

export type DemoTrackId = 'poly-piano' | 'vocal-lead' | 'poly-guitar' | 'vocal-harmony';

export interface ProjectState {
  name: string;
  sourceId: DemoTrackId | 'uploaded' | 'recorded';
  algorithm: AlgorithmType;
  instrumentProfile?: InstrumentProfile;
  bpm: number;
  timeSigNum: number;
  timeSigDen: number;
  beatPhaseSec?: number;
  tempoMap?: TempoPoint[];
  durationSec: number;
  sampleRate: number;
  scale: ScaleConfig;
  notes: NoteBlob[];
  chords: ChordEvent[];
  globalHarmonicEq: number[]; // 16 multipliers (0..2, default 1)
  detectionThreshold: number; // 0.1..0.9 for Note Assignment Mode
}

export interface TrackItem {
  id: string;
  color: string;
  visible: boolean;
  muted: boolean;
  solo: boolean;
  isReference: boolean;
  project: ProjectState;
  buffer: AudioBuffer | null;
  peaks: Float32Array | null;
}

export interface MacroPitchState {
  pitchCenter: number; // 0..100 %
  pitchDrift: number; // 0..100 %
  snapToScale: boolean;
  snapToChord: boolean;
  musicalWeighting?: boolean;
  applyAllVisibleTracks?: boolean;
}

export interface MacroTimeState {
  grid: Exclude<TimeGridMode, 'free' | 'auto'>;
  intensity: number; // 0..100 %
  quantizeToRef?: boolean;
  applyAllVisibleTracks?: boolean;
}

export interface MacroLevelState {
  makeQuietLouder: number; // 0..100 %
  makeLoudQuieter: number; // 0..100 %
  applyAllVisibleTracks?: boolean;
}
