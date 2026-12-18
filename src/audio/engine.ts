import type { AlgorithmType, NoteBlob, ProjectState } from '../types/melodyne';
import {
  getNoteEditKey,
  isNoteEdited,
  type PolyClusterRender,
  renderPolyphonicCluster,
  renderRealNoteSlice,
  SPLICE_XFADE_SEC,
} from './dspPitchShift';
import { encodeAudioBufferToWav } from './exporters';
import { dbToGain, midiToHz } from './musicTheory';
import { clamp, evaluateNoteEnvelope, evaluateNotePitch, sampleArrayLinear } from './noteUtils';

const VOWEL_FORMANTS: Record<'a' | 'e' | 'i' | 'o' | 'u', [number, number, number]> = {
  a: [730, 1090, 2440],
  e: [530, 1840, 2480],
  i: [270, 2290, 3010],
  o: [570, 840, 2410],
  u: [300, 870, 2240],
};

function createWhiteNoiseBuffer(ctx: BaseAudioContext, seconds = 2): AudioBuffer {
  const len = Math.floor(ctx.sampleRate * seconds);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < len; i++) {
    data[i] = Math.random() * 2 - 1;
  }
  return buf;
}

function createStudioImpulse(ctx: BaseAudioContext, duration = 1.15, decay = 2.8): AudioBuffer {
  const len = Math.floor(ctx.sampleRate * duration);
  const buf = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const data = buf.getChannelData(ch);
    for (let i = 0; i < len; i++) {
      const t = i / len;
      const env = Math.pow(1 - t, decay) * (i < 400 ? i / 400 : 1);
      data[i] = (Math.random() * 2 - 1) * env;
    }
  }
  return buf;
}

function buildPeriodicWave(ctx: BaseAudioContext, harmonics: number[], noteEq: number[], globalEq: number[]): PeriodicWave {
  const count = 17;
  const real = new Float32Array(count);
  const imag = new Float32Array(count);
  for (let k = 1; k < count; k++) {
    const h = harmonics[k - 1] ?? 0;
    const ne = noteEq[k - 1] ?? 1;
    const ge = globalEq[k - 1] ?? 1;
    imag[k] = h * ne * ge;
  }
  return ctx.createPeriodicWave(real, imag, { disableNormalization: false });
}

interface ScheduledVoice {
  stop: () => void;
}

/**
 * Merges sorted [start, end] intervals that touch or fall within `minGap`.
 */
function mergeIntervals(raw: [number, number][], minGap: number): [number, number][] {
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

/**
 * Schedules gain ducking on `param` so the raw original buffer is 1.0 outside `intervals`
 * and smoothly fades to 0.0 inside each [start, end] interval with `xfade` ramps outside.
 */
function scheduleOriginalDucking(
  param: AudioParam,
  intervals: [number, number][],
  xfade: number,
  playStartCtxTime: number,
  offsetSec: number
): void {
  const merged = mergeIntervals(intervals, xfade * 2.2);
  const toCtx = (sec: number) => playStartCtxTime + (sec - offsetSec);

  const gainAt = (sec: number): number => {
    for (const [a, b] of merged) {
      if (sec < a - xfade) return 1;
      if (sec < a) return 1 - (sec - (a - xfade)) / xfade;
      if (sec <= b) return 0;
      if (sec < b + xfade) return (sec - b) / xfade;
    }
    return 1;
  };

  let lastT = playStartCtxTime;
  const initVal = clamp(gainAt(offsetSec), 0, 1);
  param.setValueAtTime(initVal, lastT);

  const safeHold = (val: number, sec: number) => {
    const t = Math.max(lastT + 0.0001, toCtx(sec));
    param.setValueAtTime(val, t);
    lastT = t;
  };
  const safeRamp = (val: number, sec: number) => {
    const t = Math.max(lastT + 0.0001, toCtx(sec));
    param.linearRampToValueAtTime(val, t);
    lastT = t;
  };

  for (const [a, b] of merged) {
    if (b + xfade <= offsetSec + 0.0002) continue;
    if (a - xfade > offsetSec) {
      safeHold(1, a - xfade);
      safeRamp(0, a);
    } else if (a > offsetSec) {
      safeRamp(0, a);
    }
    if (b > offsetSec) {
      safeHold(0, b);
    }
    safeRamp(1, b + xfade);
  }
}

interface PolyClusterDef {
  key: string;
  startSec: number;
  endSec: number;
  notes: NoteBlob[];
}

function buildPolyClusters(
  editedNotes: NoteBlob[],
  globalHarmonicEq: number[],
  algorithm: AlgorithmType,
  referenceHz: number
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
    key: c.notes.map((n) => getNoteEditKey(n, globalHarmonicEq, algorithm, referenceHz)).join('##'),
  }));
}

