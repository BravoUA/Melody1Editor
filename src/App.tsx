import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  Circle,
  Clock,
  Download,
  FolderOpen,
  Mic,
  Pause,
  Play,
  Redo2,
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
  MacroLevelState,
  MacroPitchState,
  MacroTimeState,
  NoteBlob,
  PitchSnapMode,
  ProjectState,
  ScaleConfig,
  SubToolId,
  TimeDisplayMode,
  TimeGridMode,
  ToolGroupId,
  ViewOptions,
} from './types/melodyne';
import { analyzeAudioBuffer } from './audio/analyzer';
import { buildDemoProject, DEMO_TRACKS } from './audio/demoTracks';
import { MelodyneAudioEngine } from './audio/engine';
import {
  encodeNotesToMidi,
  encodeProjectToJson,
  parseProjectJson,
  triggerBlobDownload,
} from './audio/exporters';
import {
  base64ToBlob,
  blobToBase64,
  isJuceHost,
  notifyJuceUiReady,
  sendJuceBypass,
  sendJuceRenderedAudio,
  subscribeJuceEvents,
} from './audio/juceBridge';
import { buildVst3AraSourceZip } from './audio/vst3Package';
import {
  adaptNotesToChord,
  beatToSec,
  CHORD_TEMPLATES,
  detectChordsFromNotes,
  formatBarsBeats,
  formatTimecode,
  getChordAtBeat,
  makeChordLabel,
  secToBeat,
  snapMidiToChord,
  snapMidiToScale,
  snapPitch,
  snapSecToGrid,
} from './audio/musicTheory';
import { clamp, cloneNotes, lerp, resetNoteEdits } from './audio/noteUtils';
import { ExportModal } from './components/ExportModal';
import { InspectorPanel } from './components/InspectorPanel';
import { type ActiveMacroId, MacroPopover } from './components/MacroPopover';
import { NoteEditorStage } from './components/NoteEditorStage';
import { renderSubToolIcon } from './components/ToolIcons';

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

