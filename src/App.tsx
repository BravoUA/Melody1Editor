import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  Circle,
  Clock,
  Download,
  FolderOpen,
  Layers,
  Mic,
  Pause,
  Play,
  Redo2,
  RefreshCw,
  Repeat,
  SkipBack,
  SlidersHorizontal,
  Square,
  Undo2,
  Wrench,
} from 'lucide-react';
import type {
  AlgorithmType,
  ChordQuality,
  DemoTrackId,
  InstrumentProfile,
  MacroLevelState,
  MacroPitchState,
  MacroTimeState,
  NoteBlob,
  PitchSnapMode,
  ProjectState,
  ScaleConfig,
  SubToolId,
  TempoPoint,
  TimeDisplayMode,
  TimeGridMode,
  ToolGroupId,
  TrackItem,
  ViewOptions,
} from './types/melodyne';
import { buildDemoProject, DEMO_TRACKS } from './audio/demoTracks';
import { getNoteEditKey, isNoteEdited, SPLICE_XFADE_SEC } from './audio/dspPitchShift';
import { computeMinimapPeaks, dspWorkerClient } from './audio/dspWorkerClient';
import { MelodyneAudioEngine } from './audio/engine';
import { getInstrumentProfileConfig, INSTRUMENT_PROFILE_LIST } from './audio/instrumentProfiles';
import {
  encodeNotesToMidi,
  encodeProjectToCompactJson,
  encodeProjectToJson,
  parseProjectJson,
  triggerBlobDownload,
} from './audio/exporters';
import {
  fetchHostAudio,
  fetchHostState,
  hasPotentialWebViewHost,
  isJuceHost,
  sendHostCommand,
  sendJuceBypass,
  sendJuceRenderedAudioChunked,
} from './audio/juceBridge';
import { buildVst3AraSourceZip } from './audio/vst3Package';
import bravoUaLogo from './assets/images/bravoua_new_melodyne_logo_1798551757265.jpg';
import {
  adaptNotesToChord,
  beatToSec,
  CHORD_TEMPLATES,
  detectChordsFromNotes,
  detectKeyFromNotes,
  formatBarsBeats,
  formatScaleLabel,
  formatTimecode,
  getChordAtBeat,
  makeChordLabel,
  secToBeat,
  snapMidiToChord,
  snapMidiToScale,
  snapPitch,
  snapSecToGrid,
} from './audio/musicTheory';
import { clamp, cloneNotes, computeMusicallyWeightedPitch, lerp, resetNoteEdits } from './audio/noteUtils';
import { ExportModal } from './components/ExportModal';
import { InspectorPanel } from './components/InspectorPanel';
import { type ActiveMacroId, MacroPopover } from './components/MacroPopover';
import { NoteEditorStage } from './components/NoteEditorStage';
import { TempoMapPopover } from './components/TempoMapPopover';
import { renderSubToolIcon } from './components/ToolIcons';
import { TracksPanel } from './components/TracksPanel';

interface ToolGroupDef {
  id: ToolGroupId;
  hotkey: string;
  label: string;
  items: { id: SubToolId; label: string; hint: string }[];
}

const TOOL_GROUPS: ToolGroupDef[] = [
  {
    id: 'main',
    hotkey: '1',
    label: 'Головний',
    items: [{ id: 'main', label: 'Головний інструмент', hint: 'Висота по центру, тривалість за краями' }],
  },
  {
    id: 'pitch',
    hotkey: '2',
    label: 'Висота',
    items: [
      { id: 'pitch', label: 'Висота ноти', hint: 'Тягніть вгору/вниз (Alt — плавно в центах)' },
      { id: 'pitch-modulation', label: 'Модуляція (вібрато)', hint: 'Зменшити або підсилити глибину вібрато' },
      { id: 'pitch-drift', label: 'Дрейф висоти', hint: 'Вирівняти плавання інтонації всередині ноти' },
    ],
  },
  {
    id: 'formant',
    hotkey: '3',
    label: 'Форманти',
    items: [{ id: 'formant', label: 'Зсув формант', hint: 'Зміна тембрального забарвлення без зміни висоти' }],
  },
  {
    id: 'amplitude',
    hotkey: '4',
    label: 'Амплітуда',
    items: [
      { id: 'amplitude', label: 'Гучність ноти', hint: 'Корекція рівня окремої ноти' },
      { id: 'sibilance', label: 'Баланс сибілянтів', hint: 'Окреме керування шиплячими та приголосними' },
      { id: 'fade', label: 'Фейди (вхід/вихід)', hint: 'Плавне наростання та затухання ноти' },
    ],
  },
  {
    id: 'time',
    hotkey: '5',
    label: 'Таймінг',
    items: [
      { id: 'time', label: 'Час і розтягнення', hint: 'Зсув початку або довжини ноти' },
      { id: 'attack-speed', label: 'Швидкість атаки', hint: 'М’яка або різка атака ноти' },
    ],
  },
  {
    id: 'separation',
    hotkey: '6',
    label: 'Розділення',
    items: [
      { id: 'separation', label: 'Розділити / об’єднати', hint: 'Клік — розрізати, подвійний клік — з’єднати' },
      { id: 'separation-type', label: 'Тип переходу', hint: 'М’який (легато) або жорсткий поділ' },
    ],
  },
];

const ALGORITHMS: { id: AlgorithmType; label: string; desc: string }[] = [
  { id: 'polyphonic-sustain', label: 'DNA Поліфонічний (сустейн)', desc: 'Піаніно, орган, струнні, хор, педи' },
  { id: 'polyphonic-decay', label: 'DNA Поліфонічний (затухання)', desc: 'Акустична/електрогітара, арфа, щипкові' },
  { id: 'melodic', label: 'Мелодійний (моно)', desc: 'Вокал, саксофон, флейта, соло-інструменти' },
  { id: 'percussive', label: 'Перкусійний', desc: 'Ударні, бітбокс, ритмічні партії' },
  { id: 'universal', label: 'Універсальний', desc: 'Мікси та складний матеріал' },
];

type OpenMenuId = 'file' | 'edit' | 'algorithm' | 'view' | null;

const MAX_HISTORY = 45;

const TRACK_COLORS = ['#E26D28', '#4FA6E0', '#62C082', '#C586F2', '#E6B44C', '#E06C75'];

function quantizeNotesToRef(
  notes: NoteBlob[],
  refNotes: NoteBlob[],
  amount: number,
  targetIds?: Set<string>
): NoteBlob[] {
  const onsets = refNotes
    .filter((n) => !n.isGhost && !n.muted)
    .map((n) => n.startSec)
    .sort((a, b) => a - b);
  if (onsets.length === 0) return notes;

  return notes.map((n) => {
    if (n.isGhost || (targetIds && targetIds.size > 0 && !targetIds.has(n.id))) return n;
    let best = n.startSec;
    let bestDist = 0.5;
    for (const onset of onsets) {
      const dist = Math.abs(onset - n.startSec);
      if (dist < bestDist) {
        bestDist = dist;
        best = onset;
      }
      if (onset - n.startSec > bestDist) break;
    }
    return bestDist < 0.5 ? { ...n, startSec: lerp(n.startSec, best, amount) } : n;
  });
}

function createEmptyDawProject(): ProjectState {
  return {
    name: 'Очікування аудіо з DAW',
    sourceId: 'uploaded',
    algorithm: 'melodic',
    instrumentProfile: 'auto',
    bpm: 120,
    timeSigNum: 4,
    timeSigDen: 4,
    durationSec: 16,
    sampleRate: 48000,
    scale: { root: 0, scaleId: 'chromatic', referenceHz: 440 },
    notes: [],
    chords: [],
    globalHarmonicEq: new Array(16).fill(1),
    detectionThreshold: 0.25,
  };
}