/**
 * Schedules a single synthetic note for built-in demo sessions (when no real AudioBuffer is loaded)
 * or piano-roll preview clicks.
 */
function scheduleSynthNoteOnContext(
  ctx: BaseAudioContext,
  destination: AudioNode,
  noiseBuffer: AudioBuffer,
  note: NoteBlob,
  playStartCtxTime: number,
  offsetSec: number,
  referenceHz: number,
  globalHarmonicEq: number[],
  useOriginal = false
): ScheduledVoice | null {
  if (!useOriginal && (note.muted || note.isGhost)) return null;
  if (useOriginal && note.isGhost) return null;

  const noteStart = useOriginal ? note.origStartSec : note.startSec;
  const noteDur = useOriginal ? note.origDurationSec : note.durationSec;
  const noteEnd = noteStart + noteDur;

  if (noteEnd <= offsetSec + 0.004) return null;

  const skipSec = Math.max(0, offsetSec - noteStart);
  const remainingSec = noteDur - skipSec;
  if (remainingSec <= 0.008) return null;

  const when = playStartCtxTime + Math.max(0, noteStart - offsetSec);
  const startU = skipSec / noteDur;

  const effectiveNote: NoteBlob = useOriginal
    ? {
        ...note,
        pitchShift: 0,
        driftScale: 1,
        modulationScale: 1,
        formantCents: 0,
        gainDb: 0,
        sibilanceGainDb: 0,
        fadeIn: 0,
        fadeOut: 0,
        attackSpeed: 1,
        harmonicEq: new Array(16).fill(1),
      }
    : note;

  const gEq = useOriginal ? new Array(16).fill(1) : globalHarmonicEq;
  const curveLen = Math.max(8, Math.min(96, Math.ceil(remainingSec * 45)));
  const freqCurve = new Float32Array(curveLen);
  const ampCurve = new Float32Array(curveLen);
  const sibCurve = new Float32Array(curveLen);

  const noteGain = dbToGain(effectiveNote.gainDb) * effectiveNote.energy;
  const sibGain = dbToGain(effectiveNote.sibilanceGainDb) * effectiveNote.energy;
  const timbreLevel =
    effectiveNote.timbre === 'piano'
      ? 0.24
      : effectiveNote.timbre === 'guitar'
      ? 0.22
      : effectiveNote.timbre === 'choir'
      ? 0.16
      : effectiveNote.timbre === 'vocal'
      ? 0.32
      : 0.22;

  let maxSib = 0;
  for (let i = 0; i < curveLen; i++) {
    const u = startU + (1 - startU) * (i / (curveLen - 1));
    const midi = evaluateNotePitch(effectiveNote, u);
    freqCurve[i] = clamp(midiToHz(midi, referenceHz), 28, 12000);
    const env = evaluateNoteEnvelope(effectiveNote, u);
    const sib = sampleArrayLinear(effectiveNote.sibilanceMask, u);
    const tonalMask = 1 - sib * 0.52;
    ampCurve[i] = clamp(env * tonalMask * noteGain * timbreLevel, 0, 1.5);
    const sv = clamp(env * sib * sibGain * (effectiveNote.timbre === 'vocal' ? 0.28 : 0.14), 0, 1.2);
    sibCurve[i] = sv;
    if (sv > maxSib) maxSib = sv;
  }

  ampCurve[0] = 0;
  ampCurve[curveLen - 1] = 0;
  sibCurve[0] = 0;
  sibCurve[curveLen - 1] = 0;

  const stoppers: (() => void)[] = [];

  const osc = ctx.createOscillator();
  const wave = buildPeriodicWave(ctx, effectiveNote.harmonics, effectiveNote.harmonicEq, gEq);
  osc.setPeriodicWave(wave);
  osc.frequency.setValueCurveAtTime(freqCurve, when, remainingSec);

  let osc2: OscillatorNode | null = null;
  if (effectiveNote.timbre === 'piano' || effectiveNote.timbre === 'choir') {
    osc2 = ctx.createOscillator();
    osc2.setPeriodicWave(wave);
    const detuneRatio = effectiveNote.timbre === 'choir' ? 1.0028 : 1.0012;
    const freq2 = new Float32Array(curveLen);
    for (let i = 0; i < curveLen; i++) freq2[i] = clamp(freqCurve[i] * detuneRatio, 28, 12000);
    osc2.frequency.setValueCurveAtTime(freq2, when, remainingSec);
  }

  const voiceGain = ctx.createGain();
  voiceGain.gain.setValueCurveAtTime(ampCurve, when, remainingSec);

  const formantRatio = Math.pow(2, effectiveNote.formantCents / 1200);

  if (effectiveNote.timbre === 'vocal' || effectiveNote.timbre === 'choir') {
    const [f1, f2] = VOWEL_FORMANTS[effectiveNote.vowel ?? 'a'];
    const p1 = ctx.createBiquadFilter();
    p1.type = 'peaking';
    p1.frequency.setValueAtTime(clamp(f1 * formantRatio, 180, 4200), when);
    p1.Q.setValueAtTime(3.2, when);
    p1.gain.setValueAtTime(effectiveNote.timbre === 'vocal' ? 9 : 6, when);

    const p2 = ctx.createBiquadFilter();
    p2.type = 'peaking';
    p2.frequency.setValueAtTime(clamp(f2 * formantRatio, 380, 6200), when);
    p2.Q.setValueAtTime(4.0, when);
    p2.gain.setValueAtTime(effectiveNote.timbre === 'vocal' ? 7 : 4, when);

    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(clamp(4600 * formantRatio, 900, 14000), when);

    osc.connect(p1);
    if (osc2) osc2.connect(p1);
    p1.connect(p2);
    p2.connect(lp);
    lp.connect(voiceGain);
  } else {
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    const baseCut = effectiveNote.timbre === 'guitar' ? 5200 : 3800;
    const startCut = clamp(baseCut * formantRatio * (0.7 + effectiveNote.energy * 0.5), 400, 16000);
    const endCut = clamp(startCut * (effectiveNote.timbre === 'piano' ? 0.28 : 0.36), 280, 9000);
    lp.frequency.setValueAtTime(startCut, when);
    lp.frequency.exponentialRampToValueAtTime(Math.max(120, endCut), when + remainingSec);
    osc.connect(lp);
    if (osc2) osc2.connect(lp);
    lp.connect(voiceGain);
  }

  if (typeof ctx.createStereoPanner === 'function') {
    const pan = ctx.createStereoPanner();
    const panAmt =
      effectiveNote.timbre === 'piano'
        ? clamp(((effectiveNote.origPitch - 60) / 28) * 0.48, -0.48, 0.48)
        : effectiveNote.timbre === 'choir'
        ? clamp((effectiveNote.voiceIndex - 2.5) * 0.26, -0.55, 0.55)
        : 0;
    pan.pan.setValueAtTime(panAmt, when);
    voiceGain.connect(pan);
    pan.connect(destination);
  } else {
    voiceGain.connect(destination);
  }

  osc.start(when);
  osc.stop(when + remainingSec + 0.015);
  stoppers.push(() => {
    try {
      osc.stop();
    } catch {
      /* already stopped */
    }
  });

  if (osc2) {
    osc2.start(when);
    osc2.stop(when + remainingSec + 0.015);
    stoppers.push(() => {
      try {
        osc2?.stop();
      } catch {
        /* already stopped */
      }
    });
  }

  if (maxSib > 0.004 && sibGain > 0.001) {
    const noise = ctx.createBufferSource();
    noise.buffer = noiseBuffer;
    noise.loop = true;

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    const sibFreq = effectiveNote.timbre === 'guitar' ? 3400 : 6200;
    bp.frequency.setValueAtTime(clamp(sibFreq * Math.pow(formantRatio, 0.45), 1800, 11000), when);
    bp.Q.setValueAtTime(effectiveNote.timbre === 'guitar' ? 1.1 : 2.1, when);

    const sGain = ctx.createGain();
    sGain.gain.setValueCurveAtTime(sibCurve, when, remainingSec);

    noise.connect(bp);
    bp.connect(sGain);
    sGain.connect(destination);

    noise.start(when);
    noise.stop(when + remainingSec + 0.015);
    stoppers.push(() => {
      try {
        noise.stop();
      } catch {
        /* already stopped */
      }
    });
  }

  return {
    stop: () => stoppers.forEach((fn) => fn()),
  };
}