export default function App() {
  const engineRef = useRef<MelodyneAudioEngine | null>(null);
  if (!engineRef.current) {
    engineRef.current = new MelodyneAudioEngine();
  }

  const [project, setProject] = useState<ProjectState>(() => buildDemoProject('poly-piano'));
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set(['pp-5']));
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
  const [loopEnabled, setLoopEnabled] = useState(true);
  const [loopStartSec, setLoopStartSec] = useState(0);
  const [loopEndSec, setLoopEndSec] = useState(() => beatToSec(16, 92));

  // Recording & analysis progress
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSec, setRecordingSec] = useState(0);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recordChunksRef = useRef<BlobPart[]>([]);
  const [analysisProgress, setAnalysisProgress] = useState<{ label: string; value: number } | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const audioInputRef = useRef<HTMLInputElement | null>(null);
  const projectInputRef = useRef<HTMLInputElement | null>(null);
  const lcdRef = useRef<HTMLButtonElement | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3200);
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
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, []);

  // Playback engine controls
  const stopPlayback = useCallback((resetToZero = false) => {
    engineRef.current?.stopPlayback();
    setIsPlaying(false);
    if (resetToZero) {
      playheadRef.current = 0;
      setPlayheadSec(0);
    } else {
      setPlayheadSec(playheadRef.current);
    }
  }, []);

  const startPlaybackAt = useCallback(
    (sec: number, proj = project, isBypass = bypass, isMetro = metronome) => {
      const clamped = clamp(sec, 0, Math.max(0.1, proj.durationSec - 0.02));
      playheadRef.current = clamped;
      setPlayheadSec(clamped);
      engineRef.current?.startPlayback(proj, clamped, {
        bypass: isBypass,
        metronome: isMetro,
        loopEndSec: loopEnabled && loopEndSec > loopStartSec ? loopEndSec : proj.durationSec,
      });
      setIsPlaying(true);
    },
    [project, bypass, metronome, loopEnabled, loopStartSec, loopEndSec]
  );

  const togglePlay = useCallback(() => {
    if (isPlaying) {
      stopPlayback(false);
    } else {
      const start = playheadRef.current >= project.durationSec - 0.05 ? 0 : playheadRef.current;
      startPlaybackAt(start);
    }
  }, [isPlaying, stopPlayback, project.durationSec, startPlaybackAt]);

  // Keep playheadRef & LCD readout updated smoothly while playing, handle looping
  useEffect(() => {
    if (!isPlaying) return;
    let raf = 0;
    const tick = () => {
      const engine = engineRef.current;
      if (!engine) return;
      const now = engine.getCurrentTimeSec();
      const endPoint = loopEnabled && loopEndSec > loopStartSec + 0.2 ? loopEndSec : project.durationSec;

      if (now >= endPoint) {
        if (loopEnabled && loopEndSec > loopStartSec + 0.2) {
          startPlaybackAt(loopStartSec);
          return;
        }
        stopPlayback(false);
        playheadRef.current = 0;
        setPlayheadSec(0);
        return;
      }

      playheadRef.current = now;
      if (lcdRef.current) {
        lcdRef.current.textContent =
          timeDisplay === 'bars'
            ? formatBarsBeats(now, project.bpm, project.timeSigNum)
            : formatTimecode(now);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [isPlaying, loopEnabled, loopStartSec, loopEndSec, project.durationSec, project.bpm, project.timeSigNum, timeDisplay, startPlaybackAt, stopPlayback]);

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
            ? detectChordsFromNotes(nextNotes, prev.bpm, prev.durationSec, prev.timeSigNum)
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
              ? detectChordsFromNotes(nextNotes, prev.bpm, prev.durationSec, prev.timeSigNum)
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
              ? detectChordsFromNotes(nextNotes, prev.bpm, prev.durationSec, prev.timeSigNum)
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
              ? detectChordsFromNotes(last, prev.bpm, prev.durationSec, prev.timeSigNum)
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
              ? detectChordsFromNotes(next, prev.bpm, prev.durationSec, prev.timeSigNum)
              : prev.chords,
        };
        resyncIfPlaying(nextProj);
        return nextProj;
      });
      return f.slice(1);
    });
  }, [resyncIfPlaying]);

  // Load demo session
  const loadDemo = useCallback(
    (id: DemoTrackId) => {
      stopPlayback(true);
      engineRef.current?.setOriginalBuffer(null);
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

  // Run real DSP analysis on an AudioBuffer
  const runAnalysis = useCallback(
    async (buffer: AudioBuffer, algorithm: AlgorithmType, name: string, sourceId: 'uploaded' | 'recorded') => {
      stopPlayback(true);
      setAnalysisProgress({ label: `Аналіз (${ALGORITHMS.find((a) => a.id === algorithm)?.label})…`, value: 0.05 });
      try {
        const result = await analyzeAudioBuffer(buffer, algorithm, project.scale.referenceHz, (p) => {
          setAnalysisProgress((prev) => (prev ? { ...prev, value: p } : null));
        });
        engineRef.current?.setOriginalBuffer(buffer);
        const nextProj: ProjectState = {
          name,
          sourceId,
          algorithm,
          bpm: result.bpm,
          timeSigNum: 4,
          timeSigDen: 4,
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
        showToast(`Проаналізовано: ${result.notes.filter((n) => !n.isGhost).length} нот`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Не вдалося проаналізувати аудіофайл.');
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
        await runAnalysis(buffer, project.algorithm, file.name.replace(/\.[^.]+$/, ''), 'uploaded');
      } catch {
        setAnalysisProgress(null);
        showToast('Непідтримуваний формат аудіо. Спробуйте WAV, MP3, OGG або FLAC.');
      }
    },
    [project.algorithm, runAnalysis, stopPlayback, showToast]
  );

  // Switch algorithm (re-analyzes uploaded/recorded audio buffer if present!)
  const handleAlgorithmChange = useCallback(
    async (algo: AlgorithmType) => {
      setOpenMenu(null);
      const orig = engineRef.current?.getOriginalBuffer();
      if (orig && (project.sourceId === 'uploaded' || project.sourceId === 'recorded')) {
        await runAnalysis(orig, algo, project.name, project.sourceId);
      } else {
        setProject((prev) => ({
          ...prev,
          algorithm: algo,
          chords:
            algo === 'percussive'
              ? []
              : detectChordsFromNotes(prev.notes, prev.bpm, prev.durationSec, prev.timeSigNum),
        }));
        showToast(`Алгоритм: ${ALGORITHMS.find((a) => a.id === algo)?.label}`);
      }
    },
    [project.sourceId, project.name, runAnalysis, showToast]
  );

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
          await runAnalysis(buffer, 'melodic', 'Запис з мікрофона', 'recorded');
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

  // Note macros (Melodyne 5 signature automation)
  const applyMacroPitch = useCallback(
    (cfg: MacroPitchState) => {
      const useAll = selectedIds.size === 0;
      const next = project.notes.map((n) => {
        if (n.isGhost || (!useAll && !selectedIds.has(n.id))) return n;
        const cur = n.origPitch + n.pitchShift;
        let target = Math.round(cur);
        if (cfg.snapToChord) {
          const chord = getChordAtBeat(project.chords, secToBeat(n.startSec + n.durationSec * 0.2, project.bpm));
          target = snapMidiToChord(cur, chord);
        } else if (cfg.snapToScale) {
          target = snapMidiToScale(cur, project.scale);
        }
        const blended = lerp(cur, target, cfg.pitchCenter / 100);
        const nextDrift = n.driftScale * (1 - cfg.pitchDrift / 100);
        return { ...n, pitchShift: blended - n.origPitch, driftScale: nextDrift };
      });
      commitNotes(next, true);
      showToast('Корекцію висоти застосовано');
    },
    [project.notes, project.chords, project.bpm, project.scale, selectedIds, commitNotes, showToast]
  );

  const applyMacroTime = useCallback(
    (cfg: MacroTimeState) => {
      const useAll = selectedIds.size === 0;
      const amount = cfg.intensity / 100;
      const next = project.notes.map((n) => {
        if (n.isGhost || (!useAll && !selectedIds.has(n.id))) return n;
        const snapped = snapSecToGrid(n.startSec, project.bpm, cfg.grid);
        return { ...n, startSec: lerp(n.startSec, snapped, amount) };
      });
      commitNotes(next, true);
      showToast(`Квантизовано до сітки ${cfg.grid}`);
    },
    [project.notes, project.bpm, selectedIds, commitNotes, showToast]
  );

  const applyMacroLevel = useCallback(
    (cfg: MacroLevelState) => {
      const useAll = selectedIds.size === 0;
      const targets = project.notes.filter((n) => !n.isGhost && (useAll || selectedIds.has(n.id)));
      if (targets.length === 0) return;
      const avgEnergy = targets.reduce((s, n) => s + n.energy, 0) / targets.length;

      const next = project.notes.map((n) => {
        if (n.isGhost || (!useAll && !selectedIds.has(n.id))) return n;
        const ratio = avgEnergy / Math.max(0.08, n.energy);
        const diffDb = 20 * Math.log10(ratio);
        const factor = diffDb > 0 ? cfg.makeQuietLouder / 100 : cfg.makeLoudQuieter / 100;
        const nextDb = clamp(n.gainDb + diffDb * factor * 0.85, -18, 12);
        return { ...n, gainDb: nextDb };
      });
      commitNotes(next, true);
      showToast('Гучність нот вирівняно');
    },
    [project.notes, selectedIds, commitNotes, showToast]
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

  // JUCE 8 VST3/ARA2 native host integration (active only inside compiled plugin WebView2)
  const inDawHost = useMemo(() => isJuceHost(), []);
  const [syncingDaw, setSyncingDaw] = useState(false);

  const syncToDaw = useCallback(async () => {
    if (!inDawHost || syncingDaw) return;
    setSyncingDaw(true);
    try {
      const wavBlob = await engineRef.current!.renderToWav(project, 16, project.sampleRate || 48000, false);
      const wavBase64 = await blobToBase64(wavBlob);
      const projectJson = await encodeProjectToJson(project).text();
      sendJuceRenderedAudio(wavBase64, projectJson);
    } catch {
      setSyncingDaw(false);
      showToast('Не вдалося передати аудіо в DAW.');
    }
  }, [inDawHost, syncingDaw, project, showToast]);

  const hostBridgeStateRef = useRef({
    runAnalysis,
    algorithm: project.algorithm,
    bpm: project.bpm,
    timeSigNum: project.timeSigNum,
    isPlaying,
    timeDisplay,
    showToast,
  });
  hostBridgeStateRef.current = {
    runAnalysis,
    algorithm: project.algorithm,
    bpm: project.bpm,
    timeSigNum: project.timeSigNum,
    isPlaying,
    timeDisplay,
    showToast,
  };

  useEffect(() => {
    if (!inDawHost) return;
    const unsubscribe = subscribeJuceEvents({
      onAraAudioLoaded: async (payload) => {
        const s = hostBridgeStateRef.current;
        try {
          setAnalysisProgress({ label: `Отримання ARA2: ${payload.name}…`, value: 0.05 });
          const blob = base64ToBlob(payload.wavBase64, 'audio/wav');
          const buffer = await engineRef.current!.decodeFile(blob);
          await s.runAnalysis(buffer, s.algorithm, payload.name || 'ARA Clip', 'uploaded');
          if (payload.bpm >= 40 && payload.bpm <= 240) {
            setProject((prev) => ({ ...prev, bpm: Math.round(payload.bpm) }));
          }
        } catch {
          setAnalysisProgress(null);
          s.showToast('Не вдалося декодувати аудіо з ARA2.');
        }
      },
      onHostTransport: (snap) => {
        const s = hostBridgeStateRef.current;
        playheadRef.current = Math.max(0, snap.timeSec);
        if (lcdRef.current && !s.isPlaying) {
          lcdRef.current.textContent =
            s.timeDisplay === 'bars'
              ? formatBarsBeats(snap.timeSec, snap.bpm || s.bpm, s.timeSigNum)
              : formatTimecode(snap.timeSec);
        }
        if (!snap.playing) {
          setPlayheadSec(Math.max(0, snap.timeSec));
        }
      },
      onRestoreProject: (payload) => {
        try {
          const loaded = parseProjectJson(payload.projectJson);
          setProject(loaded);
          setLoopStartSec(0);
          setLoopEndSec(loaded.durationSec);
          hostBridgeStateRef.current.showToast('Відновлено правки з проєкту DAW');
        } catch {
          /* ignore malformed archived state */
        }
      },
      onCommitAck: (ok) => {
        setSyncingDaw(false);
        hostBridgeStateRef.current.showToast(ok ? 'Правки застосовано в DAW' : 'Помилка передачі в DAW');
      },
    });
    notifyJuceUiReady();
    return unsubscribe;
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
  }, [togglePlay, undo, redo, project.notes, selectedIds, handleDeleteSelected, patchSelected, groupSubTool]);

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
      <header className="h-11 shrink-0 bg-[#1D2024] border-b border-[#111316] px-3 flex items-center justify-between gap-4 z-30">
        {/* Left Zone: Brand wordmark + Menus */}
        <div className="flex items-center gap-4 min-w-0" data-menu-root>
          <span className="text-sm font-bold tracking-tight text-white whitespace-nowrap shrink-0">
            Melodyne
          </span>

          <nav className="flex items-center gap-1 text-xs">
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
                <div className="absolute left-0 top-8 w-64 bg-[#23262B] border border-[#121417] rounded shadow-2xl py-1 text-xs z-50">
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
        <div className="flex items-center gap-2 shrink-0">
          <div className="flex items-center bg-[#15171A] border border-[#32363D] rounded p-0.5 gap-0.5">
            <button
              type="button"
              onClick={() => {
                playheadRef.current = 0;
                setPlayheadSec(0);
                if (isPlaying) startPlaybackAt(0);
              }}
              className="p-1.5 text-[#C2C8D2] hover:text-white hover:bg-[#2A2D33] rounded"
              title="На початок"
            >
              <SkipBack className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={togglePlay}
              className={`p-1.5 rounded transition-colors ${
                isPlaying ? 'bg-[#E26D28] text-white' : 'text-[#E7E9ED] hover:bg-[#2A2D33]'
              }`}
              title={isPlaying ? 'Пауза (Space)' : 'Відтворити (Space)'}
            >
              {isPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            </button>
            <button
              type="button"
              onClick={() => stopPlayback(true)}
              className="p-1.5 text-[#C2C8D2] hover:text-white hover:bg-[#2A2D33] rounded"
              title="Стоп"
            >
              <Square className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setLoopEnabled((v) => !v)}
              className={`p-1.5 rounded transition-colors ${
                loopEnabled ? 'text-[#F28A46] bg-[#302723]' : 'text-[#8C939E] hover:text-white hover:bg-[#2A2D33]'
              }`}
              title="Цикл (L)"
            >
              <Repeat className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void toggleRecording()}
              className={`p-1.5 rounded transition-colors ${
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
            className="w-24 h-7 bg-[#121417] border border-[#32363D] rounded px-2 font-mono tabular-nums text-xs font-medium text-[#ECEFF4] hover:border-[#4E5460] text-center"
            title="Натисніть, щоб перемкнути такти / секунди"
          >
            {isRecording
              ? formatTimecode(recordingSec)
              : timeDisplay === 'bars'
              ? formatBarsBeats(playheadSec, project.bpm, project.timeSigNum)
              : formatTimecode(playheadSec)}
          </button>

          {/* Tempo & Time Signature */}
          <div className="hidden md:flex items-center bg-[#121417] border border-[#32363D] rounded h-7 px-2 gap-1.5 text-[11px] font-mono tabular-nums">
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
                      : detectChordsFromNotes(prev.notes, bpm, prev.durationSec, prev.timeSigNum),
                }));
              }}
              className="w-10 bg-transparent text-[#ECEFF4] text-right focus:outline-none"
              aria-label="Темп BPM"
            />
            <span className="text-[#7E8591]">BPM</span>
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
                      : detectChordsFromNotes(prev.notes, prev.bpm, prev.durationSec, num),
                }));
              }}
              className="bg-transparent text-[#ECEFF4] focus:outline-none cursor-pointer"
              aria-label="Розмір такту"
            >
              <option value={4} className="bg-[#1D2024]">4/4</option>
              <option value={3} className="bg-[#1D2024]">3/4</option>
              <option value={6} className="bg-[#1D2024]">6/8</option>
            </select>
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
        <div className="flex items-center gap-2 shrink-0" data-menu-root>
          <div className="hidden lg:flex items-center bg-[#15171A] border border-[#32363D] rounded p-0.5 gap-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setActiveMacro((m) => (m === 'pitch' ? null : 'pitch'))}
              className={`px-2 py-1 rounded whitespace-nowrap transition-colors ${
                activeMacro === 'pitch' ? 'bg-[#32363D] text-white' : 'text-[#C2C8D2] hover:text-white'
              }`}
              title="Макрос корекції висоти"
            >
              Висота
            </button>
            <button
              type="button"
              onClick={() => setActiveMacro((m) => (m === 'time' ? null : 'time'))}
              className={`px-2 py-1 rounded whitespace-nowrap flex items-center gap-1 transition-colors ${
                activeMacro === 'time' ? 'bg-[#32363D] text-white' : 'text-[#C2C8D2] hover:text-white'
              }`}
              title="Макрос квантизації ритму"
            >
              <Clock className="w-3 h-3" />
              <span>Ритм</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveMacro((m) => (m === 'level' ? null : 'level'))}
              className={`px-2 py-1 rounded whitespace-nowrap flex items-center gap-1 transition-colors ${
                activeMacro === 'level' ? 'bg-[#32363D] text-white' : 'text-[#C2C8D2] hover:text-white'
              }`}
              title="Макрос вирівнювання гучності"
            >
              <SlidersHorizontal className="w-3 h-3" />
              <span>Рівень</span>
            </button>
          </div>

          {inDawHost && (
            <button
              type="button"
              disabled={syncingDaw}
              onClick={() => void syncToDaw()}
              className="h-7 px-3 text-xs font-medium bg-[#32363D] hover:bg-[#3F454F] disabled:opacity-60 border border-[#4E5562] text-white rounded transition-colors whitespace-nowrap shrink-0"
              title="Передати відредаговане аудіо в REAPER (ARA2)"
            >
              {syncingDaw ? 'Синхронізація…' : 'Застосувати в DAW'}
            </button>
          )}

          <button
            type="button"
            onClick={() => setShowExport(true)}
            className="h-7 px-3 text-xs font-medium bg-[#E26D28] hover:bg-[#EB7B36] text-white rounded transition-colors whitespace-nowrap shrink-0"
          >
            Експорт
          </button>

          <MacroPopover
            active={activeMacro}
            selectedCount={selectedIds.size}
            totalCount={activeNoteCount}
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
            title="Порівняння A/B: прослухати оригінал без правок"
          >
            {bypass ? 'Оригінал (A)' : 'Оброблено (B)'}
          </button>
        </div>
      </div>

      {/* MAIN WORKSPACE */}
      <main className="flex-1 flex min-h-0 overflow-hidden">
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
          playheadSec={playheadSec}
          playheadRef={playheadRef}
          isPlaying={isPlaying}
          onSeek={(sec) => {
            playheadRef.current = sec;
            setPlayheadSec(sec);
            if (isPlaying) startPlaybackAt(sec);
          }}
          loopEnabled={loopEnabled}
          loopStartSec={loopStartSec}
          loopEndSec={loopEndSec}
          onLoopChange={(s, e) => {
            setLoopStartSec(s);
            setLoopEndSec(e);
            if (!loopEnabled) setLoopEnabled(true);
          }}
          masterVolume={masterVolume}
          onMasterVolumeChange={(v) => {
            setMasterVolume(v);
            engineRef.current?.setMasterVolume(v);
          }}
          getMeterLevel={() => engineRef.current?.getMeterLevel() ?? 0}
          onDropAudioFile={(file) => void handleImportAudioFile(file)}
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
              project.name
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
            triggerBlobDownload(blob, 'Melodyne5Editor-VST3-ARA-Source.zip');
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
        <div className="fixed bottom-11 right-4 z-50 bg-[#1B1E23] border border-[#454B55] text-[#F1F3F6] px-3 py-2 rounded shadow-xl text-xs">
          {toast}
        </div>
      )}
    </div>
  );
}