export default function App() {
  const engineRef = useRef<MelodyneAudioEngine | null>(null);
  if (!engineRef.current) {
    engineRef.current = new MelodyneAudioEngine();
  }

  const [inDawHost, setInDawHost] = useState<boolean>(() => isJuceHost());
  const [project, setProject] = useState<ProjectState>(() =>
    isJuceHost() ? createEmptyDawProject() : buildDemoProject('poly-piano')
  );
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() =>
    isJuceHost() ? new Set() : new Set(['pp-5'])
  );
  const [history, setHistory] = useState<NoteBlob[][]>([]);
  const [future, setFuture] = useState<NoteBlob[][]>([]);

  const [activeTool, setActiveTool] = useState<SubToolId>('main');
  const [groupSubTool, setGroupSubTool] = useState<Record<ToolGroupId, SubToolId>>({
    main: 'main',
    pitch: 'pitch',
    formant: 'formant',
    amplitude: 'amplitude',
    time: 'time',
    separation: 'separation',
  });
  const [openToolMenu, setOpenToolMenu] = useState<ToolGroupId | null>(null);
  const [openMenu, setOpenMenu] = useState<OpenMenuId>(null);
  const [activeMacro, setActiveMacro] = useState<ActiveMacroId>(null);
  const [showExport, setShowExport] = useState(false);
  const [showTracksPanel, setShowTracksPanel] = useState(false);
  const [showTempoMap, setShowTempoMap] = useState(false);
  const [tracks, setTracks] = useState<TrackItem[]>(() => [
    {
      id: 'track-1',
      color: TRACK_COLORS[0],
      visible: true,
      muted: false,
      solo: false,
      isReference: false,
      project,
      buffer: null,
      peaks: null,
    },
  ]);
  const [activeTrackId, setActiveTrackId] = useState('track-1');
  const demoCycleRef = useRef(0);

  const [pitchSnap, setPitchSnap] = useState<PitchSnapMode>('chromatic');
  const [timeGrid, setTimeGrid] = useState<TimeGridMode>('auto');
  const [noteAssignmentMode, setNoteAssignmentMode] = useState(false);
  const [bypass, setBypass] = useState(false);
  const [metronome, setMetronome] = useState(false);
  const [timeDisplay, setTimeDisplay] = useState<TimeDisplayMode>('bars');
  const [masterVolume, setMasterVolume] = useState(0.85);

  const [viewOptions, setViewOptions] = useState<ViewOptions>({
    showChordTrack: true,
    showInspector: true,
    showPitchCurve: true,
    showSibilants: true,
    showNoteSeparations: true,
    showScaleGrid: true,
    showOriginalFrames: true,
    showHarmonics: false,
  });

  // Transport state
  const [isPlaying, setIsPlaying] = useState(false);
  const [playheadSec, setPlayheadSec] = useState(0);
  const playheadRef = useRef(0);
  const playStartAnchorRef = useRef(0);
  const [loopEnabled, setLoopEnabled] = useState(() => !isJuceHost());
  const [loopStartSec, setLoopStartSec] = useState(0);
  const [loopEndSec, setLoopEndSec] = useState(() => (isJuceHost() ? 16 : beatToSec(16, 92)));

  // Recording & analysis progress
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSec, setRecordingSec] = useState(0);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recordChunksRef = useRef<BlobPart[]>([]);
  const [analysisProgress, setAnalysisProgress] = useState<{ label: string; value: number } | null>(null);
  const [toast, setToast] = useState<{ msg: string; ms: number } | null>(null);

  const audioInputRef = useRef<HTMLInputElement | null>(null);
  const trackAudioInputRef = useRef<HTMLInputElement | null>(null);
  const projectInputRef = useRef<HTMLInputElement | null>(null);
  const lcdRef = useRef<HTMLButtonElement | null>(null);

  const showToast = useCallback((msg: string, ms = 3600) => {
    setToast({ msg, ms });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), toast.ms);
    return () => clearTimeout(t);
  }, [toast]);

  // Close menus on outside click
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest('[data-menu-root]')) {
        setOpenMenu(null);
        setOpenToolMenu(null);
        setActiveMacro(null);
        setShowTempoMap(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, []);

  // Guarantee playback stops if component unmounts
  useEffect(() => {
    return () => {
      engineRef.current?.stopPlayback();
    };
  }, []);

  // Playback engine controls
  const stopPlayback = useCallback((resetToZero = false) => {
    engineRef.current?.stopPlayback();
    setIsPlaying(false);
    if (resetToZero) {
      playStartAnchorRef.current = 0;
      playheadRef.current = 0;
      setPlayheadSec(0);
    } else {
      setPlayheadSec(playheadRef.current);
    }
  }, []);

  const stopToAnchor = useCallback(() => {
    const cur = playheadRef.current;
    const anchor = playStartAnchorRef.current;
    engineRef.current?.stopPlayback();
    setIsPlaying(false);
    if (Math.abs(cur - anchor) > 0.05) {
      playheadRef.current = anchor;
      setPlayheadSec(anchor);
    } else {
      playStartAnchorRef.current = 0;
      playheadRef.current = 0;
      setPlayheadSec(0);
    }
  }, []);

  const startPlaybackAt = useCallback(
    (
      sec: number,
      proj = project,
      isBypass = bypass,
      isMetro = metronome,
      loopOn = loopEnabled,
      lStart = loopStartSec,
      lEnd = loopEndSec
    ) => {
      const hasValidLoop = loopOn && lEnd > lStart + 0.15;
      const clampedLoopStart = clamp(lStart, 0, Math.max(0, proj.durationSec - 0.1));
      const clampedLoopEnd = hasValidLoop ? clamp(lEnd, clampedLoopStart + 0.15, proj.durationSec) : proj.durationSec;
      let startSec = clamp(sec, 0, Math.max(0.05, proj.durationSec - 0.02));
      if (hasValidLoop && startSec >= clampedLoopEnd - 0.02) {
        startSec = clampedLoopStart;
      }
      playheadRef.current = startSec;
      setPlayheadSec(startSec);
      engineRef.current?.startPlayback(proj, startSec, {
        bypass: isBypass,
        metronome: isMetro,
        loopEnabled: loopOn,
        loopStartSec: clampedLoopStart,
        loopEndSec: clampedLoopEnd,
        onLoopWrap: (wrappedSec) => {
          playheadRef.current = wrappedSec;
        },
        onEnded: () => {
          const anchor = playStartAnchorRef.current;
          playheadRef.current = anchor;
          setPlayheadSec(anchor);
          setIsPlaying(false);
        },
      });
      setIsPlaying(true);
    },
    [project, bypass, metronome, loopEnabled, loopStartSec, loopEndSec]
  );

  // Keep engine loop settings in sync live when toggled or resized during playback
  useEffect(() => {
    if (!isPlaying) return;
    engineRef.current?.setLoopOptions(loopEnabled, loopStartSec, loopEndSec);
  }, [isPlaying, loopEnabled, loopStartSec, loopEndSec]);

  const togglePlay = useCallback(() => {
    if (isPlaying) {
      stopPlayback(false);
    } else {
      const hasValidLoop = loopEnabled && loopEndSec > loopStartSec + 0.15;
      const start =
        hasValidLoop && (playheadRef.current >= loopEndSec - 0.04 || playheadRef.current < 0)
          ? loopStartSec
          : playheadRef.current >= project.durationSec - 0.05
            ? 0
            : playheadRef.current;
      startPlaybackAt(start);
    }
  }, [isPlaying, stopPlayback, project.durationSec, loopEnabled, loopStartSec, loopEndSec, startPlaybackAt]);

  // Keep playheadRef & LCD readout updated smoothly while playing (audio looping is handled in AudioEngine)
  useEffect(() => {
    if (!isPlaying) return;
    let raf = 0;
    const tick = () => {
      const engine = engineRef.current;
      if (!engine) return;
      const now = engine.getCurrentTimeSec();
      playheadRef.current = now;
      if (lcdRef.current) {
        lcdRef.current.textContent =
          timeDisplay === 'bars'
            ? formatBarsBeats(now, project.bpm, project.timeSigNum, project.beatPhaseSec ?? 0)
            : formatTimecode(now);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [isPlaying, project.bpm, project.timeSigNum, project.beatPhaseSec, timeDisplay]);

  // Re-sync live playback when notes or bypass/metronome/EQ change mid-play
  const resyncIfPlaying = useCallback(
    (nextProj: ProjectState, nextBypass = bypass, nextMetro = metronome) => {
      if (isPlaying) {
        startPlaybackAt(playheadRef.current, nextProj, nextBypass, nextMetro);
      }
    },
    [isPlaying, bypass, metronome, startPlaybackAt]
  );

  // History-aware note commits
  const commitNotes = useCallback(
    (nextNotes: NoteBlob[], pushHistory: boolean) => {
      setProject((prev) => {
        if (pushHistory) {
          setHistory((h) => [...h.slice(-(MAX_HISTORY - 1)), cloneNotes(prev.notes)]);
          setFuture([]);
        }
        const nextChords =
          pushHistory && prev.algorithm !== 'percussive'
            ? detectChordsFromNotes(nextNotes, prev.bpm, prev.durationSec, prev.timeSigNum, prev.beatPhaseSec ?? 0)
            : prev.chords;
        const nextProj = { ...prev, notes: nextNotes, chords: nextChords };
        if (pushHistory) resyncIfPlaying(nextProj);
        return nextProj;
      });
    },
    [resyncIfPlaying]
  );

  const pendingSliderSnapshotRef = useRef<NoteBlob[] | null>(null);

  const patchSelected = useCallback(
    (patcher: (note: NoteBlob) => NoteBlob, pushHistory = true) => {
      if (selectedIds.size === 0) return;
      setProject((prev) => {
        if (!pushHistory && !pendingSliderSnapshotRef.current) {
          pendingSliderSnapshotRef.current = cloneNotes(prev.notes);
        }
        if (pushHistory) {
          const snap = pendingSliderSnapshotRef.current ?? cloneNotes(prev.notes);
          pendingSliderSnapshotRef.current = null;
          setHistory((h) => [...h.slice(-(MAX_HISTORY - 1)), snap]);
          setFuture([]);
        }
        const nextNotes = prev.notes.map((n) => (selectedIds.has(n.id) ? patcher(n) : n));
        const nextProj = {
          ...prev,
          notes: nextNotes,
          chords:
            pushHistory && prev.algorithm !== 'percussive'
              ? detectChordsFromNotes(nextNotes, prev.bpm, prev.durationSec, prev.timeSigNum, prev.beatPhaseSec ?? 0)
              : prev.chords,
        };
        if (pushHistory) resyncIfPlaying(nextProj);
        return nextProj;
      });
    },
    [selectedIds, resyncIfPlaying]
  );

  const patchNoteById = useCallback(
    (id: string, patcher: (note: NoteBlob) => NoteBlob) => {
      setProject((prev) => {
        setHistory((h) => [...h.slice(-(MAX_HISTORY - 1)), cloneNotes(prev.notes)]);
        setFuture([]);
        const nextNotes = prev.notes.map((n) => (n.id === id ? patcher(n) : n));
        const nextProj = {
          ...prev,
          notes: nextNotes,
          chords:
            prev.algorithm !== 'percussive'
              ? detectChordsFromNotes(nextNotes, prev.bpm, prev.durationSec, prev.timeSigNum, prev.beatPhaseSec ?? 0)
              : prev.chords,
        };
        resyncIfPlaying(nextProj);
        return nextProj;
      });
    },
    [resyncIfPlaying]
  );

  const undo = useCallback(() => {
    setHistory((h) => {
      if (h.length === 0) return h;
      const last = h[h.length - 1];
      setProject((prev) => {
        setFuture((f) => [cloneNotes(prev.notes), ...f.slice(0, MAX_HISTORY - 1)]);
        const nextProj = {
          ...prev,
          notes: last,
          chords:
            prev.algorithm !== 'percussive'
              ? detectChordsFromNotes(last, prev.bpm, prev.durationSec, prev.timeSigNum, prev.beatPhaseSec ?? 0)
              : prev.chords,
        };
        resyncIfPlaying(nextProj);
        return nextProj;
      });
      return h.slice(0, -1);
    });
  }, [resyncIfPlaying]);

  const redo = useCallback(() => {
    setFuture((f) => {
      if (f.length === 0) return f;
      const next = f[0];
      setProject((prev) => {
        setHistory((h) => [...h.slice(-(MAX_HISTORY - 1)), cloneNotes(prev.notes)]);
        const nextProj = {
          ...prev,
          notes: next,
          chords:
            prev.algorithm !== 'percussive'
              ? detectChordsFromNotes(next, prev.bpm, prev.durationSec, prev.timeSigNum, prev.beatPhaseSec ?? 0)
              : prev.chords,
        };
        resyncIfPlaying(nextProj);
        return nextProj;
      });
      return f.slice(1);
    });
  }, [resyncIfPlaying]);

  // Minimap waveform peaks, playhead auto-follow, and DAW auto-sync diff tracking
  const [waveformPeaks, setWaveformPeaks] = useState<Float32Array | null>(null);
  const [followPlayhead, setFollowPlayhead] = useState(true);
  const [autoSync, setAutoSync] = useState(true);
  const [autoSyncTick, setAutoSyncTick] = useState(0);
  const lastSyncedNoteKeysRef = useRef<Map<string, { key: string; startSec: number; endSec: number }>>(new Map());
  const hasBaseSyncedRef = useRef(false);
  const lastSyncedAlgoRef = useRef<AlgorithmType>('melodic');
  const lastSyncedProfileRef = useRef<InstrumentProfile>('auto');
  const lastSyncedDurRef = useRef(0);
  const skipNextAutoSyncRef = useRef(false);
  const forceRestoreSyncRef = useRef(false);
  const syncingDawRef = useRef(false);
  const pendingAutoSyncRef = useRef(false);

  // Keep active track snapshot synced with live editor state
  useEffect(() => {
    setTracks((prev) => {
      const idx = prev.findIndex((t) => t.id === activeTrackId);
      if (idx === -1) return prev;
      const cur = prev[idx];
      const buf = engineRef.current?.getOriginalBuffer() ?? cur.buffer;
      if (cur.project === project && cur.peaks === waveformPeaks && cur.buffer === buf) {
        return prev;
      }
      const next = [...prev];
      next[idx] = { ...cur, project, peaks: waveformPeaks, buffer: buf };
      return next;
    });
  }, [project, waveformPeaks, activeTrackId]);

  const referenceTrack = useMemo(
    () => tracks.find((t) => t.isReference && t.id !== activeTrackId) ?? null,
    [tracks, activeTrackId]
  );

  const visibleTrackCount = useMemo(
    () => tracks.filter((t) => t.visible || t.id === activeTrackId).length,
    [tracks, activeTrackId]
  );

  const referenceTracksOverlay = useMemo(
    () =>
      tracks
        .filter((t) => t.visible && t.id !== activeTrackId)
        .map((t) => ({
          id: t.id,
          name: t.project.name,
          color: t.color,
          notes: t.project.notes,
          isReference: t.isReference,
        })),
    [tracks, activeTrackId]
  );

  const switchTrack = useCallback(
    (id: string) => {
      if (id === activeTrackId) return;
      const target = tracks.find((t) => t.id === id);
      if (!target) return;
      const curBuf = engineRef.current?.getOriginalBuffer() ?? null;
      setTracks((prev) =>
        prev.map((t) =>
          t.id === activeTrackId ? { ...t, project, peaks: waveformPeaks, buffer: curBuf } : t
        )
      );
      stopPlayback(false);
      engineRef.current?.setOriginalBuffer(target.buffer);
      setWaveformPeaks(target.peaks);
      setActiveTrackId(id);
      setProject(target.project);
      setSelectedIds(new Set());
      setHistory([]);
      setFuture([]);
      setLoopStartSec(0);
      setLoopEndSec(target.project.durationSec);
      playheadRef.current = Math.min(playheadRef.current, Math.max(0, target.project.durationSec - 0.05));
      setPlayheadSec(playheadRef.current);
    },
    [activeTrackId, tracks, project, waveformPeaks, stopPlayback]
  );

  const addDemoTrack = useCallback(() => {
    const ids: DemoTrackId[] = ['vocal-lead', 'poly-guitar', 'vocal-harmony', 'poly-piano'];
    let picked = ids[demoCycleRef.current % ids.length];
    demoCycleRef.current += 1;
    if (picked === project.sourceId) {
      picked = ids[demoCycleRef.current % ids.length];
      demoCycleRef.current += 1;
    }
    const demo = buildDemoProject(picked);
    const newId = `track-${Date.now().toString(36)}`;
    const color = TRACK_COLORS[tracks.length % TRACK_COLORS.length];
    const curBuf = engineRef.current?.getOriginalBuffer() ?? null;
    const newTrack: TrackItem = {
      id: newId,
      color,
      visible: true,
      muted: false,
      solo: false,
      isReference: false,
      project: demo,
      buffer: null,
      peaks: null,
    };
    setTracks((prev) => [
      ...prev.map((t) =>
        t.id === activeTrackId ? { ...t, project, peaks: waveformPeaks, buffer: curBuf } : t
      ),
      newTrack,
    ]);
    stopPlayback(true);
    engineRef.current?.setOriginalBuffer(null);
    setWaveformPeaks(null);
    setActiveTrackId(newId);
    setProject(demo);
    setSelectedIds(new Set());
    setHistory([]);
    setFuture([]);
    setLoopStartSec(0);
    setLoopEndSec(demo.durationSec);
    setShowTracksPanel(true);
    showToast(`Додано доріжку: ${demo.name}`);
  }, [activeTrackId, project, tracks.length, waveformPeaks, stopPlayback, showToast]);

  const handleAddAudioTrackFile = useCallback(
    async (file: File) => {
      stopPlayback(false);
      setAnalysisProgress({ label: 'Декодування аудіодоріжки…', value: 0.05 });
      try {
        const buffer = await engineRef.current!.decodeFile(file);
        const result = await dspWorkerClient.analyze(
          buffer,
          'auto',
          project.scale.referenceHz,
          (p) => {
            setAnalysisProgress((prev) => (prev ? { ...prev, value: p } : null));
          },
          'auto'
        );
        const peaks = computeMinimapPeaks(buffer, 960);
        const newId = `track-${Date.now().toString(36)}`;
        const color = TRACK_COLORS[tracks.length % TRACK_COLORS.length];
        const nextProj: ProjectState = {
          name: file.name.replace(/\.[^.]+$/, ''),
          sourceId: 'uploaded',
          algorithm: result.algorithm,
          instrumentProfile: 'auto',
          bpm: result.bpm,
          timeSigNum: result.timeSigNum ?? 4,
          timeSigDen: result.timeSigNum === 6 ? 8 : 4,
          beatPhaseSec: result.beatPhaseSec ?? 0,
          durationSec: result.durationSec,
          sampleRate: result.sampleRate,
          scale: result.scale,
          notes: result.notes,
          chords: result.chords,
          globalHarmonicEq: new Array(16).fill(1),
          detectionThreshold: 0.25,
        };
        const curBuf = engineRef.current?.getOriginalBuffer() ?? null;
        const newTrack: TrackItem = {
          id: newId,
          color,
          visible: true,
          muted: false,
          solo: false,
          isReference: false,
          project: nextProj,
          buffer,
          peaks,
        };
        setTracks((prev) => [
          ...prev.map((t) =>
            t.id === activeTrackId ? { ...t, project, peaks: waveformPeaks, buffer: curBuf } : t
          ),
          newTrack,
        ]);
        engineRef.current?.setOriginalBuffer(buffer);
        setWaveformPeaks(peaks);
        setActiveTrackId(newId);
        setProject(nextProj);
        setSelectedIds(new Set());
        setHistory([]);
        setFuture([]);
        setLoopStartSec(0);
        setLoopEndSec(nextProj.durationSec);
        setShowTracksPanel(true);
        showToast(`Додано аудіодоріжку: ${nextProj.name} (${result.notes.filter((n) => !n.isGhost).length} нот)`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Не вдалося додати аудіодоріжку.');
      } finally {
        setAnalysisProgress(null);
      }
    },
    [activeTrackId, project, tracks.length, waveformPeaks, stopPlayback, showToast]
  );

  const toggleTrackVisible = useCallback((id: string) => {
    setTracks((prev) => prev.map((t) => (t.id === id ? { ...t, visible: !t.visible } : t)));
  }, []);

  const toggleTrackMuted = useCallback((id: string) => {
    setTracks((prev) => prev.map((t) => (t.id === id ? { ...t, muted: !t.muted } : t)));
  }, []);

  const toggleTrackSolo = useCallback((id: string) => {
    setTracks((prev) => prev.map((t) => (t.id === id ? { ...t, solo: !t.solo } : t)));
  }, []);

  const setTrackReference = useCallback((id: string) => {
    setTracks((prev) =>
      prev.map((t) => ({
        ...t,
        isReference: t.id === id ? !t.isReference : false,
      }))
    );
  }, []);

  const deleteTrack = useCallback(
    (id: string) => {
      if (tracks.length <= 1) return;
      const remaining = tracks.filter((t) => t.id !== id);
      if (id === activeTrackId) {
        const nextActive = remaining[0];
        stopPlayback(false);
        engineRef.current?.setOriginalBuffer(nextActive.buffer);
        setWaveformPeaks(nextActive.peaks);
        setActiveTrackId(nextActive.id);
        setProject(nextActive.project);
        setSelectedIds(new Set());
        setHistory([]);
        setFuture([]);
        setLoopStartSec(0);
        setLoopEndSec(nextActive.project.durationSec);
      }
      setTracks(remaining);
      showToast('Доріжку видалено');
    },
    [tracks, activeTrackId, stopPlayback, showToast]
  );

  const handleQuantizeToRef = useCallback(() => {
    if (!referenceTrack) return;
    const next = quantizeNotesToRef(
      project.notes,
      referenceTrack.project.notes,
      1,
      selectedIds.size > 0 ? selectedIds : undefined
    );
    commitNotes(next, true);
    showToast(`Квантизовано за референсом «${referenceTrack.project.name}»`);
  }, [referenceTrack, project.notes, selectedIds, commitNotes, showToast]);

  const snapshotSyncedProject = useCallback((proj: ProjectState, durSec: number) => {
    const map = new Map<string, { key: string; startSec: number; endSec: number }>();
    for (const n of proj.notes) {
      if (n.isGhost) continue;
      map.set(n.id, {
        key: getNoteEditKey(
          n,
          proj.globalHarmonicEq,
          proj.algorithm,
          proj.scale.referenceHz,
          proj.instrumentProfile
        ),
        startSec: Math.min(n.origStartSec, n.startSec),
        endSec: Math.max(n.origStartSec + n.origDurationSec, n.startSec + n.durationSec),
      });
    }
    lastSyncedNoteKeysRef.current = map;
    hasBaseSyncedRef.current = true;
    lastSyncedAlgoRef.current = proj.algorithm;
    lastSyncedProfileRef.current = proj.instrumentProfile ?? 'auto';
    lastSyncedDurRef.current = durSec;
  }, []);

  // Load demo session
  const loadDemo = useCallback(
    (id: DemoTrackId) => {
      stopPlayback(true);
      engineRef.current?.setOriginalBuffer(null);
      setWaveformPeaks(null);
      hasBaseSyncedRef.current = false;
      lastSyncedNoteKeysRef.current.clear();
      skipNextAutoSyncRef.current = true;
      const demo = buildDemoProject(id);
      setProject(demo);
      setHistory([]);
      setFuture([]);
      setLoopStartSec(0);
      setLoopEndSec(demo.durationSec);
      const firstActive = demo.notes.find((n) => !n.isGhost);
      setSelectedIds(firstActive ? new Set([firstActive.id]) : new Set());
      setBypass(false);
      setNoteAssignmentMode(false);
      setOpenMenu(null);
      showToast(`Відкрито: ${demo.name}`);
    },
    [stopPlayback, showToast]
  );

  // Run real DSP analysis on an AudioBuffer (in background Web Worker when available)
  const runAnalysis = useCallback(
    async (
      buffer: AudioBuffer,
      algorithm: AlgorithmType | 'auto',
      name: string,
      sourceId: 'uploaded' | 'recorded',
      instrumentProfile: InstrumentProfile = 'auto'
    ): Promise<ProjectState | null> => {
      stopPlayback(true);
      const profileCfg = getInstrumentProfileConfig(instrumentProfile);
      const label =
        instrumentProfile !== 'auto' && algorithm === 'auto'
          ? `Аналіз (${profileCfg.label})…`
          : algorithm === 'auto'
          ? 'Аналіз аудіо (автовибір алгоритму)…'
          : `Аналіз (${profileCfg.shortLabel} · ${ALGORITHMS.find((a) => a.id === algorithm)?.label})…`;
      setAnalysisProgress({ label, value: 0.05 });
      try {
        const result = await dspWorkerClient.analyze(
          buffer,
          algorithm,
          project.scale.referenceHz,
          (p) => {
            setAnalysisProgress((prev) => (prev ? { ...prev, value: p } : null));
          },
          instrumentProfile
        );
        engineRef.current?.setOriginalBuffer(buffer);
        setWaveformPeaks(computeMinimapPeaks(buffer, 960));
        hasBaseSyncedRef.current = false;
        lastSyncedNoteKeysRef.current.clear();
        lastSyncedAlgoRef.current = result.algorithm;
        lastSyncedProfileRef.current = instrumentProfile;
        lastSyncedDurRef.current = buffer.duration;
        skipNextAutoSyncRef.current = true;
        const resolvedAlgo = result.algorithm;
        const nextProj: ProjectState = {
          name,
          sourceId,
          algorithm: resolvedAlgo,
          instrumentProfile,
          bpm: result.bpm,
          timeSigNum: result.timeSigNum ?? 4,
          timeSigDen: result.timeSigNum === 6 ? 8 : 4,
          beatPhaseSec: result.beatPhaseSec ?? 0,
          durationSec: result.durationSec,
          sampleRate: result.sampleRate,
          scale: result.scale,
          notes: result.notes,
          chords: result.chords,
          globalHarmonicEq: new Array(16).fill(1),
          detectionThreshold: 0.25,
        };
        setProject(nextProj);
        setHistory([]);
        setFuture([]);
        setLoopStartSec(0);
        setLoopEndSec(result.durationSec);
        const first = result.notes.find((n) => !n.isGhost);
        setSelectedIds(first ? new Set([first.id]) : new Set());
        setBypass(false);
        const algoLabel = ALGORITHMS.find((a) => a.id === resolvedAlgo)?.label ?? resolvedAlgo;
        const tuneSuffix = result.detectedReferenceHz ? ` · A4≈${result.detectedReferenceHz} Гц` : '';
        const profSuffix = instrumentProfile !== 'auto' ? `${profileCfg.shortLabel} · ` : '';
        showToast(`Проаналізовано: ${result.notes.filter((n) => !n.isGhost).length} нот · ${profSuffix}${algoLabel}${tuneSuffix}`);
        return nextProj;
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Не вдалося проаналізувати аудіофайл.');
        return null;
      } finally {
        setAnalysisProgress(null);
      }
    },
    [stopPlayback, project.scale.referenceHz, showToast]
  );

  const handleImportAudioFile = useCallback(
    async (file: File) => {
      if (file.name.endsWith('.json')) {
        try {
          const text = await file.text();
          const loaded = parseProjectJson(text);
          stopPlayback(true);
          engineRef.current?.setOriginalBuffer(null);
          setWaveformPeaks(null);
          hasBaseSyncedRef.current = false;
          lastSyncedNoteKeysRef.current.clear();
          skipNextAutoSyncRef.current = true;
          setProject(loaded);
          setHistory([]);
          setFuture([]);
          setLoopStartSec(0);
          setLoopEndSec(loaded.durationSec);
          setSelectedIds(new Set());
          showToast(`Завантажено проєкт: ${loaded.name}`);
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Помилка читання проєкту.');
        }
        return;
      }

      try {
        setAnalysisProgress({ label: 'Декодування аудіофайлу…', value: 0.04 });
        const buffer = await engineRef.current!.decodeFile(file);
        if (inDawHost) {
          void sendHostCommand('resetAlignment');
        }
        await runAnalysis(buffer, 'auto', file.name.replace(/\.[^.]+$/, ''), 'uploaded', 'auto');
      } catch {
        setAnalysisProgress(null);
        showToast('Непідтримуваний формат аудіо. Спробуйте WAV, MP3, OGG або FLAC.');
      }
    },
    [inDawHost, runAnalysis, stopPlayback, showToast]
  );

  // Switch instrument profile (re-analyzes with optimal algorithm & DSP parameters for that instrument)
  const handleInstrumentProfileChange = useCallback(
    async (profile: InstrumentProfile) => {
      setOpenMenu(null);
      const cfg = getInstrumentProfileConfig(profile);
      const orig = engineRef.current?.getOriginalBuffer();
      if (orig && (project.sourceId === 'uploaded' || project.sourceId === 'recorded')) {
        await runAnalysis(orig, 'auto', project.name, project.sourceId, profile);
      } else {
        setProject((prev) => {
          const nextAlgo = profile === 'auto' ? prev.algorithm : cfg.recommendedAlgorithm;
          const nextProj: ProjectState = {
            ...prev,
            instrumentProfile: profile,
            algorithm: nextAlgo,
            chords:
              nextAlgo === 'percussive'
                ? []
                : detectChordsFromNotes(prev.notes, prev.bpm, prev.durationSec, prev.timeSigNum, prev.beatPhaseSec ?? 0),
          };
          resyncIfPlaying(nextProj);
          return nextProj;
        });
        showToast(`Інструмент: ${cfg.label}`);
      }
    },
    [project.sourceId, project.name, runAnalysis, resyncIfPlaying, showToast]
  );

  // Switch algorithm manually while preserving current instrument profile tuning
  const handleAlgorithmChange = useCallback(
    async (algo: AlgorithmType) => {
      setOpenMenu(null);
      const orig = engineRef.current?.getOriginalBuffer();
      const curProfile = project.instrumentProfile ?? 'auto';
      if (orig && (project.sourceId === 'uploaded' || project.sourceId === 'recorded')) {
        await runAnalysis(orig, algo, project.name, project.sourceId, curProfile);
      } else {
        setProject((prev) => {
          const nextProj: ProjectState = {
            ...prev,
            algorithm: algo,
            chords:
              algo === 'percussive'
                ? []
                : detectChordsFromNotes(prev.notes, prev.bpm, prev.durationSec, prev.timeSigNum, prev.beatPhaseSec ?? 0),
          };
          resyncIfPlaying(nextProj);
          return nextProj;
        });
        showToast(`Алгоритм: ${ALGORITHMS.find((a) => a.id === algo)?.label}`);
      }
    },
    [project.sourceId, project.name, project.instrumentProfile, runAnalysis, resyncIfPlaying, showToast]
  );

  const handleAutoDetectKey = useCallback(() => {
    const active = project.notes.filter((n) => !n.isGhost && !n.muted);
    if (active.length === 0) return;
    const detected = detectKeyFromNotes(active, project.scale.referenceHz);
    setProject((prev) => ({ ...prev, scale: detected }));
    showToast(`Визначено тональність: ${formatScaleLabel(detected)}`);
  }, [project.notes, project.scale.referenceHz, showToast]);

  // Real microphone recording
  const toggleRecording = useCallback(async () => {
    if (isRecording) {
      recorderRef.current?.stop();
      setIsRecording(false);
      return;
    }

    stopPlayback(false);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      recordChunksRef.current = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) recordChunksRef.current.push(ev.data);
      };
      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(recordChunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        if (blob.size < 500) return;
        try {
          setAnalysisProgress({ label: 'Декодування запису…', value: 0.05 });
          const buffer = await engineRef.current!.decodeFile(blob);
          await runAnalysis(buffer, 'melodic', 'Запис з мікрофона', 'recorded', 'vocal');
        } catch {
          setAnalysisProgress(null);
          showToast('Не вдалося обробити запис мікрофона.');
        }
      };
      recorderRef.current = recorder;
      recorder.start();
      setRecordingSec(0);
      setIsRecording(true);
    } catch {
      showToast('Доступ до мікрофона заборонено або пристрій не знайдено.');
    }
  }, [isRecording, stopPlayback, runAnalysis, showToast]);

  useEffect(() => {
    if (!isRecording) return;
    const t = setInterval(() => setRecordingSec((s) => s + 0.1), 100);
    return () => clearInterval(t);
  }, [isRecording]);

  // Note macros (Melodyne 5 signature automation, incl. musical pitch weighting & track-transcending mode)
  const applyPitchToProject = useCallback((proj: ProjectState, cfg: MacroPitchState, targetIds?: Set<string>): ProjectState => {
    const useAll = !targetIds || targetIds.size === 0;
    const nextNotes = proj.notes.map((n) => {
      if (n.isGhost || (!useAll && !targetIds.has(n.id))) return n;
      const cur = cfg.musicalWeighting ? computeMusicallyWeightedPitch(n) : n.origPitch + n.pitchShift;
      let target = Math.round(cur);
      if (cfg.snapToChord) {
        const chord = getChordAtBeat(proj.chords, secToBeat(n.startSec + n.durationSec * 0.2, proj.bpm));
        target = snapMidiToChord(cur, chord);
      } else if (cfg.snapToScale) {
        target = snapMidiToScale(cur, proj.scale);
      }
      const blended = lerp(cur, target, cfg.pitchCenter / 100);
      const nextDrift = n.driftScale * (1 - cfg.pitchDrift / 100);
      return { ...n, pitchShift: blended - n.origPitch, driftScale: nextDrift };
    });
    const nextChords =
      proj.algorithm !== 'percussive'
        ? detectChordsFromNotes(nextNotes, proj.bpm, proj.durationSec, proj.timeSigNum, proj.beatPhaseSec ?? 0)
        : proj.chords;
    return { ...proj, notes: nextNotes, chords: nextChords };
  }, []);

  const applyMacroPitch = useCallback(
    (cfg: MacroPitchState) => {
      const targetIds = selectedIds.size > 0 ? selectedIds : undefined;
      const nextActive = applyPitchToProject(project, cfg, targetIds);
      commitNotes(nextActive.notes, true);
      if (cfg.applyAllVisibleTracks && visibleTrackCount > 1) {
        setTracks((prev) =>
          prev.map((t) => {
            if (t.id === activeTrackId) return { ...t, project: nextActive };
            if (!t.visible) return t;
            return { ...t, project: applyPitchToProject(t.project, cfg) };
          })
        );
        showToast(`Корекцію висоти застосовано до ${visibleTrackCount} доріжок`);
      } else {
        showToast(cfg.musicalWeighting ? 'Корекцію висоти застосовано (музичний центр)' : 'Корекцію висоти застосовано');
      }
    },
    [project, selectedIds, activeTrackId, visibleTrackCount, applyPitchToProject, commitNotes, showToast]
  );

  const applyMacroTime = useCallback(
    (cfg: MacroTimeState) => {
      const amount = cfg.intensity / 100;
      const useRef = Boolean(cfg.quantizeToRef && referenceTrack);
      const applyToNotes = (proj: ProjectState, ids?: Set<string>): NoteBlob[] => {
        if (useRef && referenceTrack) {
          return quantizeNotesToRef(proj.notes, referenceTrack.project.notes, amount, ids);
        }
        const useAll = !ids || ids.size === 0;
        return proj.notes.map((n) => {
          if (n.isGhost || (!useAll && !ids.has(n.id))) return n;
          const snapped = snapSecToGrid(n.startSec, proj.bpm, cfg.grid, 90, proj.beatPhaseSec ?? 0);
          return { ...n, startSec: lerp(n.startSec, snapped, amount) };
        });
      };

      const targetIds = selectedIds.size > 0 ? selectedIds : undefined;
      const nextNotes = applyToNotes(project, targetIds);
      commitNotes(nextNotes, true);
      if (cfg.applyAllVisibleTracks && visibleTrackCount > 1) {
        setTracks((prev) =>
          prev.map((t) => {
            if (t.id === activeTrackId || !t.visible) return t;
            if (useRef && t.id === referenceTrack?.id) return t;
            return { ...t, project: { ...t.project, notes: applyToNotes(t.project) } };
          })
        );
        showToast(
          useRef
            ? `Квантизовано за Ref для видимих доріжок`
            : `Квантизовано до сітки ${cfg.grid} (${visibleTrackCount} доріж.)`
        );
      } else {
        showToast(
          useRef && referenceTrack
            ? `Квантизовано за «${referenceTrack.project.name}»`
            : `Квантизовано до сітки ${cfg.grid}`
        );
      }
    },
    [project, selectedIds, activeTrackId, visibleTrackCount, referenceTrack, commitNotes, showToast]
  );

  const applyLevelToNotes = useCallback((notes: NoteBlob[], cfg: MacroLevelState, targetIds?: Set<string>): NoteBlob[] => {
    const useAll = !targetIds || targetIds.size === 0;
    const targets = notes.filter((n) => !n.isGhost && (useAll || targetIds.has(n.id)));
    if (targets.length === 0) return notes;
    const avgEnergy = targets.reduce((s, n) => s + n.energy, 0) / targets.length;
    return notes.map((n) => {
      if (n.isGhost || (!useAll && !targetIds.has(n.id))) return n;
      const ratio = avgEnergy / Math.max(0.08, n.energy);
      const diffDb = 20 * Math.log10(ratio);
      const factor = diffDb > 0 ? cfg.makeQuietLouder / 100 : cfg.makeLoudQuieter / 100;
      const nextDb = clamp(n.gainDb + diffDb * factor * 0.85, -18, 12);
      return { ...n, gainDb: nextDb };
    });
  }, []);

  const applyMacroLevel = useCallback(
    (cfg: MacroLevelState) => {
      const targetIds = selectedIds.size > 0 ? selectedIds : undefined;
      const next = applyLevelToNotes(project.notes, cfg, targetIds);
      if (next === project.notes) return;
      commitNotes(next, true);
      if (cfg.applyAllVisibleTracks && visibleTrackCount > 1) {
        setTracks((prev) =>
          prev.map((t) => {
            if (t.id === activeTrackId || !t.visible) return t;
            return { ...t, project: { ...t.project, notes: applyLevelToNotes(t.project.notes, cfg) } };
          })
        );
        showToast(`Гучність нот вирівняно для ${visibleTrackCount} доріжок`);
      } else {
        showToast('Гучність нот вирівняно');
      }
    },
    [project.notes, selectedIds, activeTrackId, visibleTrackCount, applyLevelToNotes, commitNotes, showToast]
  );

  // Chord edit / re-harmonize
  const handleUpdateChord = useCallback(
    (chordId: string, root: number, quality: ChordQuality, adapt: boolean) => {
      const tpl = CHORD_TEMPLATES.find((t) => t.quality === quality) ?? CHORD_TEMPLATES[0];
      const target = project.chords.find((c) => c.id === chordId);
      if (!target) return;
      const updated = {
        ...target,
        root,
        quality,
        label: makeChordLabel(root, quality),
        intervals: [...tpl.intervals],
      };

      setProject((prev) => {
        const nextChords = prev.chords.map((c) => (c.id === chordId ? updated : c));
        let nextNotes = prev.notes;
        if (adapt) {
          setHistory((h) => [...h.slice(-(MAX_HISTORY - 1)), cloneNotes(prev.notes)]);
          setFuture([]);
          nextNotes = adaptNotesToChord(prev.notes, updated, prev.bpm);
        }
        const nextProj = { ...prev, chords: nextChords, notes: nextNotes };
        if (adapt) resyncIfPlaying(nextProj);
        return nextProj;
      });

      if (adapt) showToast(`Ноти адаптовано до акорду ${updated.label}`);
    },
    [project.chords, resyncIfPlaying, showToast]
  );

  // Detection threshold in Note Assignment Mode
  const handleDetectionThresholdChange = useCallback(
    (val: number) => {
      setProject((prev) => {
        const nextNotes = prev.notes.map((n) => ({
          ...n,
          isGhost: n.confidence < val,
        }));
        const nextProj = { ...prev, detectionThreshold: val, notes: nextNotes };
        resyncIfPlaying(nextProj);
        return nextProj;
      });
    },
    [resyncIfPlaying]
  );

  // Snap selected to pitch target
  const handleSnapSelected = useCallback(() => {
    const mode = pitchSnap === 'none' ? 'chromatic' : pitchSnap;
    patchSelected((n) => {
      const chord = getChordAtBeat(project.chords, secToBeat(n.startSec + n.durationSec * 0.2, project.bpm));
      const target = snapPitch(n.origPitch + n.pitchShift, mode, project.scale, chord);
      return { ...n, pitchShift: target - n.origPitch };
    }, true);
  }, [pitchSnap, patchSelected, project.chords, project.bpm, project.scale]);

  const handleDeleteSelected = useCallback(() => {
    if (selectedIds.size === 0) return;
    commitNotes(
      project.notes.filter((n) => !selectedIds.has(n.id)),
      true
    );
    setSelectedIds(new Set());
  }, [selectedIds, project.notes, commitNotes]);

  const handleResetSelected = useCallback(() => {
    if (selectedIds.size === 0) {
      commitNotes(project.notes.map(resetNoteEdits), true);
      showToast('Усі правки треку скинуто');
      return;
    }
    patchSelected(resetNoteEdits, true);
  }, [selectedIds, project.notes, commitNotes, patchSelected, showToast]);

  // JUCE 8 VST3/ARA2/AUv3 native host integration (active only inside compiled plugin WebView)
  const [syncingDaw, setSyncingDaw] = useState(false);
  const [hostInfo, setHostInfo] = useState({
    isAraBound: false,
    transferArmed: false,
    transferRecording: false,
    transferSec: 0,
    hostPlaying: false,
    hasEditedAudio: false,
  });
  const hostInfoRef = useRef(hostInfo);
  hostInfoRef.current = hostInfo;

  // Fallback late-detection if WebView2/WKWebView injects user script after initial JS parse
  useEffect(() => {
    if (inDawHost || !hasPotentialWebViewHost()) return;
    let cancelled = false;
    void fetchHostState(false).then((snap) => {
      if (!cancelled && snap) {
        setInDawHost(true);
        setLoopEnabled(false);
        setProject((prev) => (prev.sourceId === 'poly-piano' ? createEmptyDawProject() : prev));
        setSelectedIds(new Set());
      }
    });
    return () => {
      cancelled = true;
    };
  }, [inDawHost]);

  const toggleDawTransfer = useCallback(async () => {
    if (!inDawHost) return;
    if (hostInfo.transferArmed) {
      await sendHostCommand('stopTransfer');
      showToast('Transfer зупинено');
    } else {
      stopPlayback(false);
      const ok = await sendHostCommand('startTransfer');
      if (ok) {
        setHostInfo((prev) => ({ ...prev, transferArmed: true, transferRecording: false, transferSec: 0 }));
        showToast('Transfer активний — натисніть Play у DAW');
      } else {
        showToast('Не вдалося запустити Transfer.');
      }
    }
  }, [inDawHost, hostInfo.transferArmed, stopPlayback, showToast]);

  const computeDirtyRange = useCallback((proj: ProjectState) => {
    const prevMap = lastSyncedNoteKeysRef.current;
    const seenIds = new Set<string>();
    let dirtyMin = Infinity;
    let dirtyMax = -Infinity;
    let dirtyCount = 0;

    for (const n of proj.notes) {
      if (n.isGhost) continue;
      seenIds.add(n.id);
      const key = getNoteEditKey(
        n,
        proj.globalHarmonicEq,
        proj.algorithm,
        proj.scale.referenceHz,
        proj.instrumentProfile
      );
      const prev = prevMap.get(n.id);
      const curStart = Math.min(n.origStartSec, n.startSec);
      const curEnd = Math.max(n.origStartSec + n.origDurationSec, n.startSec + n.durationSec);
      if (!prev || prev.key !== key) {
        dirtyCount += 1;
        dirtyMin = Math.min(dirtyMin, curStart, prev ? prev.startSec : curStart);
        dirtyMax = Math.max(dirtyMax, curEnd, prev ? prev.endSec : curEnd);
      }
    }
    for (const [id, prev] of prevMap) {
      if (!seenIds.has(id)) {
        dirtyCount += 1;
        dirtyMin = Math.min(dirtyMin, prev.startSec);
        dirtyMax = Math.max(dirtyMax, prev.endSec);
      }
    }
    if (dirtyCount === 0) return null;
    const pad = proj.algorithm.startsWith('polyphonic') ? 0.12 : SPLICE_XFADE_SEC + 0.04;
    return {
      minSec: Math.max(0, dirtyMin - pad),
      maxSec: dirtyMax + pad,
    };
  }, []);

  const syncToDaw = useCallback(
    async (opts?: { silent?: boolean; forceFull?: boolean }) => {
      const silent = Boolean(opts?.silent);
      if (!inDawHost) {
        if (!silent) showToast('Застосування в DAW доступне лише всередині плагіна VST3/ARA.', 5000);
        return;
      }
      if (project.notes.length === 0) {
        if (!silent) showToast('Немає нот для передачі — спочатку завантажте або розпізнайте аудіо.', 5000);
        return;
      }
      if (syncingDawRef.current) {
        if (silent) {
          pendingAutoSyncRef.current = true;
        } else {
          showToast('Триває передача в DAW — зачекайте…', 3600);
        }
        return;
      }
      const engine = engineRef.current;
      if (!engine) {
        if (!silent) showToast('Аудіо-рушій ще не готовий.', 5000);
        return;
      }
      syncingDawRef.current = true;
      setSyncingDaw(true);
      if (!silent) {
        setAnalysisProgress({ label: 'Рендеринг аудіо для DAW…', value: 0.04 });
      }
      try {
        if (!silent && bypass) {
          setBypass(false);
          await sendHostCommand('setBypass/0');
        }
        const orig = engine.getOriginalBuffer();
        const isPoly = project.algorithm.startsWith('polyphonic');
        let maxEnd = orig ? orig.duration : project.durationSec;
        if (!isPoly) {
          for (const n of project.notes) {
            if (!n.isGhost && !n.muted && isNoteEdited(n, project.globalHarmonicEq)) {
              maxEnd = Math.max(maxEnd, n.startSec + n.durationSec + SPLICE_XFADE_SEC);
            }
          }
        }

        const dirty = computeDirtyRange(project);
        const canPatch =
          !opts?.forceFull &&
          Boolean(orig) &&
          hasBaseSyncedRef.current &&
          hostInfoRef.current.hasEditedAudio &&
          lastSyncedAlgoRef.current === project.algorithm &&
          lastSyncedProfileRef.current === (project.instrumentProfile ?? 'auto') &&
          dirty !== null &&
          dirty.maxSec - dirty.minSec < Math.max(0.5, orig!.duration) * 0.45 &&
          maxEnd <= lastSyncedDurRef.current + 0.001;

        const projectJson = encodeProjectToCompactJson(project);
        let res: Awaited<ReturnType<typeof sendJuceRenderedAudioChunked>>;

        if (canPatch && dirty) {
          const patched = await engine.renderRangeToWav(
            project,
            16,
            false,
            dirty.minSec,
            dirty.maxSec,
            silent
              ? undefined
              : (p) =>
                  setAnalysisProgress({
                    label: `Рендеринг фрагмента (${Math.round(p * 100)}%)…`,
                    value: p * 0.25,
                  })
          );
          if (!silent) {
            setAnalysisProgress({ label: 'Оновлення фрагмента в DAW…', value: 0.25 });
          }
          res = await sendJuceRenderedAudioChunked(
            patched.blob,
            projectJson,
            silent
              ? undefined
              : (p) => setAnalysisProgress({ label: 'Оновлення фрагмента в DAW…', value: 0.25 + p * 0.75 }),
            { mode: 'patch', patchStartSec: patched.startSec, forceProbe: !silent }
          );
          if (!res.ok && res.error?.includes('no_base')) {
            hasBaseSyncedRef.current = false;
            const wavBlob = await engine.renderToWav(
              project,
              16,
              project.sampleRate || 48000,
              false,
              silent
                ? undefined
                : (p) =>
                    setAnalysisProgress({
                      label: `Рендеринг аудіо (${Math.round(p * 100)}%)…`,
                      value: p * 0.3,
                    })
            );
            res = await sendJuceRenderedAudioChunked(
              wavBlob,
              projectJson,
              silent
                ? undefined
                : (p) => setAnalysisProgress({ label: 'Передача аудіо в DAW…', value: 0.3 + p * 0.7 }),
              { mode: 'full', forceProbe: !silent }
            );
          }
        } else {
          const wavBlob = await engine.renderToWav(
            project,
            16,
            project.sampleRate || 48000,
            false,
            silent
              ? undefined
              : (p) =>
                  setAnalysisProgress({
                    label: `Рендеринг аудіо для DAW (${Math.round(p * 100)}%)…`,
                    value: p * 0.3,
                  })
          );
          if (!silent) {
            const mb = (wavBlob.size / (1024 * 1024)).toFixed(1);
            setAnalysisProgress({ label: `Передача аудіо в DAW (${mb} МБ)…`, value: 0.3 });
          }
          res = await sendJuceRenderedAudioChunked(
            wavBlob,
            projectJson,
            silent
              ? undefined
              : (p) => {
                  const mb = (wavBlob.size / (1024 * 1024)).toFixed(1);
                  setAnalysisProgress({ label: `Передача аудіо в DAW (${mb} МБ)…`, value: 0.3 + p * 0.7 });
                },
            { mode: 'full', forceProbe: !silent }
          );
        }

        if (res.ok) {
          snapshotSyncedProject(project, maxEnd);
          setHostInfo((prev) => (prev.hasEditedAudio ? prev : { ...prev, hasEditedAudio: true }));
          if (!silent) {
            const mb = res.bytes ? `${(res.bytes / (1024 * 1024)).toFixed(1)} МБ` : '';
            const modeLabel =
              res.mode === 'ara'
                ? 'ARA'
                : res.mode === 'ara-deferred'
                  ? 'ARA (очікує відтворення)'
                  : res.mode === 'insert'
                    ? 'Insert'
                    : '';
            const meta = [mb, modeLabel].filter(Boolean).join(' · ');
            showToast(meta ? `Правки застосовано в DAW (${meta})` : 'Правки застосовано в DAW', 4200);
          }
        } else if (!silent) {
          const code = res.error || 'timeout';
          showToast(
            code === 'host_unreachable'
              ? 'Немає зв’язку з VST3/ARA-плагіном — оновіть або перевстановіть плагін.'
              : `Помилка передачі в DAW (${code})`,
            9000
          );
        }
      } catch (err) {
        if (!silent) {
          const detail = err instanceof Error && err.message ? ` (${err.message})` : '';
          showToast(`Не вдалося передати аудіо в DAW${detail}.`, 9000);
        }
      } finally {
        if (!silent) setAnalysisProgress(null);
        syncingDawRef.current = false;
        setSyncingDaw(false);
        if (pendingAutoSyncRef.current) {
          pendingAutoSyncRef.current = false;
          setAutoSyncTick((t) => t + 1);
        }
      }
    },
    [inDawHost, project, bypass, computeDirtyRange, snapshotSyncedProject, showToast]
  );

  // Debounced background auto-sync to DAW after edits (and one-shot restore sync if disk edit cache is missing)
  useEffect(() => {
    if (!inDawHost || project.notes.length === 0) return;
    const orig = engineRef.current?.getOriginalBuffer();
    if (!orig || hostInfo.transferArmed || syncingDaw) return;
    if (skipNextAutoSyncRef.current) {
      skipNextAutoSyncRef.current = false;
      return;
    }

    const forceRestore = forceRestoreSyncRef.current;
    if (!autoSync && !forceRestore) return;

    const hasEdited = project.notes.some((n) => isNoteEdited(n, project.globalHarmonicEq));
    const hasDirty = hasBaseSyncedRef.current
      ? lastSyncedAlgoRef.current !== project.algorithm ||
        lastSyncedProfileRef.current !== (project.instrumentProfile ?? 'auto') ||
        computeDirtyRange(project) !== null
      : hasEdited;
    if (!hasDirty) {
      if (forceRestore) forceRestoreSyncRef.current = false;
      return;
    }

    const delayMs = forceRestore ? 150 : 650;
    const timer = window.setTimeout(() => {
      if (forceRestoreSyncRef.current) {
        forceRestoreSyncRef.current = false;
        void syncToDaw({ silent: true, forceFull: true });
      } else {
        void syncToDaw({ silent: true });
      }
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [inDawHost, autoSync, project, hostInfo.transferArmed, syncingDaw, autoSyncTick, computeDirtyRange, syncToDaw]);

  const hostBridgeStateRef = useRef({
    runAnalysis,
    snapshotSyncedProject,
    bpm: project.bpm,
    timeSigNum: project.timeSigNum,
    timeSigDen: project.timeSigDen,
    beatPhaseSec: project.beatPhaseSec ?? 0,
    isPlaying,
    timeDisplay,
    showToast,
  });
  hostBridgeStateRef.current = {
    runAnalysis,
    snapshotSyncedProject,
    bpm: project.bpm,
    timeSigNum: project.timeSigNum,
    timeSigDen: project.timeSigDen,
    beatPhaseSec: project.beatPhaseSec ?? 0,
    isPlaying,
    timeDisplay,
    showToast,
  };

  const lastAraSigRef = useRef('0');
  const lastTransferRevRef = useRef('0');
  const araRetryAfterRef = useRef(0);
  const transferRetryAfterRef = useRef(0);
  const hasTransferLoadedRef = useRef(false);
  const restoredSavedProjectRef = useRef(false);
  const loadingHostAudioRef = useRef(false);
  const lastHostPlayheadRef = useRef(-1);
  const syncedInitialBypassRef = useRef(false);

  const handleRefreshAra = useCallback(() => {
    if (!inDawHost) return;
    hasTransferLoadedRef.current = false;
    lastAraSigRef.current = '0';
    hasBaseSyncedRef.current = false;
    lastSyncedNoteKeysRef.current.clear();
    skipNextAutoSyncRef.current = true;
    setHostInfo((prev) => ({ ...prev, hasEditedAudio: false }));
    void sendHostCommand('refreshAra');
    showToast('Оновлення аудіо з ARA2…');
  }, [inDawHost, showToast]);

  useEffect(() => {
    if (!inDawHost) return;
    let disposed = false;
    let pollInFlight = false;

    const restoreSavedIfPresent = async (hostHasEditedAudio: boolean) => {
      if (restoredSavedProjectRef.current || disposed) return;
      const full = await fetchHostState(true);
      if (disposed || !full?.savedProjectJson) return;
      try {
        const loaded = parseProjectJson(full.savedProjectJson);
        restoredSavedProjectRef.current = true;
        const alreadyRendered = hostHasEditedAudio || Boolean(full.hasEditedAudio);
        const origDur = engineRef.current?.getOriginalBuffer()?.duration ?? loaded.durationSec;
        if (alreadyRendered) {
          hostBridgeStateRef.current.snapshotSyncedProject(loaded, origDur);
          skipNextAutoSyncRef.current = true;
          forceRestoreSyncRef.current = false;
        } else {
          hasBaseSyncedRef.current = false;
          lastSyncedNoteKeysRef.current.clear();
          const hasEdits = loaded.notes.some((n) => isNoteEdited(n, loaded.globalHarmonicEq));
          skipNextAutoSyncRef.current = !hasEdits;
          forceRestoreSyncRef.current = hasEdits;
        }
        setProject(loaded);
        setLoopStartSec(0);
        setLoopEndSec(loaded.durationSec);
        hostBridgeStateRef.current.showToast('Відновлено правки з проєкту DAW');
      } catch {
        /* ignore malformed archived state */
      }
    };

    const poll = async () => {
      if (disposed || pollInFlight) return;
      pollInFlight = true;
      try {
        const snap = await fetchHostState(false);
        if (disposed || !snap) return;

        if (!syncedInitialBypassRef.current) {
          syncedInitialBypassRef.current = true;
          if (snap.bypassed) setBypass(true);
        }

        const hasEdited = Boolean(snap.hasEditedAudio);
        setHostInfo((prev) =>
          prev.isAraBound === snap.isAraBound &&
          prev.transferArmed === snap.transferArmed &&
          prev.transferRecording === snap.transferRecording &&
          prev.hostPlaying === snap.playing &&
          prev.hasEditedAudio === hasEdited &&
          Math.abs(prev.transferSec - snap.transferSec) < 0.08
            ? prev
            : {
                isAraBound: snap.isAraBound,
                transferArmed: snap.transferArmed,
                transferRecording: snap.transferRecording,
                transferSec: snap.transferSec,
                hostPlaying: snap.playing,
                hasEditedAudio: hasEdited,
              }
        );

        const s = hostBridgeStateRef.current;
        const localTime = Math.max(0, snap.timeSec - (snap.activeOffsetSec || 0));
        if (!s.isPlaying) {
          playheadRef.current = localTime;
          if (lcdRef.current) {
            lcdRef.current.textContent =
              s.timeDisplay === 'bars'
                ? formatBarsBeats(localTime, snap.bpm || s.bpm, snap.timeSigNum || s.timeSigNum, s.beatPhaseSec)
                : formatTimecode(localTime);
          }
          if (Math.abs(localTime - lastHostPlayheadRef.current) > (snap.playing ? 0.08 : 0.02)) {
            lastHostPlayheadRef.current = localTime;
            setPlayheadSec(localTime);
          }
        }

        // Gently sync DAW host tempo & time signature whenever host provides valid values
        const nextHostBpm = snap.hasHostTempo && snap.bpm >= 40 && snap.bpm <= 240 ? Math.round(snap.bpm) : null;
        const nextHostNum =
          snap.hasHostTimeSig && snap.timeSigNum && snap.timeSigNum >= 1 && snap.timeSigNum <= 16
            ? snap.timeSigNum
            : null;
        const nextHostDen =
          snap.hasHostTimeSig && snap.timeSigDen && snap.timeSigDen >= 1 && snap.timeSigDen <= 16
            ? snap.timeSigDen
            : null;
        if (
          (nextHostBpm !== null && Math.abs(nextHostBpm - s.bpm) >= 1) ||
          (nextHostNum !== null && nextHostNum !== s.timeSigNum) ||
          (nextHostDen !== null && nextHostDen !== s.timeSigDen)
        ) {
          skipNextAutoSyncRef.current = true;
          setProject((prev) => {
            const bpm = nextHostBpm ?? prev.bpm;
            const num = nextHostNum ?? prev.timeSigNum;
            const den = nextHostDen ?? prev.timeSigDen;
            if (bpm === prev.bpm && num === prev.timeSigNum && den === prev.timeSigDen) return prev;
            return {
              ...prev,
              bpm,
              timeSigNum: num,
              timeSigDen: den,
              chords:
                prev.algorithm === 'percussive'
                  ? []
                  : detectChordsFromNotes(prev.notes, bpm, prev.durationSec, num, prev.beatPhaseSec ?? 0),
            };
          });
        }

        // 1. New or restored Transfer capture from DAW
        if (
          snap.hasTransfer &&
          snap.transferRevision !== lastTransferRevRef.current &&
          Date.now() >= transferRetryAfterRef.current &&
          !loadingHostAudioRef.current
        ) {
          loadingHostAudioRef.current = true;
          try {
            setAnalysisProgress({ label: 'Отримання захоплення Transfer…', value: 0.05 });
            const rawWav = await fetchHostAudio('transfer', snap.transferRevision);
            if (disposed) return;
            const buffer = await engineRef.current!.decodeFile(rawWav);
            if (disposed) return;
            lastTransferRevRef.current = snap.transferRevision;
            hasTransferLoadedRef.current = true;
            await s.runAnalysis(buffer, 'auto', 'Захоплення з DAW', 'uploaded');
            if ((snap.hasHostTempo ?? true) && snap.bpm >= 40 && snap.bpm <= 240) {
              skipNextAutoSyncRef.current = true;
              setProject((prev) => ({
                ...prev,
                bpm: Math.round(snap.bpm),
                timeSigNum: snap.hasHostTimeSig && snap.timeSigNum ? snap.timeSigNum : prev.timeSigNum,
                timeSigDen: snap.hasHostTimeSig && snap.timeSigDen ? snap.timeSigDen : prev.timeSigDen,
              }));
            }
            if (snap.hasSavedProject && !restoredSavedProjectRef.current) {
              await restoreSavedIfPresent(hasEdited);
            }
          } catch {
            transferRetryAfterRef.current = Date.now() + 1500;
            setAnalysisProgress(null);
            s.showToast('Не вдалося завантажити аудіо після Transfer. Повторюю спробу…');
          } finally {
            loadingHostAudioRef.current = false;
          }
          return;
        }

        // 2. New or updated ARA2 audio source from DAW
        if (
          snap.araSignature &&
          snap.araSignature !== '0' &&
          snap.araSignature !== lastAraSigRef.current &&
          Date.now() >= araRetryAfterRef.current &&
          !hasTransferLoadedRef.current &&
          !loadingHostAudioRef.current
        ) {
          loadingHostAudioRef.current = true;
          try {
            setAnalysisProgress({ label: `Отримання ARA2: ${snap.araName || 'кліп'}…`, value: 0.05 });
            const rawWav = await fetchHostAudio('ara', snap.araSignature);
            if (disposed) return;
            const buffer = await engineRef.current!.decodeFile(rawWav);
            if (disposed) return;
            lastAraSigRef.current = snap.araSignature;
            await s.runAnalysis(buffer, 'auto', snap.araName || 'ARA Audio', 'uploaded');
            if ((snap.hasHostTempo ?? true) && snap.bpm >= 40 && snap.bpm <= 240) {
              skipNextAutoSyncRef.current = true;
              setProject((prev) => ({
                ...prev,
                bpm: Math.round(snap.bpm),
                timeSigNum: snap.hasHostTimeSig && snap.timeSigNum ? snap.timeSigNum : prev.timeSigNum,
                timeSigDen: snap.hasHostTimeSig && snap.timeSigDen ? snap.timeSigDen : prev.timeSigDen,
              }));
            }
            if (snap.hasSavedProject && !restoredSavedProjectRef.current) {
              await restoreSavedIfPresent(hasEdited);
            }
          } catch {
            araRetryAfterRef.current = Date.now() + 1500;
            setAnalysisProgress(null);
            s.showToast('Не вдалося завантажити аудіо з ARA2. Повторюю спробу…');
          } finally {
            loadingHostAudioRef.current = false;
          }
          return;
        }

        // 3. Restore archived project notes when no ARA audio is bound yet
        if (
          snap.hasSavedProject &&
          !restoredSavedProjectRef.current &&
          !loadingHostAudioRef.current &&
          (!snap.araSignature || snap.araSignature === '0') &&
          !snap.hasTransfer
        ) {
          await restoreSavedIfPresent(hasEdited);
        }
      } finally {
        pollInFlight = false;
      }
    };

    void poll();
    const timer = window.setInterval(() => void poll(), 250);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [inDawHost]);

  // Global keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;

      if (e.code === 'Space') {
        e.preventDefault();
        togglePlay();
      } else if (e.key === 'l' || e.key === 'L' || e.key === 'д' || e.key === 'Д') {
        setLoopEnabled((v) => !v);
      } else if (e.key === 'b' || e.key === 'B' || e.key === 'и' || e.key === 'И') {
        const next = !bypass;
        setBypass(next);
        sendJuceBypass(next);
        resyncIfPlaying(project, next, metronome);
        showToast(next ? 'Режим A: Оригінал' : 'Режим B: Оброблено');
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        setSelectedIds(new Set(project.notes.filter((n) => !n.isGhost).map((n) => n.id)));
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selectedIds.size > 0) {
          e.preventDefault();
          handleDeleteSelected();
        }
      } else if (e.key === 'ArrowUp' && selectedIds.size > 0) {
        e.preventDefault();
        const step = e.shiftKey ? 12 : e.altKey ? 0.1 : 1;
        patchSelected((n) => ({ ...n, pitchShift: clamp(n.pitchShift + step, -24, 24) }), true);
      } else if (e.key === 'ArrowDown' && selectedIds.size > 0) {
        e.preventDefault();
        const step = e.shiftKey ? -12 : e.altKey ? -0.1 : -1;
        patchSelected((n) => ({ ...n, pitchShift: clamp(n.pitchShift + step, -24, 24) }), true);
      } else if (e.key.toLowerCase() === 'm' && selectedIds.size > 0) {
        patchSelected((n) => ({ ...n, muted: !n.muted }), true);
      } else if (e.key === 'Escape') {
        setOpenMenu(null);
        setOpenToolMenu(null);
        setActiveMacro(null);
        setShowExport(false);
      } else if (e.key >= '1' && e.key <= '6') {
        const grp = TOOL_GROUPS[Number(e.key) - 1];
        if (grp) {
          setActiveTool(groupSubTool[grp.id]);
          setNoteAssignmentMode(false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    togglePlay,
    undo,
    redo,
    project,
    bypass,
    metronome,
    resyncIfPlaying,
    showToast,
    selectedIds,
    handleDeleteSelected,
    patchSelected,
    groupSubTool,
  ]);

  const activeNoteCount = useMemo(() => project.notes.filter((n) => !n.isGhost).length, [project.notes]);
  const activeGroupId = useMemo(
    () => TOOL_GROUPS.find((g) => g.items.some((it) => it.id === activeTool))?.id ?? 'main',
    [activeTool]
  );

  const safeSlug = project.name
    .toLowerCase()
    .replace(/[^a-zа-яіїєґ0-9]+/gi, '-')
    .replace(/^-|-$/g, '') || 'melodyne-session';

  return (
    <div className="h-screen w-screen overflow-hidden flex flex-col bg-[#1D2024] text-[#E7E9ED] relative">
      {/* Hidden file inputs */}
      <input
        ref={audioInputRef}
        type="file"
        accept="audio/*,.wav,.mp3,.ogg,.flac,.m4a,.webm"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void handleImportAudioFile(f);
          e.target.value = '';
        }}
      />
      <input
        ref={trackAudioInputRef}
        type="file"
        accept="audio/*,.wav,.mp3,.ogg,.flac,.m4a,.webm"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void handleAddAudioTrackFile(f);
          e.target.value = '';
        }}
      />
      <input
        ref={projectInputRef}
        type="file"
        accept=".json,.melodyne.json"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void handleImportAudioFile(f);
          e.target.value = '';
        }}
      />

      {/* TOP BAR: 3 balanced zones (Menus — Transport — Macros & Export) */}
      <header className="h-11 shrink-0 bg-[#1D2024] border-b border-[#111316] px-2.5 flex items-center justify-between gap-2 z-30">
        {/* Left Zone: Brand logo + wordmark + Menus */}
        <div className="flex items-center gap-2 min-w-0 shrink" data-menu-root>
          <div
            className="flex items-center gap-2 shrink-0 pr-0.5"
            title="New_Melodyne — BravoUA"
          >
            <img
              src={bravoUaLogo}
              alt="BravoUA — New_Melodyne"
              referrerPolicy="no-referrer"
              className="w-7 h-7 rounded-md object-cover border border-[#3B4048] shadow-sm shrink-0"
            />
            <div className="hidden xl:flex flex-col leading-none shrink-0">
              <span className="text-[12px] font-bold tracking-tight text-white whitespace-nowrap">
                New_Melodyne
              </span>
              <span className="text-[9px] font-medium tracking-wide text-[#F28A46] uppercase whitespace-nowrap">
                BravoUA
              </span>
            </div>
          </div>

          <nav className="flex items-center gap-0.5 text-[11px] xl:text-xs">
            {/* Файл */}
            <div className="relative">
              <button
                type="button"
                onClick={() => setOpenMenu((m) => (m === 'file' ? null : 'file'))}
                className={`px-2 py-1 rounded whitespace-nowrap transition-colors ${
                  openMenu === 'file' ? 'bg-[#32363D] text-white' : 'text-[#C2C8D2] hover:text-white hover:bg-[#2A2D33]'
                }`}
              >
                Файл
              </button>
              {openMenu === 'file' && (
                <div className="absolute left-0 top-8 w-64 bg-[#23262B] border border-[#121417] rounded shadow-2xl py-1 text-xs z-50">
                  <button
                    type="button"
                    onClick={() => {
                      setOpenMenu(null);
                      audioInputRef.current?.click();
                    }}
                    className="w-full px-3 py-1.5 text-left hover:bg-[#E26D28] hover:text-white flex items-center gap-2"
                  >
                    <FolderOpen className="w-3.5 h-3.5" />
                    <span>Відкрити аудіофайл…</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setOpenMenu(null);
                      void toggleRecording();
                    }}
                    className="w-full px-3 py-1.5 text-left hover:bg-[#E26D28] hover:text-white flex items-center gap-2"
                  >
                    <Mic className="w-3.5 h-3.5" />
                    <span>{isRecording ? 'Зупинити запис' : 'Записати з мікрофона'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setOpenMenu(null);
                      projectInputRef.current?.click();
                    }}
                    className="w-full px-3 py-1.5 text-left hover:bg-[#E26D28] hover:text-white"
                  >
                    Відкрити проєкт (.json)…
                  </button>
                  <div className="my-1 border-t border-[#15171A]" />
                  <div className="px-3 py-1 text-[11px] text-[#8C939E]">Демо-сесії</div>
                  {DEMO_TRACKS.map((d) => (
                    <button
                      key={d.id}
                      type="button"
                      onClick={() => loadDemo(d.id)}
                      className={`w-full px-3 py-1.5 text-left hover:bg-[#32363D] flex flex-col ${
                        project.sourceId === d.id ? 'text-[#F28A46]' : 'text-[#E7E9ED]'
                      }`}
                    >
                      <span className="font-medium">{d.title}</span>
                      <span className="text-[10px] text-[#8C939E]">{d.subtitle}</span>
                    </button>
                  ))}
                  <div className="my-1 border-t border-[#15171A]" />
                  <button
                    type="button"
                    onClick={() => {
                      setOpenMenu(null);
                      setShowExport(true);
                    }}
                    className="w-full px-3 py-1.5 text-left hover:bg-[#E26D28] hover:text-white flex items-center gap-2"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Експортувати WAV / MIDI…</span>
                  </button>
                </div>
              )}
            </div>

            {/* Правка */}
            <div className="relative">
              <button
                type="button"
                onClick={() => setOpenMenu((m) => (m === 'edit' ? null : 'edit'))}
                className={`px-2 py-1 rounded whitespace-nowrap transition-colors ${
                  openMenu === 'edit' ? 'bg-[#32363D] text-white' : 'text-[#C2C8D2] hover:text-white hover:bg-[#2A2D33]'
                }`}
              >
                Правка
              </button>
              {openMenu === 'edit' && (
                <div className="absolute left-0 top-8 w-56 bg-[#23262B] border border-[#121417] rounded shadow-2xl py-1 text-xs z-50">
                  <button
                    type="button"
                    disabled={history.length === 0}
                    onClick={() => {
                      undo();
                      setOpenMenu(null);
                    }}
                    className="w-full px-3 py-1.5 text-left hover:bg-[#32363D] disabled:opacity-40 flex justify-between"
                  >
                    <span>Скасувати</span>
                    <span className="text-[#8C939E] font-mono text-[10px]">Ctrl+Z</span>
                  </button>
                  <button
                    type="button"
                    disabled={future.length === 0}
                    onClick={() => {
                      redo();
                      setOpenMenu(null);
                    }}
                    className="w-full px-3 py-1.5 text-left hover:bg-[#32363D] disabled:opacity-40 flex justify-between"
                  >
                    <span>Повторити</span>
                    <span className="text-[#8C939E] font-mono text-[10px]">Ctrl+Shift+Z</span>
                  </button>
                  <div className="my-1 border-t border-[#15171A]" />
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedIds(new Set(project.notes.filter((n) => !n.isGhost).map((n) => n.id)));
                      setOpenMenu(null);
                    }}
                    className="w-full px-3 py-1.5 text-left hover:bg-[#32363D] flex justify-between"
                  >
                    <span>Вибрати всі ноти</span>
                    <span className="text-[#8C939E] font-mono text-[10px]">Ctrl+A</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedIds(new Set());
                      setOpenMenu(null);
                    }}
                    className="w-full px-3 py-1.5 text-left hover:bg-[#32363D]"
                  >
                    Зняти виділення
                  </button>
                  <div className="my-1 border-t border-[#15171A]" />
                  <button
                    type="button"
                    onClick={() => {
                      commitNotes(project.notes.map(resetNoteEdits), true);
                      setOpenMenu(null);
                      showToast('Скинуто всі правки');
                    }}
                    className="w-full px-3 py-1.5 text-left hover:bg-[#32363D] text-[#F28A46]"
                  >
                    Скинути всі правки
                  </button>
                </div>
              )}
            </div>

            {/* Алгоритм */}
            <div className="relative">
              <button
                type="button"
                onClick={() => setOpenMenu((m) => (m === 'algorithm' ? null : 'algorithm'))}
                className={`px-2 py-1 rounded whitespace-nowrap transition-colors ${
                  openMenu === 'algorithm' ? 'bg-[#32363D] text-white' : 'text-[#C2C8D2] hover:text-white hover:bg-[#2A2D33]'
                }`}
              >
                Алгоритм
              </button>
              {openMenu === 'algorithm' && (
                <div className="absolute left-0 top-8 w-80 max-h-[72vh] overflow-y-auto bg-[#23262B] border border-[#121417] rounded shadow-2xl py-1 text-xs z-50">
                  <div className="px-3 pt-1.5 pb-1 text-[10px] font-semibold uppercase tracking-wide text-[#8C939E]">
                    Інструмент / профіль обробки
                  </div>
                  {INSTRUMENT_PROFILE_LIST.map((p) => {
                    const active = (project.instrumentProfile ?? 'auto') === p.id;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => void handleInstrumentProfileChange(p.id)}
                        className={`w-full px-3 py-1.5 text-left hover:bg-[#32363D] flex flex-col ${
                          active ? 'text-[#F28A46] bg-[#2D2622]' : 'text-[#E7E9ED]'
                        }`}
                      >
                        <span className="font-medium flex items-center justify-between gap-2">
                          <span>{p.label}</span>
                          {p.id !== 'auto' && (
                            <span className="text-[9px] text-[#8C939E] font-mono">
                              {p.minHz}–{p.maxHz} Hz
                            </span>
                          )}
                        </span>
                        <span className="text-[10px] text-[#8C939E] leading-tight">{p.description}</span>
                      </button>
                    );
                  })}
                  <div className="my-1.5 border-t border-[#15171A]" />
                  <div className="px-3 pt-0.5 pb-1 text-[10px] font-semibold uppercase tracking-wide text-[#8C939E]">
                    Ручний алгоритм
                  </div>
                  {ALGORITHMS.map((a) => (
                    <button
                      key={a.id}
                      type="button"
                      onClick={() => void handleAlgorithmChange(a.id)}
                      className={`w-full px-3 py-1.5 text-left hover:bg-[#32363D] flex flex-col ${
                        project.algorithm === a.id ? 'text-[#F28A46]' : 'text-[#E7E9ED]'
                      }`}
                    >
                      <span className="font-medium">{a.label}</span>
                      <span className="text-[10px] text-[#8C939E]">{a.desc}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Вигляд */}
            <div className="relative">
              <button
                type="button"
                onClick={() => setOpenMenu((m) => (m === 'view' ? null : 'view'))}
                className={`px-2 py-1 rounded whitespace-nowrap transition-colors ${
                  openMenu === 'view' ? 'bg-[#32363D] text-white' : 'text-[#C2C8D2] hover:text-white hover:bg-[#2A2D33]'
                }`}
              >
                Вигляд
              </button>
              {openMenu === 'view' && (
                <div className="absolute left-0 top-8 w-56 bg-[#23262B] border border-[#121417] rounded shadow-2xl py-1 text-xs z-50">
                  {(
                    [
                      ['showInspector', 'Панель інспектора'],
                      ['showChordTrack', 'Акордовий трек'],
                      ['showPitchCurve', 'Крива висоти'],
                      ['showSibilants', 'Підсвітка сибілянтів'],
                      ['showScaleGrid', 'Сітка тональності'],
                      ['showOriginalFrames', 'Рамки початкових нот'],
                      ['showNoteSeparations', 'Межі поділу нот'],
                    ] as [keyof ViewOptions, string][]
                  ).map(([key, label]) => (
                    <label
                      key={key}
                      className="w-full px-3 py-1.5 hover:bg-[#32363D] flex items-center gap-2 cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        checked={viewOptions[key]}
                        onChange={(e) => setViewOptions((v) => ({ ...v, [key]: e.target.checked }))}
                        className="accent-[#E26D28]"
                      />
                      <span>{label}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
          </nav>

          {/* Active session switcher */}
          <select
            value={project.sourceId === 'uploaded' || project.sourceId === 'recorded' ? '__custom__' : project.sourceId}
            onChange={(e) => {
              if (e.target.value !== '__custom__') loadDemo(e.target.value as DemoTrackId);
            }}
            className="hidden xl:block bg-[#15171A] border border-[#32363D] rounded px-2 py-1 text-[11px] text-[#D6DAE2] max-w-[200px] truncate focus:outline-none focus:border-[#E26D28]"
            aria-label="Активна сесія"
          >
            {(project.sourceId === 'uploaded' || project.sourceId === 'recorded') && (
              <option value="__custom__">{project.name}</option>
            )}
            {DEMO_TRACKS.map((d) => (
              <option key={d.id} value={d.id}>
                {d.title}
              </option>
            ))}
          </select>
        </div>

        {/* Center Zone: Transport + LCD Counter + BPM */}
        <div className="flex items-center gap-1.5 shrink-0">
          <div className="flex items-center bg-[#15171A] border border-[#32363D] rounded p-0.5 gap-0.5">
            <button
              type="button"
              onClick={() => {
                playStartAnchorRef.current = 0;
                playheadRef.current = 0;
                setPlayheadSec(0);
                if (isPlaying) startPlaybackAt(0);
              }}
              className="p-1 text-[#C2C8D2] hover:text-white hover:bg-[#2A2D33] rounded"
              title="На початок"
            >
              <SkipBack className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={togglePlay}
              className={`p-1 rounded transition-colors ${
                isPlaying ? 'bg-[#E26D28] text-white' : 'text-[#E7E9ED] hover:bg-[#2A2D33]'
              }`}
              title={isPlaying ? 'Пауза (Space)' : 'Відтворити (Space)'}
            >
              {isPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            </button>
            <button
              type="button"
              onClick={stopToAnchor}
              className="p-1 text-[#C2C8D2] hover:text-white hover:bg-[#2A2D33] rounded"
              title="Стоп (повернення до точки старту; повторно — на 0:00)"
            >
              <Square className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setLoopEnabled((v) => !v)}
              className={`p-1 rounded transition-colors ${
                loopEnabled ? 'text-[#F28A46] bg-[#302723]' : 'text-[#8C939E] hover:text-white hover:bg-[#2A2D33]'
              }`}
              title="Цикл (L)"
            >
              <Repeat className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void toggleRecording()}
              className={`p-1 rounded transition-colors ${
                isRecording ? 'bg-[#C9362B] text-white' : 'text-[#C96B63] hover:text-[#FF7F73] hover:bg-[#2A2D33]'
              }`}
              title={isRecording ? 'Зупинити запис' : 'Запис з мікрофона'}
            >
              <Circle className="w-3.5 h-3.5 fill-current" />
            </button>
          </div>

          {/* LCD Position Display */}
          <button
            ref={lcdRef}
            type="button"
            onClick={() => setTimeDisplay((m) => (m === 'bars' ? 'time' : 'bars'))}
            className="w-[84px] xl:w-24 h-7 bg-[#121417] border border-[#32363D] rounded px-1.5 font-mono tabular-nums text-[11px] xl:text-xs font-medium text-[#ECEFF4] hover:border-[#4E5460] text-center"
            title="Натисніть, щоб перемкнути такти / секунди"
          >
            {isRecording
              ? formatTimecode(recordingSec)
              : timeDisplay === 'bars'
              ? formatBarsBeats(playheadSec, project.bpm, project.timeSigNum, project.beatPhaseSec ?? 0)
              : formatTimecode(playheadSec)}
          </button>

          {/* Tempo, Tempo Map & Time Signature */}
          <div className="relative hidden md:flex items-center bg-[#121417] border border-[#32363D] rounded h-7 px-1.5 gap-1 text-[11px] font-mono tabular-nums" data-menu-root>
            <input
              type="number"
              min={40}
              max={240}
              step={1}
              value={project.bpm}
              onChange={(e) => {
                const bpm = clamp(Number(e.target.value) || 120, 40, 240);
                setProject((prev) => ({
                  ...prev,
                  bpm,
                  chords:
                    prev.algorithm === 'percussive'
                      ? []
                      : detectChordsFromNotes(prev.notes, bpm, prev.durationSec, prev.timeSigNum, prev.beatPhaseSec ?? 0),
                }));
              }}
              className="w-8 bg-transparent text-[#ECEFF4] text-right focus:outline-none"
              aria-label="Темп BPM"
            />
            <span className="hidden xl:inline text-[#7E8591]">BPM</span>
            <button
              type="button"
              onClick={() => setShowTempoMap((v) => !v)}
              className={`px-1 py-0.5 rounded text-[10px] font-sans transition-colors ${
                showTempoMap || (project.tempoMap?.length ?? 0) > 0
                  ? 'bg-[#302723] text-[#F28A46]'
                  : 'text-[#8C939E] hover:text-white hover:bg-[#23262B]'
              }`}
              title="Карта змінного темпу (Tempo Map)"
            >
              <span className="hidden xl:inline">Карта</span>
              <span className="xl:hidden">~</span>
              {(project.tempoMap?.length ?? 0) > 0 ? `(${project.tempoMap!.length})` : ''}
            </button>
            <span className="text-[#3B4048]">|</span>
            <select
              value={project.timeSigNum}
              onChange={(e) => {
                const num = Number(e.target.value);
                setProject((prev) => ({
                  ...prev,
                  timeSigNum: num,
                  chords:
                    prev.algorithm === 'percussive'
                      ? []
                      : detectChordsFromNotes(prev.notes, prev.bpm, prev.durationSec, num, prev.beatPhaseSec ?? 0),
                }));
              }}
              className="bg-transparent text-[#ECEFF4] focus:outline-none cursor-pointer"
              aria-label="Розмір такту"
            >
              <option value={4} className="bg-[#1D2024]">4/4</option>
              <option value={3} className="bg-[#1D2024]">3/4</option>
              <option value={6} className="bg-[#1D2024]">6/8</option>
            </select>
            {showTempoMap && (
              <TempoMapPopover
                baseBpm={project.bpm}
                tempoMap={project.tempoMap ?? []}
                playheadSec={playheadSec}
                durationSec={project.durationSec}
                onChange={(next: TempoPoint[]) => setProject((prev) => ({ ...prev, tempoMap: next }))}
                onClose={() => setShowTempoMap(false)}
              />
            )}
          </div>

          <button
            type="button"
            onClick={() => {
              const next = !metronome;
              setMetronome(next);
              resyncIfPlaying(project, bypass, next);
            }}
            className={`hidden sm:flex items-center px-2 h-7 text-[11px] rounded border transition-colors whitespace-nowrap ${
              metronome
                ? 'bg-[#302723] border-[#E26D28] text-[#F28A46]'
                : 'bg-[#15171A] border-[#32363D] text-[#9EA5B0] hover:text-white'
            }`}
            title="Метроном"
          >
            Клік
          </button>
        </div>

        {/* Right Zone: Macros + Primary Export */}
        <div className="flex items-center gap-1.5 shrink-0" data-menu-root>
          <div className="hidden lg:flex items-center bg-[#15171A] border border-[#32363D] rounded p-0.5 gap-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setActiveMacro((m) => (m === 'pitch' ? null : 'pitch'))}
              className={`px-1.5 xl:px-2 py-1 rounded whitespace-nowrap transition-colors ${
                activeMacro === 'pitch' ? 'bg-[#32363D] text-white' : 'text-[#C2C8D2] hover:text-white'
              }`}
              title="Макрос корекції висоти"
            >
              Висота
            </button>
            <button
              type="button"
              onClick={() => setActiveMacro((m) => (m === 'time' ? null : 'time'))}
              className={`px-1.5 xl:px-2 py-1 rounded whitespace-nowrap flex items-center gap-1 transition-colors ${
                activeMacro === 'time' ? 'bg-[#32363D] text-white' : 'text-[#C2C8D2] hover:text-white'
              }`}
              title="Макрос квантизації ритму"
            >
              <Clock className="w-3 h-3 hidden xl:inline" />
              <span>Ритм</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveMacro((m) => (m === 'level' ? null : 'level'))}
              className={`px-1.5 xl:px-2 py-1 rounded whitespace-nowrap flex items-center gap-1 transition-colors ${
                activeMacro === 'level' ? 'bg-[#32363D] text-white' : 'text-[#C2C8D2] hover:text-white'
              }`}
              title="Макрос вирівнювання гучності"
            >
              <SlidersHorizontal className="w-3 h-3 hidden xl:inline" />
              <span>Рівень</span>
            </button>
          </div>

          {inDawHost && (
            <>
              {hostInfo.isAraBound && (
                <button
                  type="button"
                  onClick={handleRefreshAra}
                  className="h-7 w-7 flex items-center justify-center rounded border bg-[#15171A] border-[#4E5562] text-[#C8CDD6] hover:text-white hover:bg-[#2A2D33] transition-colors shrink-0"
                  title="Оновити аудіо з ARA2"
                  aria-label="Оновити аудіо з ARA2"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                </button>
              )}
              <button
                type="button"
                onClick={() => void toggleDawTransfer()}
                className={`h-7 px-2 text-[11px] xl:text-xs font-medium rounded border flex items-center gap-1 transition-colors whitespace-nowrap shrink-0 ${
                  hostInfo.transferArmed
                    ? 'bg-[#C9362B] border-[#E04F44] text-white'
                    : 'bg-[#15171A] border-[#4E5562] text-[#E7E9ED] hover:bg-[#2A2D33]'
                }`}
                title="Захопити аудіо з доріжки DAW під час відтворення (Play)"
              >
                <Circle className="w-2.5 h-2.5 fill-current" />
                <span>
                  {hostInfo.transferRecording
                    ? `Стоп ${formatTimecode(hostInfo.transferSec).slice(0, 5)}`
                    : hostInfo.transferArmed
                    ? 'Play…'
                    : 'Transfer'}
                </span>
              </button>
              <button
                type="button"
                onClick={() => setAutoSync((v) => !v)}
                className={`h-7 px-1.5 text-[11px] font-medium rounded border transition-colors whitespace-nowrap shrink-0 ${
                  autoSync
                    ? 'bg-[#302723] border-[#E26D28] text-[#F28A46]'
                    : 'bg-[#15171A] border-[#32363D] text-[#9EA5B0] hover:text-white'
                }`}
                title="Автоматично синхронізувати правки з DAW"
                aria-pressed={autoSync}
              >
                Авто
              </button>
              <button
                type="button"
                aria-disabled={syncingDaw || project.notes.length === 0}
                onClick={() => void syncToDaw({ forceFull: false, silent: false })}
                className={`h-7 px-2 xl:px-3 text-[11px] xl:text-xs font-medium bg-[#32363D] hover:bg-[#3F454F] border border-[#4E5562] text-white rounded transition-colors whitespace-nowrap shrink-0 ${
                  syncingDaw || project.notes.length === 0 ? 'opacity-55' : ''
                }`}
                title={
                  project.notes.length === 0
                    ? 'Спочатку завантажте або розпізнайте ноти'
                    : syncingDaw
                      ? 'Йде передача аудіо в DAW…'
                      : 'Передати відредаговане аудіо в DAW'
                }
              >
                {syncingDaw && analysisProgress ? (
                  `Рендер ${Math.round(analysisProgress.value * 100)}%`
                ) : syncingDaw ? (
                  'Передача…'
                ) : (
                  <>
                    <span className="hidden xl:inline">Застосувати в DAW</span>
                    <span className="xl:hidden">У DAW</span>
                  </>
                )}
              </button>
            </>
          )}

          <button
            type="button"
            onClick={() => setShowExport(true)}
            className="h-7 px-2.5 text-[11px] xl:text-xs font-medium bg-[#E26D28] hover:bg-[#EB7B36] text-white rounded transition-colors whitespace-nowrap shrink-0"
          >
            Експорт
          </button>

          <MacroPopover
            active={activeMacro}
            selectedCount={selectedIds.size}
            totalCount={activeNoteCount}
            visibleTrackCount={visibleTrackCount}
            hasReferenceTrack={Boolean(referenceTrack)}
            onClose={() => setActiveMacro(null)}
            onApplyPitch={applyMacroPitch}
            onApplyTime={applyMacroTime}
            onApplyLevel={applyMacroLevel}
          />
        </div>
      </header>

      {/* SECONDARY TOOL & SNAP BAR */}
      <div className="h-10 shrink-0 bg-[#272A30] border-b border-[#14161A] px-3 flex items-center justify-between gap-3 z-20">
        {/* 6 Melodyne Tool Groups */}
        <div className="flex items-center gap-1" data-menu-root>
          {TOOL_GROUPS.map((grp) => {
            const currentSub = groupSubTool[grp.id];
            const isActive = !noteAssignmentMode && activeGroupId === grp.id;
            const hasSub = grp.items.length > 1;
            const subDef = grp.items.find((it) => it.id === currentSub) ?? grp.items[0];

            return (
              <div key={grp.id} className="relative flex items-center">
                <button
                  type="button"
                  onClick={() => {
                    setActiveTool(currentSub);
                    setNoteAssignmentMode(false);
                    setOpenToolMenu(null);
                  }}
                  className={`h-7 px-2 flex items-center gap-1.5 text-[11px] font-medium border transition-colors whitespace-nowrap ${
                    hasSub ? 'rounded-l border-r-0' : 'rounded'
                  } ${
                    isActive
                      ? 'bg-[#E26D28] border-[#C55315] text-white'
                      : 'bg-[#1D2024] border-[#383D46] text-[#C8CDD6] hover:text-white hover:bg-[#32363D]'
                  }`}
                  title={`${subDef.label} (${grp.hotkey}) — ${subDef.hint}`}
                >
                  {renderSubToolIcon(currentSub, 'w-3.5 h-3.5')}
                  <span className="hidden md:inline">{subDef.label.split(' ')[0]}</span>
                </button>
                {hasSub && (
                  <button
                    type="button"
                    onClick={() => setOpenToolMenu((m) => (m === grp.id ? null : grp.id))}
                    className={`h-7 px-1 flex items-center border rounded-r transition-colors ${
                      isActive
                        ? 'bg-[#CC5B1B] border-[#B24B12] text-white'
                        : 'bg-[#1D2024] border-[#383D46] text-[#9EA5B0] hover:text-white hover:bg-[#32363D]'
                    }`}
                    aria-label={`Підінструменти: ${grp.label}`}
                  >
                    <ChevronDown className="w-3 h-3" />
                  </button>
                )}
                {openToolMenu === grp.id && (
                  <div className="absolute left-0 top-8 w-64 bg-[#23262B] border border-[#121417] rounded shadow-2xl py-1 text-xs z-50">
                    {grp.items.map((it) => (
                      <button
                        key={it.id}
                        type="button"
                        onClick={() => {
                          setGroupSubTool((prev) => ({ ...prev, [grp.id]: it.id }));
                          setActiveTool(it.id);
                          setNoteAssignmentMode(false);
                          setOpenToolMenu(null);
                        }}
                        className={`w-full px-3 py-1.5 text-left hover:bg-[#32363D] flex items-start gap-2.5 ${
                          activeTool === it.id ? 'text-[#F28A46]' : 'text-[#E7E9ED]'
                        }`}
                      >
                        <span className="mt-0.5 shrink-0">{renderSubToolIcon(it.id, 'w-3.5 h-3.5')}</span>
                        <span className="flex flex-col">
                          <span className="font-medium">{it.label}</span>
                          <span className="text-[10px] text-[#8C939E]">{it.hint}</span>
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}

          {/* Note Assignment Mode toggle (Melodyne 5 wrench/DNA detector) */}
          <div className="h-5 w-px bg-[#3A3F48] mx-1.5" />
          <button
            type="button"
            onClick={() => setNoteAssignmentMode((v) => !v)}
            className={`h-7 px-2.5 flex items-center gap-1.5 text-[11px] font-medium rounded border transition-colors whitespace-nowrap ${
              noteAssignmentMode
                ? 'bg-[#3C2F27] border-[#E26D28] text-[#F59A5B]'
                : 'bg-[#1D2024] border-[#383D46] text-[#C8CDD6] hover:text-white hover:bg-[#32363D]'
            }`}
            title="Режим призначення нот (перегляд і активація прихованих обертонів DNA)"
          >
            <Wrench className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Призначення DNA</span>
          </button>
          <button
            type="button"
            onClick={() => setShowTracksPanel((v) => !v)}
            className={`h-7 px-2.5 flex items-center gap-1.5 text-[11px] font-medium rounded border transition-colors whitespace-nowrap ${
              showTracksPanel
                ? 'bg-[#302723] border-[#E26D28] text-[#F28A46]'
                : 'bg-[#1D2024] border-[#383D46] text-[#C8CDD6] hover:text-white hover:bg-[#32363D]'
            }`}
            title="Мультитрек: керування кількома доріжками та референсом"
            aria-pressed={showTracksPanel}
          >
            <Layers className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Доріжки</span>
            {tracks.length > 1 && (
              <span className="font-mono text-[10px] opacity-80">{tracks.length}</span>
            )}
          </button>
        </div>

        {/* Snap, Time Grid, Undo/Redo, Bypass */}
        <div className="flex items-center gap-2 text-[11px] shrink-0">
          <div className="hidden sm:flex items-center gap-1.5">
            <span className="text-[#8C939E]">Висота:</span>
            <select
              value={pitchSnap}
              onChange={(e) => setPitchSnap(e.target.value as PitchSnapMode)}
              className="h-7 bg-[#17191D] border border-[#383D46] rounded px-1.5 text-[11px] text-[#E7E9ED] focus:outline-none focus:border-[#E26D28]"
              aria-label="Прив'язка висоти"
            >
              <option value="none">Вільно</option>
              <option value="chromatic">Хроматично</option>
              <option value="scale">Тональність</option>
              <option value="chord">Акорди</option>
            </select>
          </div>

          <div className="hidden md:flex items-center gap-1.5">
            <span className="text-[#8C939E]">Інстр.:</span>
            <select
              value={project.instrumentProfile ?? 'auto'}
              onChange={(e) => void handleInstrumentProfileChange(e.target.value as InstrumentProfile)}
              className="h-7 bg-[#17191D] border border-[#383D46] rounded px-1.5 text-[11px] text-[#E7E9ED] focus:outline-none focus:border-[#E26D28] max-w-[132px]"
              aria-label="Профіль інструмента"
              title="Оберіть інструмент для точного розпізнавання та обробки"
            >
              {INSTRUMENT_PROFILE_LIST.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.shortLabel}
                </option>
              ))}
            </select>
          </div>

          <div className="hidden md:flex items-center gap-1.5">
            <span className="text-[#8C939E]">Сітка:</span>
            <select
              value={timeGrid}
              onChange={(e) => setTimeGrid(e.target.value as TimeGridMode)}
              className="h-7 bg-[#17191D] border border-[#383D46] rounded px-1.5 text-[11px] font-mono text-[#E7E9ED] focus:outline-none focus:border-[#E26D28]"
              aria-label="Ритмічна сітка"
            >
              <option value="auto">Авто</option>
              <option value="free">Вільно</option>
              <option value="1/4">1/4</option>
              <option value="1/8">1/8</option>
              <option value="1/16">1/16</option>
              <option value="1/8T">1/8T</option>
            </select>
          </div>

          <div className="flex items-center gap-0.5 border-l border-[#3A3F48] pl-2">
            <button
              type="button"
              disabled={history.length === 0}
              onClick={undo}
              className="h-7 w-7 flex items-center justify-center rounded text-[#C8CDD6] hover:text-white hover:bg-[#32363D] disabled:opacity-35"
              title="Скасувати (Ctrl+Z)"
            >
              <Undo2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              disabled={future.length === 0}
              onClick={redo}
              className="h-7 w-7 flex items-center justify-center rounded text-[#C8CDD6] hover:text-white hover:bg-[#32363D] disabled:opacity-35"
              title="Повторити (Ctrl+Shift+Z)"
            >
              <Redo2 className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* A/B Original Bypass */}
          <button
            type="button"
            onClick={() => {
              const next = !bypass;
              setBypass(next);
              sendJuceBypass(next);
              resyncIfPlaying(project, next, metronome);
            }}
            className={`h-7 px-2.5 rounded border text-[11px] font-medium transition-colors whitespace-nowrap ${
              bypass
                ? 'bg-[#3C2F27] border-[#E26D28] text-[#F59A5B]'
                : 'bg-[#1D2024] border-[#383D46] text-[#B4BAC4] hover:text-white'
            }`}
            title="Порівняння A/B: прослухати оригінал без правок (B)"
          >
            {bypass ? 'Оригінал (A)' : 'Оброблено (B)'}
          </button>
        </div>
      </div>

      {/* MAIN WORKSPACE */}
      <main className="flex-1 flex min-h-0 overflow-hidden">
        {showTracksPanel && (
          <TracksPanel
            tracks={tracks}
            activeTrackId={activeTrackId}
            onSelectTrack={switchTrack}
            onToggleVisible={toggleTrackVisible}
            onToggleMuted={toggleTrackMuted}
            onToggleSolo={toggleTrackSolo}
            onSetReference={setTrackReference}
            onDeleteTrack={deleteTrack}
            onAddAudioTrack={() => trackAudioInputRef.current?.click()}
            onAddDemoTrack={addDemoTrack}
            onQuantizeToRef={handleQuantizeToRef}
            onClose={() => setShowTracksPanel(false)}
          />
        )}
        {viewOptions.showInspector && (
          <InspectorPanel
            project={project}
            selectedIds={selectedIds}
            onSelectIds={setSelectedIds}
            onPatchSelected={patchSelected}
            onPatchNoteById={patchNoteById}
            onResetSelected={handleResetSelected}
            onDeleteSelected={handleDeleteSelected}
            onSnapSelected={handleSnapSelected}
            onScaleChange={(scale: ScaleConfig) => setProject((prev) => ({ ...prev, scale }))}
            onAutoDetectKey={handleAutoDetectKey}
            onGlobalHarmonicEqChange={(eq) => {
              setProject((prev) => {
                const nextProj = { ...prev, globalHarmonicEq: eq };
                resyncIfPlaying(nextProj);
                return nextProj;
              });
            }}
            onAuditionPitch={(midi, timbre) =>
              engineRef.current?.auditionPitch(midi, project.scale.referenceHz, timbre)
            }
            playheadSec={playheadSec}
          />
        )}

        <NoteEditorStage
          project={project}
          referenceTracks={referenceTracksOverlay}
          selectedIds={selectedIds}
          onSelectIds={setSelectedIds}
          activeTool={activeTool}
          pitchSnap={pitchSnap}
          timeGrid={timeGrid}
          viewOptions={viewOptions}
          noteAssignmentMode={noteAssignmentMode}
          onDetectionThresholdChange={handleDetectionThresholdChange}
          onCommitNotes={commitNotes}
          onUpdateChord={handleUpdateChord}
          onAuditionPitch={(midi, timbre) =>
            engineRef.current?.auditionPitch(midi, project.scale.referenceHz, timbre)
          }
          onAuditionNote={(note) =>
            engineRef.current?.auditionNote(
              note,
              project.scale.referenceHz,
              project.algorithm,
              project.instrumentProfile
            )
          }
          emptyMessage={
            inDawHost
              ? hostInfo.transferRecording
                ? `Йде захоплення аудіо (${formatTimecode(hostInfo.transferSec).slice(0, 5)})… Зупиніть Play у DAW або натисніть «Стоп», щоб почати аналіз.`
                : hostInfo.transferArmed
                ? 'Transfer активний — запустіть Play у DAW, щоб записати фрагмент доріжки.'
                : hostInfo.isAraBound
                ? 'Очікування аудіо з ARA2… Переконайтесь, що на доріжці є аудіокліп, або натисніть «Transfer» чи перетягніть WAV/MP3 сюди.'
                : 'Плагін відкрито без ARA2 (як звичайний FX). Натисніть «Transfer» і Play у DAW для захоплення аудіо, або відкрийте WAV/MP3. Для автозчитування у REAPER додайте його через Take FX / ARA.'
              : undefined
          }
          playheadSec={playheadSec}
          playheadRef={playheadRef}
          isPlaying={isPlaying}
          isHostPlaying={hostInfo.hostPlaying}
          waveformPeaks={waveformPeaks}
          followPlayhead={followPlayhead}
          onToggleFollowPlayhead={() => setFollowPlayhead((v) => !v)}
          onSeek={(sec) => {
            playStartAnchorRef.current = sec;
            playheadRef.current = sec;
            setPlayheadSec(sec);
            if (isPlaying) startPlaybackAt(sec);
          }}
          loopEnabled={loopEnabled}
          loopStartSec={loopStartSec}
          loopEndSec={loopEndSec}
          onLoopChange={(s, e) => {
            const safeS = clamp(s, 0, Math.max(0, project.durationSec - 0.15));
            const safeE = clamp(e, safeS + 0.15, project.durationSec);
            setLoopStartSec(safeS);
            setLoopEndSec(safeE);
            if (!loopEnabled) setLoopEnabled(true);
          }}
          masterVolume={masterVolume}
          onMasterVolumeChange={(v) => {
            setMasterVolume(v);
            engineRef.current?.setMasterVolume(v);
          }}
          getMeterLevel={() => engineRef.current?.getMeterLevel() ?? 0}
          onDropAudioFile={(file) => void handleImportAudioFile(file)}
          onOpenAudioFile={() => audioInputRef.current?.click()}
        />
      </main>

      {/* Export Modal */}
      {showExport && (
        <ExportModal
          project={project}
          onClose={() => setShowExport(false)}
          onExportWav={async (bitDepth, sampleRate, includeOriginal) => {
            const blob = await engineRef.current!.renderToWav(project, bitDepth, sampleRate, includeOriginal);
            triggerBlobDownload(blob, `${safeSlug}-${bitDepth}bit.wav`);
            showToast(`Збережено ${safeSlug}-${bitDepth}bit.wav`);
          }}
          onExportMidi={() => {
            const blob = encodeNotesToMidi(
              project.notes,
              project.bpm,
              project.timeSigNum,
              project.timeSigDen,
              project.name,
              project.beatPhaseSec ?? 0
            );
            triggerBlobDownload(blob, `${safeSlug}.mid`);
            showToast(`Збережено ${safeSlug}.mid`);
          }}
          onExportProject={() => {
            const blob = encodeProjectToJson(project);
            triggerBlobDownload(blob, `${safeSlug}.melodyne.json`);
            showToast(`Збережено ${safeSlug}.melodyne.json`);
          }}
          onExportVst3Source={() => {
            const blob = buildVst3AraSourceZip();
            triggerBlobDownload(blob, 'BravoUA-New_Melodyne-VST3-ARA-Source.zip');
            showToast('Збережено C++-проєкт VST3/ARA2 (.zip)');
          }}
        />
      )}

      {/* Analysis Progress Overlay */}
      {analysisProgress && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <div className="w-80 bg-[#23262B] border border-[#3B4048] rounded-md p-4 shadow-2xl">
            <div className="text-xs font-semibold text-white mb-2">{analysisProgress.label}</div>
            <div className="h-2 bg-[#141619] rounded overflow-hidden border border-[#32363D]">
              <div
                className="h-full bg-[#E26D28] transition-[width] duration-150"
                style={{ width: `${Math.round(analysisProgress.value * 100)}%` }}
              />
            </div>
            <div className="mt-1.5 text-right font-mono tabular-nums text-[11px] text-[#9EA5B0]">
              {Math.round(analysisProgress.value * 100)}%
            </div>
          </div>
        </div>
      )}

      {/* Subtle transient feedback toast */}
      {toast && (
        <div className="fixed bottom-11 right-4 z-50 max-w-md bg-[#1B1E23] border border-[#454B55] text-[#F1F3F6] px-3 py-2 rounded shadow-xl text-xs">
          {toast.msg}
        </div>
      )}
    </div>
  );
}