function scheduleMetronome(
  ctx: BaseAudioContext,
  destination: AudioNode,
  playStartCtxTime: number,
  offsetSec: number,
  endSec: number,
  bpm: number,
  timeSigNum: number
): ScheduledVoice[] {
  const beatSec = 60 / bpm;
  const firstBeat = Math.ceil((offsetSec - 0.002) / beatSec);
  const lastBeat = Math.floor((endSec + 0.002) / beatSec);
  const voices: ScheduledVoice[] = [];

  for (let b = firstBeat; b <= lastBeat; b++) {
    const sec = b * beatSec;
    if (sec < offsetSec - 0.002) continue;
    const when = playStartCtxTime + (sec - offsetSec);
    const isDownbeat = ((b % timeSigNum) + timeSigNum) % timeSigNum === 0;

    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(isDownbeat ? 1320 : 880, when);
    osc.frequency.exponentialRampToValueAtTime(isDownbeat ? 620 : 440, when + 0.025);

    const g = ctx.createGain();
    g.gain.setValueAtTime(isDownbeat ? 0.18 : 0.11, when);
    g.gain.exponentialRampToValueAtTime(0.0001, when + 0.045);

    osc.connect(g);
    g.connect(destination);
    osc.start(when);
    osc.stop(when + 0.05);
    voices.push({
      stop: () => {
        try {
          osc.stop();
        } catch {
          /* ignore */
        }
      },
    });
  }
  return voices;
}

const MAX_SLICE_CACHE = 360;
const MAX_POLY_CACHE = 120;

export class MelodyneAudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private realAudioBus: GainNode | null = null;
  private dryGain: GainNode | null = null;
  private wetGain: GainNode | null = null;
  private limiter: DynamicsCompressorNode | null = null;
  private analyser: AnalyserNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private meterData = new Float32Array(256);

  private activeVoices: ScheduledVoice[] = [];
  private auditionVoices: ScheduledVoice[] = [];
  private originalBuffer: AudioBuffer | null = null;

  private sliceCache = new Map<string, { key: string; buffer: AudioBuffer; startOffsetSec: number }>();
  private polyCache = new Map<string, PolyClusterRender>();

  private isPlaying = false;
  private playStartCtxTime = 0;
  private playOffsetSec = 0;
  private masterVolume = 0.85;

  public ensureContext(): AudioContext {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx();
      this.noiseBuffer = createWhiteNoiseBuffer(this.ctx, 2);

      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.masterVolume;

      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.smoothingTimeConstant = 0.65;

      // Transparent dry bus for real uploaded / ARA2 / transferred recordings (zero fake reverb!)
      this.realAudioBus = this.ctx.createGain();
      this.realAudioBus.gain.value = 1.0;
      this.realAudioBus.connect(this.masterGain);

      // Synth + light ambience bus strictly for built-in demo tracks and piano-key auditions
      this.dryGain = this.ctx.createGain();
      this.dryGain.gain.value = 0.9;

      const convolver = this.ctx.createConvolver();
      convolver.buffer = createStudioImpulse(this.ctx, 1.2, 2.9);
      this.wetGain = this.ctx.createGain();
      this.wetGain.gain.value = 0.14;

      this.limiter = this.ctx.createDynamicsCompressor();
      this.limiter.threshold.value = -4;
      this.limiter.knee.value = 8;
      this.limiter.ratio.value = 6;
      this.limiter.attack.value = 0.003;
      this.limiter.release.value = 0.12;

      this.dryGain.connect(this.limiter);
      this.dryGain.connect(convolver);
      convolver.connect(this.wetGain);
      this.wetGain.connect(this.limiter);
      this.limiter.connect(this.masterGain);

      this.masterGain.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  public setOriginalBuffer(buffer: AudioBuffer | null): void {
    this.originalBuffer = buffer;
    this.sliceCache.clear();
    this.polyCache.clear();
  }

  public getOriginalBuffer(): AudioBuffer | null {
    return this.originalBuffer;
  }

  public setMasterVolume(volume: number): void {
    this.masterVolume = clamp(volume, 0, 1.25);
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.masterVolume, this.ctx.currentTime, 0.015);
    }
  }

  private getOrRenderSlice(
    ctx: BaseAudioContext,
    note: NoteBlob,
    project: ProjectState
  ): { buffer: AudioBuffer; startOffsetSec: number } {
    const key = getNoteEditKey(note, project.globalHarmonicEq, project.algorithm, project.scale.referenceHz);
    const cached = this.sliceCache.get(note.id);
    if (cached && cached.key === key && cached.buffer.sampleRate === this.originalBuffer!.sampleRate) {
      return cached;
    }
    const rendered = renderRealNoteSlice(
      ctx,
      this.originalBuffer!,
      note,
      project.algorithm,
      project.scale.referenceHz
    );
    if (this.sliceCache.size >= MAX_SLICE_CACHE) {
      const oldest = this.sliceCache.keys().next().value;
      if (oldest) this.sliceCache.delete(oldest);
    }
    this.sliceCache.set(note.id, { key, ...rendered });
    return rendered;
  }

  private getOrRenderPolyCluster(
    ctx: BaseAudioContext,
    cluster: PolyClusterDef,
    project: ProjectState
  ): PolyClusterRender {
    const cached = this.polyCache.get(cluster.key);
    if (cached) return cached;
    const rendered = renderPolyphonicCluster(
      ctx,
      this.originalBuffer!,
      cluster.notes,
      cluster.startSec,
      cluster.endSec,
      project.globalHarmonicEq,
      project.scale.referenceHz
    );
    if (this.polyCache.size >= MAX_POLY_CACHE) {
      const oldest = this.polyCache.keys().next().value;
      if (oldest) this.polyCache.delete(oldest);
    }
    this.polyCache.set(cluster.key, rendered);
    return rendered;
  }

  public startPlayback(
    project: ProjectState,
    offsetSec: number,
    opts: { bypass: boolean; metronome: boolean; loopEndSec?: number }
  ): void {
    this.stopPlayback();
    const ctx = this.ensureContext();
    if (!this.dryGain || !this.noiseBuffer || !this.realAudioBus) return;

    const now = ctx.currentTime + 0.025;
    this.playStartCtxTime = now;
    this.playOffsetSec = Math.max(0, offsetSec);
    this.isPlaying = true;

    const endLimit = opts.loopEndSec ?? project.durationSec;

    if (this.originalBuffer) {
      const orig = this.originalBuffer;
      const playDur = Math.max(0.02, Math.min(orig.duration, endLimit) - this.playOffsetSec);
      const edited = opts.bypass ? [] : project.notes.filter((n) => isNoteEdited(n, project.globalHarmonicEq));

      // Schedule base real-audio buffer (100% dry & bit-transparent outside edited regions)
      const src = ctx.createBufferSource();
      src.buffer = orig;
      const origGain = ctx.createGain();
      const clickGuard = ctx.createGain();
      clickGuard.gain.setValueAtTime(0.001, now);
      clickGuard.gain.linearRampToValueAtTime(1.0, now + 0.006);

      if (edited.length === 0) {
        origGain.gain.setValueAtTime(1.0, now);
      } else if (project.algorithm.startsWith('polyphonic')) {
        const clusters = buildPolyClusters(edited, project.globalHarmonicEq, project.algorithm, project.scale.referenceHz);
        const duckWindows: [number, number][] = clusters.map((c) => [c.startSec, c.endSec]);
        scheduleOriginalDucking(origGain.gain, duckWindows, SPLICE_XFADE_SEC, now, this.playOffsetSec);

        for (const c of clusters) {
          if (c.endSec + SPLICE_XFADE_SEC <= this.playOffsetSec || c.startSec - SPLICE_XFADE_SEC >= endLimit) {
            continue;
          }
          const rendered = this.getOrRenderPolyCluster(ctx, c, project);
          this.scheduleBufferClip(ctx, this.realAudioBus, rendered.buffer, rendered.startSec, now, this.playOffsetSec, endLimit);
        }
      } else {
        const duckWindows: [number, number][] = edited.map((n) => [n.origStartSec, n.origStartSec + n.origDurationSec]);
        scheduleOriginalDucking(origGain.gain, duckWindows, SPLICE_XFADE_SEC, now, this.playOffsetSec);

        for (const n of edited) {
          if (n.muted) continue;
          const clipStart = n.startSec - SPLICE_XFADE_SEC;
          const clipEnd = n.startSec + n.durationSec + SPLICE_XFADE_SEC;
          if (clipEnd <= this.playOffsetSec || clipStart >= endLimit) continue;
          const slice = this.getOrRenderSlice(ctx, n, project);
          this.scheduleBufferClip(
            ctx,
            this.realAudioBus,
            slice.buffer,
            n.startSec - slice.startOffsetSec,
            now,
            this.playOffsetSec,
            endLimit
          );
        }
      }

      src.connect(origGain);
      origGain.connect(clickGuard);
      clickGuard.connect(this.realAudioBus);
      if (this.playOffsetSec < orig.duration - 0.005) {
        src.start(now, this.playOffsetSec, playDur);
        this.activeVoices.push({
          stop: () => {
            try {
              src.stop();
            } catch {
              /* ignore */
            }
          },
        });
      }
    } else {
      // Built-in synthetic demo sessions (no real audio file attached)
      for (const note of project.notes) {
        const voice = scheduleSynthNoteOnContext(
          ctx,
          this.dryGain,
          this.noiseBuffer,
          note,
          now,
          this.playOffsetSec,
          project.scale.referenceHz,
          project.globalHarmonicEq,
          opts.bypass
        );
        if (voice) this.activeVoices.push(voice);
      }
    }

    if (opts.metronome && this.masterGain) {
      const clicks = scheduleMetronome(
        ctx,
        this.masterGain,
        now,
        this.playOffsetSec,
        endLimit,
        project.bpm,
        project.timeSigNum
      );
      this.activeVoices.push(...clicks);
    }
  }

  private scheduleBufferClip(
    ctx: BaseAudioContext,
    destination: AudioNode,
    buffer: AudioBuffer,
    clipStartSec: number,
    playStartCtxTime: number,
    offsetSec: number,
    endLimitSec: number
  ): void {
    const clipEndSec = clipStartSec + buffer.duration;
    if (clipEndSec <= offsetSec + 0.002 || clipStartSec >= endLimitSec) return;
    const skip = Math.max(0, offsetSec - clipStartSec);
    const maxPlay = Math.min(clipEndSec, endLimitSec) - Math.max(offsetSec, clipStartSec);
    if (maxPlay <= 0.003) return;
    const when = playStartCtxTime + Math.max(0, clipStartSec - offsetSec);

    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.connect(destination);
    node.start(when, skip, maxPlay);
    this.activeVoices.push({
      stop: () => {
        try {
          node.stop();
        } catch {
          /* ignore */
        }
      },
    });
  }

  public stopPlayback(): void {
    this.isPlaying = false;
    for (const v of this.activeVoices) {
      v.stop();
    }
    this.activeVoices = [];
  }

  public getCurrentTimeSec(): number {
    if (!this.isPlaying || !this.ctx) return this.playOffsetSec;
    return Math.max(0, this.playOffsetSec + (this.ctx.currentTime - this.playStartCtxTime));
  }

  /**
   * Auditions a note: uses the real recorded audio slice (pitch-shifted to match edits)
   * whenever an audio file is loaded, otherwise plays the demo preview tone.
   */
  public auditionNote(note: NoteBlob, referenceHz = 440, algorithm: AlgorithmType = 'melodic'): void {
    if (!this.originalBuffer || note.isGhost || algorithm.startsWith('polyphonic')) {
      this.auditionPitch(note.origPitch + note.pitchShift, referenceHz, note.timbre === 'analyzed' ? 'piano' : note.timbre);
      return;
    }

    for (const v of this.auditionVoices) v.stop();
    this.auditionVoices = [];

    const ctx = this.ensureContext();
    if (!this.realAudioBus) return;

    const previewDur = clamp(note.origDurationSec, 0.08, 0.28);
    const slice = renderRealNoteSlice(ctx, this.originalBuffer, note, algorithm, referenceHz, previewDur);
    const node = ctx.createBufferSource();
    node.buffer = slice.buffer;
    const g = ctx.createGain();
    g.gain.value = 0.85;
    node.connect(g);
    g.connect(this.realAudioBus);
    const now = ctx.currentTime + 0.004;
    node.start(now);
    this.auditionVoices.push({
      stop: () => {
        try {
          node.stop();
        } catch {
          /* ignore */
        }
      },
    });
  }

  /**
   * Short tactile audition when clicking a piano key or dragging a demo note.
   */
  public auditionPitch(midi: number, referenceHz = 440, timbre: NoteBlob['timbre'] = 'piano', durationSec = 0.22): void {
    for (const v of this.auditionVoices) v.stop();
    this.auditionVoices = [];

    const ctx = this.ensureContext();
    if (!this.dryGain || !this.noiseBuffer) return;

    const previewBlob: NoteBlob = {
      id: 'audition',
      origStartSec: 0,
      origDurationSec: durationSec,
      startSec: 0,
      durationSec,
      origPitch: midi,
      pitchShift: 0,
      envelope: [0, 0.9, 1, 0.82, 0.6, 0.35, 0.14, 0],
      waveDetail: [0, 0.6, 0.8, 0.6, 0.4, 0.25, 0.1, 0],
      sibilanceMask: [0, 0, 0, 0, 0, 0, 0, 0],
      driftCurve: [0, 0, 0, 0],
      modCurve: [0, 0, 0, 0],
      driftScale: 0,
      modulationScale: 0,
      formantCents: 0,
      gainDb: -3,
      sibilanceGainDb: -24,
      fadeIn: 0.04,
      fadeOut: 0.25,
      attackSpeed: 1,
      energy: 0.72,
      harmonics: [1, 0.55, 0.32, 0.18, 0.1, 0.06, 0.03, 0.015, 0.008, 0.004, 0, 0, 0, 0, 0, 0],
      harmonicEq: new Array(16).fill(1),
      timbre: timbre === 'analyzed' ? 'piano' : timbre,
      voiceIndex: 1,
      separationStyle: 'hard',
      muted: false,
      isGhost: false,
      confidence: 1,
    };

    const voice = scheduleSynthNoteOnContext(
      ctx,
      this.dryGain,
      this.noiseBuffer,
      previewBlob,
      ctx.currentTime + 0.005,
      0,
      referenceHz,
      new Array(16).fill(1),
      false
    );
    if (voice) this.auditionVoices.push(voice);
  }

  public getMeterLevel(): number {
    if (!this.analyser || !this.isPlaying) return 0;
    this.analyser.getFloatTimeDomainData(this.meterData);
    let peak = 0;
    for (let i = 0; i < this.meterData.length; i++) {
      const a = Math.abs(this.meterData[i]);
      if (a > peak) peak = a;
    }
    return clamp(peak, 0, 1);
  }

  public async decodeFile(file: File | Blob | ArrayBuffer): Promise<AudioBuffer> {
    const ctx = this.ensureContext();
    const arr = file instanceof ArrayBuffer ? file.slice(0) : await file.arrayBuffer();
    return await ctx.decodeAudioData(arr);
  }

  public async renderToWav(project: ProjectState, bitDepth: 16 | 24, sampleRate: number, bypass: boolean): Promise<Blob> {
    if (this.originalBuffer) {
      const orig = this.originalBuffer;
      const sr = orig.sampleRate;
      const numCh = Math.min(2, orig.numberOfChannels);
      const edited = bypass ? [] : project.notes.filter((n) => isNoteEdited(n, project.globalHarmonicEq));

      let renderedBuf: AudioBuffer;
      if (edited.length === 0) {
        renderedBuf = orig;
      } else {
        const ctx = this.ensureContext();
        let maxEndSec = orig.duration;
        for (const n of edited) {
          if (!n.muted) maxEndSec = Math.max(maxEndSec, n.startSec + n.durationSec + SPLICE_XFADE_SEC);
        }
        const totalLen = Math.ceil(maxEndSec * sr);
        renderedBuf = ctx.createBuffer(numCh, totalLen, sr);
        const outChannels: Float32Array[] = [];
        for (let c = 0; c < numCh; c++) {
          const dst = renderedBuf.getChannelData(c);
          dst.set(orig.getChannelData(c));
          outChannels.push(dst);
        }

        const xfadeSamples = Math.round(SPLICE_XFADE_SEC * sr);
        const applyDuck = (windows: [number, number][]) => {
          const merged = mergeIntervals(windows, SPLICE_XFADE_SEC * 2.2);
          for (const [aSec, bSec] of merged) {
            const a = Math.round(aSec * sr);
            const b = Math.round(bSec * sr);
            for (let i = Math.max(0, a - xfadeSamples); i < Math.min(totalLen, b + xfadeSamples); i++) {
              let g = 0;
              if (i < a) {
                const t = (i - (a - xfadeSamples)) / xfadeSamples;
                g = 0.5 * (1 + Math.cos(t * Math.PI));
              } else if (i > b) {
                const t = (i - b) / xfadeSamples;
                g = 0.5 * (1 - Math.cos(t * Math.PI));
              }
              for (let c = 0; c < numCh; c++) outChannels[c][i] *= g;
            }
          }
        };

        const addClip = (clip: AudioBuffer, startSec: number) => {
          const startIdx = Math.round(startSec * sr);
          const clipLen = clip.length;
          const clipCh = clip.numberOfChannels;
          for (let c = 0; c < numCh; c++) {
            const src = clip.getChannelData(c % clipCh);
            const dst = outChannels[c];
            for (let i = 0; i < clipLen; i++) {
              const oi = startIdx + i;
              if (oi >= 0 && oi < totalLen) dst[oi] += src[i];
            }
          }
        };

        if (project.algorithm.startsWith('polyphonic')) {
          const clusters = buildPolyClusters(edited, project.globalHarmonicEq, project.algorithm, project.scale.referenceHz);
          applyDuck(clusters.map((c) => [c.startSec, c.endSec]));
          for (const c of clusters) {
            const res = this.getOrRenderPolyCluster(ctx, c, project);
            addClip(res.buffer, res.startSec);
          }
        } else {
          applyDuck(edited.map((n) => [n.origStartSec, n.origStartSec + n.origDurationSec]));
          for (const n of edited) {
            if (n.muted) continue;
            const slice = this.getOrRenderSlice(ctx, n, project);
            addClip(slice.buffer, n.startSec - slice.startOffsetSec);
          }
        }

        // Gentle soft-clip guard only if sample exceeds 0.99
        for (let c = 0; c < numCh; c++) {
          const dst = outChannels[c];
          for (let i = 0; i < totalLen; i++) {
            const s = dst[i];
            if (s > 0.99 || s < -0.99) dst[i] = Math.tanh(s);
          }
        }
      }

      if (sampleRate > 0 && Math.abs(sampleRate - renderedBuf.sampleRate) > 1) {
        const offline = new OfflineAudioContext(numCh, Math.ceil(renderedBuf.duration * sampleRate), sampleRate);
        const s = offline.createBufferSource();
        s.buffer = renderedBuf;
        s.connect(offline.destination);
        s.start(0);
        const resampled = await offline.startRendering();
        return encodeAudioBufferToWav(resampled, bitDepth);
      }
      return encodeAudioBufferToWav(renderedBuf, bitDepth);
    }

    // Synthetic demo session offline render
    const totalSec = Math.max(1, project.durationSec + 0.8);
    const offline = new OfflineAudioContext(2, Math.ceil(totalSec * sampleRate), sampleRate);
    const noise = createWhiteNoiseBuffer(offline, 2);

    const dry = offline.createGain();
    dry.gain.value = 0.9;
    const conv = offline.createConvolver();
    conv.buffer = createStudioImpulse(offline, 1.2, 2.9);
    const wet = offline.createGain();
    wet.gain.value = 0.14;
    const lim = offline.createDynamicsCompressor();
    lim.threshold.value = -3;
    lim.ratio.value = 6;

    dry.connect(lim);
    dry.connect(conv);
    conv.connect(wet);
    wet.connect(lim);
    lim.connect(offline.destination);

    for (const note of project.notes) {
      scheduleSynthNoteOnContext(
        offline,
        dry,
        noise,
        note,
        0.02,
        0,
        project.scale.referenceHz,
        project.globalHarmonicEq,
        bypass
      );
    }

    const rendered = await offline.startRendering();
    return encodeAudioBufferToWav(rendered, bitDepth);
  }
}
