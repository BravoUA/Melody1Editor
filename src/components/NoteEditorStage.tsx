import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import bravoUaLogo from '../assets/images/bravoua_new_melodyne_logo_1798551757265.jpg';
import { ArrowRightToLine, Maximize2, Minus, Plus, Volume2, VolumeX } from 'lucide-react';
import type {
  ChordEvent,
  ChordQuality,
  NoteBlob,
  PitchSnapMode,
  ProjectState,
  SubToolId,
  TimeGridMode,
  ViewOptions,
} from '../types/melodyne';
import { getInstrumentProfileConfig } from '../audio/instrumentProfiles';
import {
  beatToSec,
  CHORD_TEMPLATES,
  dbToGain,
  formatCents,
  formatDb,
  formatScaleLabel,
  getChordAtBeat,
  gridToBeats,
  isBlackKey,
  isMidiInScale,
  makeChordLabel,
  midiToNoteName,
  NOTE_NAMES_SHARP,
  secToBeat,
  snapPitch,
  snapSecToGrid,
} from '../audio/musicTheory';
import {
  clamp,
  evaluateNoteEnvelope,
  evaluateNotePitch,
  joinNotes,
  sampleArrayLinear,
  splitNoteAt,
} from '../audio/noteUtils';

const PIANO_WIDTH = 64;
const MIN_PITCH_MIDI = 21; // A0 (full piano & 5-string bass low range)
const MAX_PITCH_MIDI = 102; // F#7 (upper piano / violin / flute range)

export interface ViewportState {
  scrollXSec: number;
  pxPerSec: number;
  /** MIDI number displayed at the vertical center of the canvas */
  centerMidi: number;
  pxPerSemitone: number;
}

interface NoteEditorStageProps {
  project: ProjectState;
  selectedIds: Set<string>;
  onSelectIds: (ids: Set<string>) => void;
  activeTool: SubToolId;
  pitchSnap: PitchSnapMode;
  timeGrid: TimeGridMode;
  viewOptions: ViewOptions;
  noteAssignmentMode: boolean;
  onDetectionThresholdChange: (val: number) => void;
  onCommitNotes: (nextNotes: NoteBlob[], pushHistory: boolean) => void;
  onUpdateChord: (chordId: string, root: number, quality: ChordQuality, adaptNotes: boolean) => void;
  onAuditionPitch: (midi: number, timbre?: NoteBlob['timbre']) => void;
  onAuditionNote?: (note: NoteBlob) => void;
  emptyMessage?: string;
  playheadSec: number;
  playheadRef: React.MutableRefObject<number>;
  isPlaying: boolean;
  isHostPlaying?: boolean;
  waveformPeaks?: Float32Array | null;
  followPlayhead?: boolean;
  onToggleFollowPlayhead?: () => void;
  onSeek: (sec: number) => void;
  loopEnabled: boolean;
  loopStartSec: number;
  loopEndSec: number;
  onLoopChange: (startSec: number, endSec: number) => void;
  masterVolume: number;
  onMasterVolumeChange: (vol: number) => void;
  getMeterLevel: () => number;
  onDropAudioFile: (file: File) => void;
  onOpenAudioFile?: () => void;
  referenceTracks?: { id: string; name: string; color: string; notes: NoteBlob[]; isReference: boolean }[];
}

interface DragState {
  kind:
    | 'pitch'
    | 'pitch-modulation'
    | 'pitch-drift'
    | 'formant'
    | 'amplitude'
    | 'sibilance'
    | 'fade-in'
    | 'fade-out'
    | 'time-move'
    | 'time-left'
    | 'time-right'
    | 'attack-speed'
    | 'marquee'
    | 'pan';
  startX: number;
  startY: number;
  curX: number;
  curY: number;
  primaryId: string | null;
  snapshots: Map<string, NoteBlob>;
  startScrollX: number;
  startCenterMidi: number;
  lastAuditionMidi: number;
  moved: boolean;
}

const ALGORITHM_LABELS: Record<ProjectState['algorithm'], string> = {
  'polyphonic-sustain': 'DNA Поліфонія (сустейн)',
  'polyphonic-decay': 'DNA Поліфонія (затухання)',
  melodic: 'Мелодійний',
  percussive: 'Перкусійний',
  universal: 'Універсальний',
};

export const NoteEditorStage: React.FC<NoteEditorStageProps> = ({
  project,
  selectedIds,
  onSelectIds,
  activeTool,
  pitchSnap,
  timeGrid,
  viewOptions,
  noteAssignmentMode,
  onDetectionThresholdChange,
  onCommitNotes,
  onUpdateChord,
  onAuditionPitch,
  onAuditionNote,
  emptyMessage,
  playheadSec,
  playheadRef,
  isPlaying,
  isHostPlaying = false,
  waveformPeaks,
  followPlayhead = true,
  onToggleFollowPlayhead,
  onSeek,
  loopEnabled,
  loopStartSec,
  loopEndSec,
  onLoopChange,
  masterVolume,
  onMasterVolumeChange,
  getMeterLevel,
  onDropAudioFile,
  onOpenAudioFile,
  referenceTracks,
}) => {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pianoCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rulerCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const minimapCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const meterCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const [size, setSize] = useState({ width: 960, height: 520 });
  const [viewport, setViewport] = useState<ViewportState>({
    scrollXSec: 0,
    pxPerSec: 118,
    centerMidi: 59,
    pxPerSemitone: 15,
  });

  const [hoveredInfo, setHoveredInfo] = useState<{
    noteId: string;
    edge: 'left' | 'right' | 'body';
    x: number;
    y: number;
    text: string;
  } | null>(null);
  const [pressedPianoMidi, setPressedPianoMidi] = useState<number | null>(null);
  const [editingChord, setEditingChord] = useState<{
    chord: ChordEvent;
    x: number;
    root: number;
    quality: ChordQuality;
  } | null>(null);
  const [isDragOverFile, setIsDragOverFile] = useState(false);

  // Local mutable draft notes while actively dragging so we don't spam undo history on every pointermove
  const draftNotesRef = useRef<NoteBlob[] | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const rulerDragRef = useRef<'scrub' | 'loop-start' | 'loop-end' | 'loop-move' | null>(null);
  const loopDragMetaRef = useRef<{ grabOffsetSec: number; loopLenSec: number } | null>(null);
  const minimapDragRef = useRef<{ mode: 'move' | 'left' | 'right'; startX: number; origStart: number; origSpan: number } | null>(null);
  const manualScrollUntilRef = useRef(0);
  const prevSourceRef = useRef<string>('');
  const viewportRef = useRef<ViewportState>(viewport);
  viewportRef.current = viewport;
  const [renderTick, setRenderTick] = useState(0);
  const beatPhaseSec = project.beatPhaseSec ?? 0;

  // Compute full timeline width (project duration + 1 bar of breathing room)
  const totalSec = useMemo(
    () => Math.max(project.durationSec + beatToSec(project.timeSigNum, project.bpm), 8),
    [project.durationSec, project.timeSigNum, project.bpm]
  );

  const minPxPerSec = useMemo(
    () => clamp((size.width - 24) / Math.max(8, totalSec), 1.5, 28),
    [size.width, totalSec]
  );

  // Fit viewport nicely to note range when switching tracks or clicking Fit
  const fitToView = useCallback(
    (w = size.width, h = size.height, forceFull = true) => {
      const visible = project.notes.filter((n) => !n.isGhost);
      const minM = visible.length ? Math.min(...visible.map((n) => n.origPitch + n.pitchShift)) : 48;
      const maxM = visible.length ? Math.max(...visible.map((n) => n.origPitch + n.pitchShift)) : 72;
      const span = Math.max(16, maxM - minM + 6);
      const pxPerSemitone = clamp(Math.floor(h / span), 10, 32);
      const centerMidi = clamp((minM + maxM) / 2, MIN_PITCH_MIDI + 8, MAX_PITCH_MIDI - 8);
      const minPx = clamp((w - 24) / Math.max(8, totalSec), 1.5, 28);
      const pxPerSec =
        !forceFull && project.durationSec > 32
          ? clamp((w - 24) / 26, minPx, 90)
          : clamp((w - 24) / Math.max(4, project.durationSec + 0.5), minPx, 340);
      setViewport({
        scrollXSec: 0,
        pxPerSec,
        centerMidi,
        pxPerSemitone,
      });
    },
    [project.notes, project.durationSec, size.width, size.height, totalSec]
  );

  useEffect(() => {
    const key = `${project.sourceId}::${project.name}::${project.durationSec.toFixed(2)}`;
    if (prevSourceRef.current !== key && size.width > 100 && size.height > 100) {
      prevSourceRef.current = key;
      fitToView(size.width, size.height, false);
    }
  }, [project.sourceId, project.name, project.durationSec, size.width, size.height, fitToView]);

  // Observe main canvas container dimensions
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.max(200, Math.floor(entry.contentRect.width));
        const h = Math.max(160, Math.floor(entry.contentRect.height));
        setSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Coordinate conversions
  const secToX = useCallback((sec: number) => (sec - viewport.scrollXSec) * viewport.pxPerSec, [viewport.scrollXSec, viewport.pxPerSec]);
  const xToSec = useCallback((x: number) => viewport.scrollXSec + x / viewport.pxPerSec, [viewport.scrollXSec, viewport.pxPerSec]);
  const midiToY = useCallback(
    (midi: number) => size.height / 2 - (midi - viewport.centerMidi) * viewport.pxPerSemitone,
    [size.height, viewport.centerMidi, viewport.pxPerSemitone]
  );
  const yToMidi = useCallback(
    (y: number) => viewport.centerMidi + (size.height / 2 - y) / viewport.pxPerSemitone,
    [size.height, viewport.centerMidi, viewport.pxPerSemitone]
  );

  const activeNotes = draftNotesRef.current ?? project.notes;

  // Hit-testing blobs
  const hitTestNote = useCallback(
    (x: number, y: number): { note: NoteBlob; edge: 'left' | 'right' | 'body' } | null => {
      const notes = draftNotesRef.current ?? project.notes;
      // Check in reverse so selected / topmost notes are picked first
      const ordered = [...notes].sort((a, b) => {
        const aSel = selectedIds.has(a.id) ? 1 : 0;
        const bSel = selectedIds.has(b.id) ? 1 : 0;
        if (aSel !== bSel) return aSel - bSel;
        return a.isGhost === b.isGhost ? 0 : a.isGhost ? -1 : 1;
      });

      for (let i = ordered.length - 1; i >= 0; i--) {
        const n = ordered[i];
        if (n.isGhost && !noteAssignmentMode) continue;
        const x1 = secToX(n.startSec);
        const x2 = secToX(n.startSec + n.durationSec);
        if (x < x1 - 4 || x > x2 + 4) continue;
        const u = clamp((x - x1) / Math.max(1, x2 - x1), 0, 1);
        const cy = midiToY(evaluateNotePitch(n, u));
        const halfH = Math.max(7, viewport.pxPerSemitone * 0.48 * clamp(n.energy * dbToGain(n.gainDb), 0.35, 1.35));
        if (Math.abs(y - cy) <= halfH + 3) {
          const width = x2 - x1;
          if (width > 18 && x - x1 <= 8) return { note: n, edge: 'left' };
          if (width > 18 && x2 - x <= 8) return { note: n, edge: 'right' };
          return { note: n, edge: 'body' };
        }
      }
      return null;
    },
    [project.notes, selectedIds, noteAssignmentMode, secToX, midiToY, viewport.pxPerSemitone]
  );

  // Create diagonal hatch pattern for sibilance (Melodyne 5 signature look)
  const hatchPatternRef = useRef<CanvasPattern | null>(null);
  const getHatchPattern = (ctx: CanvasRenderingContext2D) => {
    if (hatchPatternRef.current) return hatchPatternRef.current;
    const pCanvas = document.createElement('canvas');
    pCanvas.width = 7;
    pCanvas.height = 7;
    const pCtx = pCanvas.getContext('2d');
    if (pCtx) {
      pCtx.strokeStyle = 'rgba(255, 252, 245, 0.72)';
      pCtx.lineWidth = 1.1;
      pCtx.beginPath();
      pCtx.moveTo(-1, 8);
      pCtx.lineTo(8, -1);
      pCtx.moveTo(-1, 1);
      pCtx.lineTo(1, -1);
      pCtx.moveTo(6, 8);
      pCtx.lineTo(8, 6);
      pCtx.stroke();
    }
    hatchPatternRef.current = ctx.createPattern(pCanvas, 'repeat');
    return hatchPatternRef.current;
  };

  // Master draw function (called on state changes & at 60fps during playback)
  const drawAll = useCallback(() => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const curPlaySec = isPlaying ? playheadRef.current : playheadSec;
    const notes = draftNotesRef.current ?? project.notes;
    const pxPerBeat = viewport.pxPerSec * (60 / project.bpm);
    const soundingMidis = new Set<number>();

    // 1. MAIN NOTE EDITOR CANVAS
    const canvas = canvasRef.current;
    if (canvas) {
      const targetW = Math.floor(size.width * dpr);
      const targetH = Math.floor(size.height * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.save();
        ctx.scale(dpr, dpr);

        // Background neutral matte studio stone-gray
        ctx.fillStyle = noteAssignmentMode ? '#E4E7EC' : '#EFF1F3';
        ctx.fillRect(0, 0, size.width, size.height);

        // Horizontal pitch rows
        const topMidi = Math.ceil(yToMidi(0)) + 1;
        const botMidi = Math.floor(yToMidi(size.height)) - 1;
        for (let m = botMidi; m <= topMidi; m++) {
          const yTop = midiToY(m + 0.5);
          const rowH = viewport.pxPerSemitone;
          const black = isBlackKey(m);
          const inScale = isMidiInScale(m, project.scale);
          const pc = ((m % 12) + 12) % 12;

          if (black) {
            ctx.fillStyle = noteAssignmentMode ? '#D8DCE3' : '#E2E5E9';
            ctx.fillRect(0, yTop, size.width, rowH);
          }

          if (viewOptions.showScaleGrid && project.scale.scaleId !== 'chromatic') {
            if (!inScale) {
              ctx.fillStyle = 'rgba(130, 140, 156, 0.14)';
              ctx.fillRect(0, yTop, size.width, rowH);
            } else if (pc === project.scale.root) {
              ctx.fillStyle = 'rgba(226, 109, 40, 0.065)';
              ctx.fillRect(0, yTop, size.width, rowH);
            }
          }

          // Subtle note-center & octave divider hairlines
          ctx.strokeStyle = pc === 0 ? 'rgba(92, 102, 118, 0.34)' : pc === 5 ? 'rgba(92, 102, 118, 0.2)' : 'rgba(118, 128, 142, 0.14)';
          ctx.lineWidth = pc === 0 ? 1 : 0.75;
          ctx.beginPath();
          const lineY = Math.round(yTop + rowH) + 0.5;
          ctx.moveTo(0, lineY);
          ctx.lineTo(size.width, lineY);
          ctx.stroke();

          // Exact pitch center guide dotted hairline when zoomed in vertically
          if (viewport.pxPerSemitone >= 18) {
            ctx.strokeStyle = 'rgba(110, 120, 136, 0.12)';
            ctx.beginPath();
            const cy = Math.round(midiToY(m)) + 0.5;
            ctx.moveTo(0, cy);
            ctx.lineTo(size.width, cy);
            ctx.stroke();
          }
        }

        // Loop wash
        if (loopEnabled && loopEndSec > loopStartSec) {
          const lx1 = secToX(loopStartSec);
          const lx2 = secToX(loopEndSec);
          ctx.fillStyle = 'rgba(226, 109, 40, 0.055)';
          ctx.fillRect(lx1, 0, lx2 - lx1, size.height);
        }

        // Vertical beat & bar gridlines (decimated when zoomed far out on long tracks)
        let subStep = gridToBeats(timeGrid === 'free' ? 'auto' : timeGrid, pxPerBeat) || 1;
        if (subStep * pxPerBeat < 6) {
          subStep = Math.max(subStep, gridToBeats('auto', pxPerBeat) || 1);
        }
        const startBeat = Math.max(0, Math.floor(secToBeat(xToSec(0) - beatPhaseSec, project.bpm) / subStep) * subStep);
        const endBeat = Math.ceil(secToBeat(xToSec(size.width) - beatPhaseSec, project.bpm) / subStep) * subStep;
        for (let b = startBeat; b <= endBeat + 0.0001; b += subStep) {
          const rb = Math.round(b * 1000) / 1000;
          const x = Math.round(secToX(beatPhaseSec + beatToSec(rb, project.bpm))) + 0.5;
          const isBar = Math.abs(rb % project.timeSigNum) < 0.002;
          const isBeat = Math.abs(rb - Math.round(rb)) < 0.002;
          ctx.strokeStyle = isBar
            ? 'rgba(72, 80, 94, 0.36)'
            : isBeat
            ? 'rgba(92, 102, 118, 0.2)'
            : 'rgba(118, 128, 142, 0.1)';
          ctx.lineWidth = isBar ? 1 : 0.75;
          ctx.beginPath();
          ctx.moveTo(x, 0);
          ctx.lineTo(x, size.height);
          ctx.stroke();
        }

        // End-of-file dim region
        const endX = secToX(project.durationSec);
        if (endX < size.width) {
          ctx.fillStyle = 'rgba(40, 44, 52, 0.06)';
          ctx.fillRect(endX, 0, size.width - endX, size.height);
        }

        // Multi-track background overlay notes (other visible tracks & Reference track)
        if (referenceTracks && referenceTracks.length > 0) {
          for (const rt of referenceTracks) {
            ctx.save();
            for (const rn of rt.notes) {
              if (rn.isGhost || rn.muted) continue;
              const rx = secToX(rn.startSec);
              const rw = Math.max(4, rn.durationSec * viewport.pxPerSec);
              if (rx + rw < -4 || rx > size.width + 4) continue;
              const ry = midiToY(rn.origPitch + rn.pitchShift);
              const rh = Math.max(6, viewport.pxPerSemitone * 0.72);
              ctx.globalAlpha = rt.isReference ? 0.3 : 0.18;
              ctx.fillStyle = rt.color;
              ctx.beginPath();
              ctx.roundRect(rx, ry - rh * 0.5, rw, rh, 3);
              ctx.fill();
              ctx.globalAlpha = rt.isReference ? 0.75 : 0.42;
              ctx.strokeStyle = rt.color;
              ctx.lineWidth = rt.isReference ? 1.25 : 0.9;
              if (rt.isReference) ctx.setLineDash([3, 2]);
              ctx.stroke();
              ctx.setLineDash([]);
            }
            ctx.restore();
          }
        }

        // Map notes by id for legato connector lines
        const noteById = new Map<string, NoteBlob>();
        for (const n of notes) noteById.set(n.id, n);

        // Draw smooth legato pitch transition links between connected notes
        if (viewOptions.showPitchCurve) {
          for (const n of notes) {
            if (n.isGhost || n.muted || !n.linkedPrevId) continue;
            if (n.separationStyle === 'hard') continue;
            const prev = noteById.get(n.linkedPrevId);
            if (!prev || prev.muted || prev.isGhost) continue;
            const gap = n.startSec - (prev.startSec + prev.durationSec);
            if (gap < -0.05 || gap > 0.35) continue;
            const xA = secToX(prev.startSec + prev.durationSec);
            const yA = midiToY(evaluateNotePitch(prev, 1));
            const xB = secToX(n.startSec);
            const yB = midiToY(evaluateNotePitch(n, 0));
            const mx = (xA + xB) / 2;

            ctx.strokeStyle = 'rgba(202, 92, 28, 0.55)';
            ctx.lineWidth = 2.6;
            ctx.beginPath();
            ctx.moveTo(xA, yA);
            ctx.bezierCurveTo(mx, yA, mx, yB, xB, yB);
            ctx.stroke();

            ctx.strokeStyle = 'rgba(30, 32, 38, 0.72)';
            ctx.lineWidth = 1.1;
            ctx.beginPath();
            ctx.moveTo(xA, yA);
            ctx.bezierCurveTo(mx, yA, mx, yB, xB, yB);
            ctx.stroke();
          }
        }

        // Draw order: ghosts -> unselected -> selected
        const drawList = [...notes].sort((a, b) => {
          if (a.isGhost !== b.isGhost) return a.isGhost ? -1 : 1;
          const aSel = selectedIds.has(a.id) ? 1 : 0;
          const bSel = selectedIds.has(b.id) ? 1 : 0;
          return aSel - bSel;
        });

        const hatch = getHatchPattern(ctx);

        for (const n of drawList) {
          if (n.isGhost && !noteAssignmentMode) continue;
          if (isPlaying && !n.muted && !n.isGhost && curPlaySec >= n.startSec && curPlaySec <= n.startSec + n.durationSec) {
            soundingMidis.add(Math.round(n.origPitch + n.pitchShift));
          }
          const x1 = secToX(n.startSec);
          const x2 = secToX(n.startSec + n.durationSec);
          if (x2 < -20 || x1 > size.width + 20) continue;

          const width = Math.max(4, x2 - x1);
          const isSelected = selectedIds.has(n.id);
          const isHovered = hoveredInfo?.noteId === n.id;
          const isSounding = isPlaying && !n.muted && !n.isGhost && curPlaySec >= n.startSec && curPlaySec <= n.startSec + n.durationSec;

          // Original pitch/time frame (signature Melodyne gray reference box when edited)
          const wasMoved =
            Math.abs(n.pitchShift) > 0.03 ||
            Math.abs(n.startSec - n.origStartSec) > 0.008 ||
            Math.abs(n.durationSec - n.origDurationSec) > 0.01;
          if (viewOptions.showOriginalFrames && wasMoved && !n.isGhost) {
            const ox1 = secToX(n.origStartSec);
            const ox2 = secToX(n.origStartSec + n.origDurationSec);
            const oy = midiToY(n.origPitch);
            const oh = Math.max(5, viewport.pxPerSemitone * 0.56);
            ctx.strokeStyle = 'rgba(104, 112, 126, 0.52)';
            ctx.lineWidth = 1;
            ctx.setLineDash([]);
            ctx.strokeRect(ox1 + 0.5, oy - oh / 2, Math.max(3, ox2 - ox1), oh);
          }

          // Sample organic blob envelope polygon
          const steps = Math.max(12, Math.min(48, Math.ceil(width / 5)));
          const gainScale = clamp(Math.pow(dbToGain(n.gainDb), 0.55), 0.18, 1.55);
          const baseHalfH = Math.max(3.5, viewport.pxPerSemitone * 0.44 * (0.48 + n.energy * 0.58) * gainScale);

          const topPts: [number, number][] = [];
          const botPts: [number, number][] = [];
          const midPts: [number, number][] = [];
          const waveTop: [number, number][] = [];
          const waveBot: [number, number][] = [];

          for (let i = 0; i <= steps; i++) {
            const u = i / steps;
            const px = x1 + u * width;
            // Subtle center sway follows drift mildly while keeping blob legible like Melodyne 5
            const visualMidi = n.origPitch + n.pitchShift + sampleArrayLinear(n.driftCurve, u) * n.driftScale * 0.42;
            const cy = midiToY(visualMidi);
            const env = evaluateNoteEnvelope(n, u);
            const endCap = Math.sin(clamp(u, 0, 1) * Math.PI);
            const capFactor = Math.pow(endCap, 0.22);
            const r = Math.max(1.2, baseHalfH * (0.18 + env * 0.82) * capFactor);
            topPts.push([px, cy - r]);
            botPts.push([px, cy + r]);

            const wv = sampleArrayLinear(n.waveDetail, u) * r * 0.52;
            waveTop.push([px, cy - wv]);
            waveBot.push([px, cy + wv]);

            const trueMidi = evaluateNotePitch(n, u);
            midPts.push([px, midiToY(trueMidi)]);
          }

          const traceBlobPath = () => {
            ctx.beginPath();
            ctx.moveTo(topPts[0][0], (topPts[0][1] + botPts[0][1]) / 2);
            for (let i = 0; i < topPts.length; i++) ctx.lineTo(topPts[i][0], topPts[i][1]);
            for (let i = botPts.length - 1; i >= 0; i--) ctx.lineTo(botPts[i][0], botPts[i][1]);
            ctx.closePath();
          };

          if (n.isGhost) {
            traceBlobPath();
            ctx.fillStyle = isHovered ? 'rgba(226, 109, 40, 0.16)' : 'rgba(130, 140, 156, 0.08)';
            ctx.fill();
            ctx.strokeStyle = isHovered ? '#C55315' : 'rgba(90, 98, 112, 0.62)';
            ctx.lineWidth = 1.1;
            ctx.setLineDash([4, 3]);
            ctx.stroke();
            ctx.setLineDash([]);
            continue;
          }

          // Formant offset visual bracket (teal indicator when Formant tool active or shifted)
          if (Math.abs(n.formantCents) > 5 || (activeTool === 'formant' && (isSelected || isHovered))) {
            const fMidi = n.origPitch + n.pitchShift + n.formantCents / 100;
            const fy = midiToY(fMidi);
            const fh = Math.max(4, viewport.pxPerSemitone * 0.42);
            ctx.fillStyle = 'rgba(59, 158, 168, 0.22)';
            ctx.strokeStyle = 'rgba(34, 120, 130, 0.85)';
            ctx.lineWidth = 1.1;
            ctx.beginPath();
            ctx.roundRect(x1 + 1, fy - fh / 2, Math.max(4, width - 2), fh, 3);
            ctx.fill();
            ctx.stroke();
          }

          // Subtle soft drop shadow for sounding/selected blob
          if (isSelected || isSounding) {
            ctx.save();
            ctx.shadowColor = isSounding ? 'rgba(226, 109, 40, 0.48)' : 'rgba(24, 28, 34, 0.24)';
            ctx.shadowBlur = isSounding ? 10 : 5;
            ctx.shadowOffsetY = 1;
            traceBlobPath();
            ctx.fillStyle = n.muted ? '#BFC4CC' : '#E26D28';
            ctx.fill();
            ctx.restore();
          }

          // Main blob body gradient (iconic warm Melodyne amber-orange)
          const centerY = midiToY(n.origPitch + n.pitchShift);
          const grad = ctx.createLinearGradient(0, centerY - baseHalfH, 0, centerY + baseHalfH);
          if (n.muted) {
            grad.addColorStop(0, 'rgba(186, 190, 198, 0.72)');
            grad.addColorStop(1, 'rgba(160, 165, 174, 0.72)');
          } else if (isSounding) {
            grad.addColorStop(0, '#FFA35C');
            grad.addColorStop(0.5, '#F07C32');
            grad.addColorStop(1, '#D95D1B');
          } else if (isSelected) {
            grad.addColorStop(0, '#F6944D');
            grad.addColorStop(0.5, '#E8732C');
            grad.addColorStop(1, '#CF5817');
          } else if (isHovered) {
            grad.addColorStop(0, '#F28B44');
            grad.addColorStop(1, '#D96420');
          } else if (noteAssignmentMode) {
            grad.addColorStop(0, '#EB8342');
            grad.addColorStop(1, '#CC5D1E');
          } else {
            grad.addColorStop(0, '#EE8340');
            grad.addColorStop(0.55, '#E06B26');
            grad.addColorStop(1, '#C95617');
          }

          ctx.save();
          traceBlobPath();
          ctx.fillStyle = grad;
          ctx.fill();
          ctx.clip();

          // Inner deeper waveform energy fill
          if (!n.muted && width > 10) {
            ctx.beginPath();
            ctx.moveTo(waveTop[0][0], waveTop[0][1]);
            for (let i = 1; i < waveTop.length; i++) ctx.lineTo(waveTop[i][0], waveTop[i][1]);
            for (let i = waveBot.length - 1; i >= 0; i--) ctx.lineTo(waveBot[i][0], waveBot[i][1]);
            ctx.closePath();
            ctx.fillStyle = isSelected ? 'rgba(142, 48, 8, 0.34)' : 'rgba(138, 46, 8, 0.28)';
            ctx.fill();
          }

          // Melodyne 5 Sibilance / Unvoiced diagonal hatching overlay
          if (viewOptions.showSibilants && !n.muted && hatch) {
            const sibBoost = clamp(dbToGain(n.sibilanceGainDb), 0.1, 2.5);
            const segW = width / steps;
            for (let i = 0; i < steps; i++) {
              const u = (i + 0.5) / steps;
              const sv = sampleArrayLinear(n.sibilanceMask, u) * sibBoost;
              if (sv > 0.18) {
                const alpha = clamp((sv - 0.12) * 0.92, 0.12, 0.9);
                ctx.globalAlpha = alpha;
                ctx.fillStyle = 'rgba(232, 234, 238, 0.38)';
                ctx.fillRect(x1 + i * segW, centerY - baseHalfH - 4, segW + 1, baseHalfH * 2 + 8);
                ctx.fillStyle = hatch;
                ctx.fillRect(x1 + i * segW, centerY - baseHalfH - 4, segW + 1, baseHalfH * 2 + 8);
              }
            }
            ctx.globalAlpha = 1;
          }

          // Subtle fade wedge shading when Fade tool active or fades applied
          if ((n.fadeIn > 0.015 || activeTool === 'fade') && width > 18) {
            const fw = width * n.fadeIn;
            if (fw > 2) {
              ctx.fillStyle = 'rgba(26, 28, 34, 0.22)';
              ctx.beginPath();
              ctx.moveTo(x1, centerY - baseHalfH - 4);
              ctx.lineTo(x1 + fw, centerY - baseHalfH - 4);
              ctx.lineTo(x1, centerY + baseHalfH + 4);
              ctx.closePath();
              ctx.fill();
            }
          }
          if ((n.fadeOut > 0.015 || activeTool === 'fade') && width > 18) {
            const fw = width * n.fadeOut;
            if (fw > 2) {
              ctx.fillStyle = 'rgba(26, 28, 34, 0.22)';
              ctx.beginPath();
              ctx.moveTo(x2, centerY - baseHalfH - 4);
              ctx.lineTo(x2 - fw, centerY - baseHalfH - 4);
              ctx.lineTo(x2, centerY + baseHalfH + 4);
              ctx.closePath();
              ctx.fill();
            }
          }

          // Subtle horizontal pitch-center reference tick inside selected blob
          if (isSelected && width > 18) {
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
            ctx.lineWidth = 0.8;
            ctx.beginPath();
            ctx.moveTo(x1 + 3, centerY);
            ctx.lineTo(x2 - 3, centerY);
            ctx.stroke();
          }

          // Subtle top specular bevel highlight for tactile depth
          if (!n.muted && width > 8 && topPts.length >= 2) {
            ctx.strokeStyle = isSelected ? 'rgba(255, 240, 224, 0.48)' : 'rgba(255, 232, 206, 0.3)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(topPts[0][0], topPts[0][1] + 0.9);
            for (let i = 1; i < topPts.length; i++) ctx.lineTo(topPts[i][0], topPts[i][1] + 0.9);
            ctx.stroke();
          }

          ctx.restore();

          // Blob outline
          traceBlobPath();
          if (n.muted) {
            ctx.strokeStyle = isSelected ? '#1C1F24' : '#7E848F';
            ctx.lineWidth = isSelected ? 1.5 : 1;
            ctx.setLineDash([3, 2]);
            ctx.stroke();
            ctx.setLineDash([]);
          } else {
            ctx.strokeStyle = isSelected ? '#181B20' : isHovered ? '#4F1E06' : '#8F3609';
            ctx.lineWidth = isSelected ? 1.65 : 0.95;
            ctx.stroke();
          }

          // Iconic continuous pitch contour curve (dark charcoal filament)
          if (viewOptions.showPitchCurve && !n.muted && midPts.length >= 2) {
            ctx.strokeStyle = isSelected ? '#14161A' : 'rgba(28, 30, 36, 0.78)';
            ctx.lineWidth = isSelected ? 1.55 : 1.15;
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            ctx.beginPath();
            ctx.moveTo(midPts[0][0], midPts[0][1]);
            for (let i = 1; i < midPts.length; i++) {
              ctx.lineTo(midPts[i][0], midPts[i][1]);
            }
            ctx.stroke();
          }

          // Note separation vertical notch on boundary when zoomed in or separation tool active
          if ((viewOptions.showNoteSeparations && viewport.pxPerSemitone >= 14) || activeTool === 'separation' || activeTool === 'separation-type') {
            ctx.strokeStyle = n.separationStyle === 'hard' ? 'rgba(40, 44, 52, 0.55)' : 'rgba(130, 56, 16, 0.48)';
            ctx.lineWidth = 1;
            if (n.separationStyle === 'soft') ctx.setLineDash([2, 2]);
            ctx.beginPath();
            ctx.moveTo(Math.round(x1) + 0.5, centerY - baseHalfH - 2);
            ctx.lineTo(Math.round(x1) + 0.5, centerY + baseHalfH + 2);
            ctx.stroke();
            ctx.setLineDash([]);
          }

          // Subtle hover trim-edge bracket when hovering left/right boundary with main/time tool
          if (
            isHovered &&
            (activeTool === 'main' || activeTool === 'time') &&
            (hoveredInfo?.edge === 'left' || hoveredInfo?.edge === 'right') &&
            !n.isGhost
          ) {
            const ex = hoveredInfo.edge === 'left' ? x1 + 1.5 : x2 - 1.5;
            const eh = Math.max(8, baseHalfH * 0.9);
            ctx.strokeStyle = '#FFFFFF';
            ctx.lineWidth = 2.2;
            ctx.beginPath();
            ctx.moveTo(ex, centerY - eh);
            ctx.lineTo(ex, centerY + eh);
            ctx.stroke();
            ctx.strokeStyle = '#181B20';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(ex, centerY - eh);
            ctx.lineTo(ex, centerY + eh);
            ctx.stroke();
          }

          // Compact note pitch label inside wide blobs (Melodyne 5 clarity)
          if (width >= 38 && viewport.pxPerSemitone >= 15 && !n.isGhost) {
            const info = midiToNoteName(n.origPitch + n.pitchShift);
            ctx.font = `600 10px "IBM Plex Mono", monospace`;
            ctx.fillStyle = n.muted ? 'rgba(45, 50, 58, 0.7)' : 'rgba(255, 250, 244, 0.94)';
            ctx.textBaseline = 'middle';
            const label = width >= 74 && Math.abs(info.cents) >= 4 ? `${info.name} ${info.cents > 0 ? '+' : ''}${info.cents}` : info.name;
            ctx.fillText(label, x1 + 6, centerY - baseHalfH * 0.02);
          }
        }

        // Separation tool vertical cut preview hairline
        if (activeTool === 'separation' && hoveredInfo && !dragRef.current) {
          const target = notes.find((n) => n.id === hoveredInfo.noteId);
          if (target) {
            const cy = midiToY(target.origPitch + target.pitchShift);
            const h = Math.max(12, viewport.pxPerSemitone * 0.95);
            ctx.strokeStyle = '#14161A';
            ctx.lineWidth = 1.4;
            ctx.setLineDash([3, 2]);
            ctx.beginPath();
            ctx.moveTo(hoveredInfo.x, cy - h);
            ctx.lineTo(hoveredInfo.x, cy + h);
            ctx.stroke();
            ctx.setLineDash([]);
          }
        }

        // Marquee selection box
        if (dragRef.current?.kind === 'marquee') {
          const d = dragRef.current;
          const rx = Math.min(d.startX, d.curX);
          const ry = Math.min(d.startY, d.curY);
          const rw = Math.abs(d.curX - d.startX);
          const rh = Math.abs(d.curY - d.startY);
          ctx.fillStyle = 'rgba(226, 109, 40, 0.12)';
          ctx.strokeStyle = '#C55315';
          ctx.lineWidth = 1;
          ctx.fillRect(rx, ry, rw, rh);
          ctx.strokeRect(rx + 0.5, ry + 0.5, rw, rh);
        }

        // Playhead line with subtle contrast halo so it stays crisp over orange blobs
        const phX = Math.round(secToX(curPlaySec)) + 0.5;
        if (phX >= -2 && phX <= size.width + 2) {
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.42)';
          ctx.lineWidth = 3.2;
          ctx.beginPath();
          ctx.moveTo(phX, 0);
          ctx.lineTo(phX, size.height);
          ctx.stroke();

          ctx.strokeStyle = '#C7381A';
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.moveTo(phX, 0);
          ctx.lineTo(phX, size.height);
          ctx.stroke();
        }

        ctx.restore();
      }
    }

    // 2. PIANO PITCH RULER CANVAS
    const pCanvas = pianoCanvasRef.current;
    if (pCanvas) {
      const tw = Math.floor(PIANO_WIDTH * dpr);
      const th = Math.floor(size.height * dpr);
      if (pCanvas.width !== tw || pCanvas.height !== th) {
        pCanvas.width = tw;
        pCanvas.height = th;
      }
      const pCtx = pCanvas.getContext('2d');
      if (pCtx) {
        pCtx.save();
        pCtx.scale(dpr, dpr);
        pCtx.fillStyle = '#25282D';
        pCtx.fillRect(0, 0, PIANO_WIDTH, size.height);

        const topMidi = Math.ceil(yToMidi(0)) + 1;
        const botMidi = Math.floor(yToMidi(size.height)) - 1;
        const scaleStripW = 10;
        const keyW = PIANO_WIDTH - scaleStripW;

        for (let m = botMidi; m <= topMidi; m++) {
          const yTop = midiToY(m + 0.5);
          const rowH = viewport.pxPerSemitone;
          const black = isBlackKey(m);
          const pc = ((m % 12) + 12) % 12;
          const inScale = isMidiInScale(m, project.scale);
          const isRoot = pc === project.scale.root && project.scale.scaleId !== 'chromatic';
          const isPressed = pressedPianoMidi === m;
          const isSoundingKey = isPlaying && soundingMidis.has(m);

          // Scale degree strip on far left
          pCtx.fillStyle = isRoot ? '#E26D28' : inScale ? '#4A505B' : '#202328';
          pCtx.fillRect(0, yTop + 0.5, scaleStripW - 1, Math.max(1, rowH - 1));

          // White key base
          pCtx.fillStyle = isPressed ? '#F28A46' : isSoundingKey ? (black ? '#8C4B26' : '#FAD5BA') : black ? '#2B2E34' : '#ECEEF1';
          pCtx.fillRect(scaleStripW, yTop, keyW, rowH);

          // Black key raised cap (Melodyne style crisp mini piano)
          if (black && !isPressed) {
            pCtx.fillStyle = isSoundingKey ? '#D96D2A' : '#1D2025';
            pCtx.fillRect(scaleStripW, yTop + 0.5, keyW * 0.68, Math.max(2, rowH - 1));
            pCtx.fillStyle = isSoundingKey ? '#FAD5BA' : '#D5D9DF';
            pCtx.fillRect(scaleStripW + keyW * 0.68, yTop, keyW * 0.32, rowH);
          }

          // Divider
          pCtx.strokeStyle = pc === 0 || pc === 5 ? '#969DA8' : '#C3C8D0';
          pCtx.lineWidth = 0.75;
          pCtx.beginPath();
          const ly = Math.round(yTop + rowH) + 0.5;
          pCtx.moveTo(scaleStripW, ly);
          pCtx.lineTo(PIANO_WIDTH, ly);
          pCtx.stroke();

          // Octave & key labels
          if (pc === 0 || (viewport.pxPerSemitone >= 18 && !black)) {
            pCtx.font = pc === 0 ? '600 10px "IBM Plex Mono", monospace' : '500 9px "IBM Plex Mono", monospace';
            pCtx.fillStyle = isPressed ? '#FFFFFF' : isSoundingKey ? '#7A2F08' : pc === 0 ? '#1C1F24' : '#5F6672';
            pCtx.textBaseline = 'middle';
            pCtx.textAlign = 'right';
            pCtx.fillText(midiToNoteName(m).name, PIANO_WIDTH - 4, yTop + rowH / 2 + 0.5);
          }
        }

        // Right border
        pCtx.strokeStyle = '#9BA2AE';
        pCtx.lineWidth = 1;
        pCtx.beginPath();
        pCtx.moveTo(PIANO_WIDTH - 0.5, 0);
        pCtx.lineTo(PIANO_WIDTH - 0.5, size.height);
        pCtx.stroke();

        pCtx.restore();
      }
    }

    // 3. TIME & BAR RULER CANVAS
    const rCanvas = rulerCanvasRef.current;
    if (rCanvas) {
      const rH = 28;
      const tw = Math.floor(size.width * dpr);
      const th = Math.floor(rH * dpr);
      if (rCanvas.width !== tw || rCanvas.height !== th) {
        rCanvas.width = tw;
        rCanvas.height = th;
      }
      const rCtx = rCanvas.getContext('2d');
      if (rCtx) {
        rCtx.save();
        rCtx.scale(dpr, dpr);

        rCtx.fillStyle = '#DFE3E8';
        rCtx.fillRect(0, 0, size.width, rH);

        // Top loop lane
        rCtx.fillStyle = '#CFD4DC';
        rCtx.fillRect(0, 0, size.width, 8);
        if (loopEndSec > loopStartSec) {
          const lx1 = secToX(loopStartSec);
          const lx2 = secToX(loopEndSec);
          rCtx.fillStyle = loopEnabled ? '#E26D28' : '#969DA8';
          rCtx.fillRect(lx1, 1, Math.max(4, lx2 - lx1), 6);
        }

        const pxPerBar = pxPerBeat * project.timeSigNum;
        const barStep = pxPerBar < 8 ? 16 : pxPerBar < 16 ? 8 : pxPerBar < 28 ? 4 : pxPerBar < 48 ? 2 : 1;
        const beatStep = pxPerBeat < 10 ? project.timeSigNum * barStep : pxPerBeat < 24 ? project.timeSigNum : 1;
        const startBeat = Math.max(0, Math.floor(secToBeat(xToSec(0) - beatPhaseSec, project.bpm) / beatStep) * beatStep);
        const endBeat = Math.ceil(secToBeat(xToSec(size.width) - beatPhaseSec, project.bpm));
        rCtx.font = '600 10px "IBM Plex Mono", monospace';
        rCtx.textBaseline = 'middle';

        for (let b = startBeat; b <= endBeat; b += beatStep) {
          const x = Math.round(secToX(beatPhaseSec + beatToSec(b, project.bpm))) + 0.5;
          const isBar = b % project.timeSigNum === 0;
          rCtx.strokeStyle = isBar ? '#525A66' : '#8E96A4';
          rCtx.lineWidth = isBar ? 1 : 0.75;
          rCtx.beginPath();
          rCtx.moveTo(x, isBar ? 9 : 19);
          rCtx.lineTo(x, rH);
          rCtx.stroke();

          if (isBar) {
            const barIdx = Math.floor(b / project.timeSigNum);
            if (barIdx % barStep === 0) {
              rCtx.fillStyle = '#252930';
              rCtx.fillText(String(barIdx + 1), x + 4, 18);
            }
          } else if (pxPerBeat >= 72) {
            const beatInBar = (b % project.timeSigNum) + 1;
            rCtx.fillStyle = '#6A7280';
            rCtx.fillText(`.${beatInBar}`, x + 3, 20);
          }
        }

        // Tempo Map markers on ruler
        if (project.tempoMap && project.tempoMap.length > 0) {
          rCtx.font = '600 9px "IBM Plex Mono", monospace';
          for (const tp of project.tempoMap) {
            const tx = secToX(tp.sec);
            if (tx < -24 || tx > size.width + 24) continue;
            rCtx.strokeStyle = tp.curve === 'linear' ? '#4FA6E0' : '#E26D28';
            rCtx.lineWidth = 1;
            rCtx.beginPath();
            rCtx.moveTo(tx + 0.5, 8);
            rCtx.lineTo(tx + 0.5, rH);
            rCtx.stroke();
            rCtx.fillStyle = tp.curve === 'linear' ? '#4FA6E0' : '#E26D28';
            rCtx.fillText(`${tp.bpm}`, tx + 3, 12);
          }
        }

        // Playhead triangle
        const phX = secToX(curPlaySec);
        if (phX >= -8 && phX <= size.width + 8) {
          rCtx.fillStyle = '#C7381A';
          rCtx.beginPath();
          rCtx.moveTo(phX - 5.5, 9);
          rCtx.lineTo(phX + 5.5, 9);
          rCtx.lineTo(phX, 20);
          rCtx.closePath();
          rCtx.fill();
        }

        // Bottom divider
        rCtx.strokeStyle = '#AEB5C0';
        rCtx.lineWidth = 1;
        rCtx.beginPath();
        rCtx.moveTo(0, rH - 0.5);
        rCtx.lineTo(size.width, rH - 0.5);
        rCtx.stroke();

        rCtx.restore();
      }
    }

    // 4. BOTTOM MINIMAP NAVIGATOR
    const mCanvas = minimapCanvasRef.current;
    if (mCanvas) {
      const rect = mCanvas.getBoundingClientRect();
      const mw = Math.max(80, Math.floor(rect.width));
      const mh = Math.max(14, Math.floor(rect.height));
      if (mCanvas.width !== Math.floor(mw * dpr) || mCanvas.height !== Math.floor(mh * dpr)) {
        mCanvas.width = Math.floor(mw * dpr);
        mCanvas.height = Math.floor(mh * dpr);
      }
      const mCtx = mCanvas.getContext('2d');
      if (mCtx) {
        mCtx.save();
        mCtx.scale(dpr, dpr);
        mCtx.fillStyle = '#181A1E';
        mCtx.fillRect(0, 0, mw, mh);

        if (waveformPeaks && waveformPeaks.length > 0) {
          mCtx.fillStyle = 'rgba(148, 163, 184, 0.38)';
          const peakCount = waveformPeaks.length;
          const midY = mh * 0.5;
          for (let x = 0; x < mw; x++) {
            const p = waveformPeaks[Math.min(peakCount - 1, Math.floor((x / mw) * peakCount))];
            const h = Math.max(0.8, p * (mh - 2));
            mCtx.fillRect(x, midY - h * 0.5, 1, h);
          }
        }

        // Loop bracket overlay on minimap
        if (loopEnabled && loopEndSec > loopStartSec) {
          const mlx1 = (loopStartSec / totalSec) * mw;
          const mlx2 = (loopEndSec / totalSec) * mw;
          mCtx.fillStyle = 'rgba(226, 109, 40, 0.16)';
          mCtx.fillRect(mlx1, 0, Math.max(2, mlx2 - mlx1), mh);
          mCtx.fillStyle = 'rgba(242, 138, 70, 0.85)';
          mCtx.fillRect(mlx1, 0, Math.max(2, mlx2 - mlx1), 1.5);
        }

        const active = notes.filter((n) => !n.isGhost);
        const minM = active.length ? Math.min(...active.map((n) => n.origPitch + n.pitchShift)) - 2 : 40;
        const maxM = active.length ? Math.max(...active.map((n) => n.origPitch + n.pitchShift)) + 2 : 80;
        const spanM = Math.max(12, maxM - minM);

        for (const n of active) {
          const nx = (n.startSec / totalSec) * mw;
          const nw = Math.max(2, (n.durationSec / totalSec) * mw);
          const ny = mh - 2 - (((n.origPitch + n.pitchShift - minM) / spanM) * (mh - 4));
          mCtx.fillStyle = n.muted ? '#565C66' : selectedIds.has(n.id) ? '#FFB06B' : '#D96B29';
          mCtx.fillRect(nx, ny - 0.8, nw, 1.8);
        }

        // Playhead hairline
        const mx = (curPlaySec / totalSec) * mw;
        mCtx.fillStyle = '#E04B2A';
        mCtx.fillRect(mx - 0.5, 0, 1.2, mh);

        // Visible viewport window (keep thumb at least 12px wide on 10-minute tracks)
        const viewStartFrac = clamp(viewport.scrollXSec / totalSec, 0, 1);
        const viewSpanFrac = clamp((size.width / viewport.pxPerSec) / totalSec, 0, 1);
        const vw = Math.max(12, Math.min(mw, viewSpanFrac * mw));
        const vx = clamp(viewStartFrac * mw, 0, Math.max(0, mw - vw));
        mCtx.fillStyle = 'rgba(235, 238, 244, 0.14)';
        mCtx.strokeStyle = 'rgba(235, 238, 244, 0.62)';
        mCtx.lineWidth = 1;
        mCtx.fillRect(vx, 0.5, vw, mh - 1);
        mCtx.strokeRect(vx + 0.5, 0.5, Math.max(4, vw - 1), mh - 1);

        mCtx.restore();
      }
    }

    // 5. LIVE OUTPUT LEVEL METER
    const meterCanvas = meterCanvasRef.current;
    if (meterCanvas) {
      const mw = 84;
      const mh = 12;
      if (meterCanvas.width !== Math.floor(mw * dpr) || meterCanvas.height !== Math.floor(mh * dpr)) {
        meterCanvas.width = Math.floor(mw * dpr);
        meterCanvas.height = Math.floor(mh * dpr);
      }
      const lCtx = meterCanvas.getContext('2d');
      if (lCtx) {
        lCtx.save();
        lCtx.scale(dpr, dpr);
        lCtx.fillStyle = '#141619';
        lCtx.fillRect(0, 0, mw, mh);

        const level = getMeterLevel();
        const segs = 16;
        const gap = 1.5;
        const segW = (mw - gap * (segs + 1)) / segs;
        const lit = Math.round(clamp(Math.pow(level, 0.65), 0, 1) * segs);
        for (let i = 0; i < segs; i++) {
          const sx = gap + i * (segW + gap);
          const on = i < lit;
          if (i >= 14) lCtx.fillStyle = on ? '#DC3522' : '#2C2223';
          else if (i >= 11) lCtx.fillStyle = on ? '#E89B2D' : '#2D2921';
          else lCtx.fillStyle = on ? '#5EA86A' : '#212A24';
          lCtx.fillRect(sx, 2, segW, mh - 4);
        }
        lCtx.restore();
      }
    }
  }, [
    isPlaying,
    playheadRef,
    playheadSec,
    project,
    viewport,
    size,
    noteAssignmentMode,
    viewOptions,
    timeGrid,
    loopEnabled,
    loopStartSec,
    loopEndSec,
    selectedIds,
    hoveredInfo,
    activeTool,
    pressedPianoMidi,
    totalSec,
    secToX,
    xToSec,
    midiToY,
    yToMidi,
    getMeterLevel,
    waveformPeaks,
    referenceTracks,
    renderTick,
  ]);

  useEffect(() => {
    drawAll();
  }, [drawAll]);

  // Smooth 60fps animation loop while playing (playhead + meter + page-turn auto-follow)
  useEffect(() => {
    if (!isPlaying) return;
    let raf = 0;
    const loop = () => {
      if (followPlayhead && !dragRef.current && !minimapDragRef.current && performance.now() >= manualScrollUntilRef.current) {
        const vp = viewportRef.current;
        const viewSpan = size.width / vp.pxPerSec;
        const cur = playheadRef.current;
        const maxScroll = Math.max(0, totalSec - viewSpan);
        if (maxScroll > 0.25 && cur > vp.scrollXSec + viewSpan * 0.92 && vp.scrollXSec < maxScroll) {
          const nextScroll = clamp(cur - viewSpan * 0.08, 0, maxScroll);
          if (Math.abs(nextScroll - vp.scrollXSec) > 0.05) {
            setViewport((prev) => ({ ...prev, scrollXSec: nextScroll }));
          }
        } else if (cur < vp.scrollXSec - 0.15 && vp.scrollXSec > 0.05) {
          const nextScroll = clamp(cur - viewSpan * 0.08, 0, maxScroll);
          setViewport((prev) => ({ ...prev, scrollXSec: nextScroll }));
        }
      }
      drawAll();
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [isPlaying, followPlayhead, drawAll, playheadRef, size.width, totalSec]);

  // Low-CPU page-turn auto-follow while the external DAW host (e.g. REAPER) is playing
  useEffect(() => {
    if (isPlaying || !isHostPlaying || !followPlayhead) return;
    if (dragRef.current || minimapDragRef.current) return;
    if (performance.now() < manualScrollUntilRef.current) return;
    const vp = viewportRef.current;
    const viewSpan = size.width / vp.pxPerSec;
    const maxScroll = Math.max(0, totalSec - viewSpan);
    if (maxScroll > 0.25 && playheadSec > vp.scrollXSec + viewSpan * 0.92 && vp.scrollXSec < maxScroll) {
      const nextScroll = clamp(playheadSec - viewSpan * 0.08, 0, maxScroll);
      if (Math.abs(nextScroll - vp.scrollXSec) > 0.05) {
        setViewport((prev) => ({ ...prev, scrollXSec: nextScroll }));
      }
    } else if (playheadSec < vp.scrollXSec - 0.15 && vp.scrollXSec > 0.05) {
      const nextScroll = clamp(playheadSec - viewSpan * 0.08, 0, maxScroll);
      setViewport((prev) => ({ ...prev, scrollXSec: nextScroll }));
    }
  }, [isPlaying, isHostPlaying, followPlayhead, playheadSec, size.width, totalSec]);

  // Smooth anchored zoom helpers (anchor on playhead when visible, otherwise viewport center)
  const zoomHorizontalBy = useCallback(
    (factor: number) => {
      const vp = viewportRef.current;
      const playSec = playheadRef.current;
      const viewSpan = size.width / Math.max(1, vp.pxPerSec);
      const anchorSec = playSec >= vp.scrollXSec && playSec <= vp.scrollXSec + viewSpan ? playSec : vp.scrollXSec + viewSpan * 0.5;
      const anchorX = (anchorSec - vp.scrollXSec) * vp.pxPerSec;
      setViewport((prev) => {
        const nextPx = clamp(prev.pxPerSec * factor, minPxPerSec, 720);
        const nextScroll = clamp(anchorSec - anchorX / nextPx, 0, Math.max(0, totalSec - size.width / nextPx));
        return { ...prev, pxPerSec: nextPx, scrollXSec: nextScroll };
      });
    },
    [minPxPerSec, playheadRef, size.width, totalSec]
  );

  const zoomVerticalBy = useCallback((factor: number) => {
    setViewport((prev) => ({
      ...prev,
      pxPerSemitone: clamp(prev.pxPerSemitone * factor, 9, 44),
    }));
  }, []);

  const zoomToLoop = useCallback(() => {
    if (loopEndSec <= loopStartSec + 0.2 || size.width <= 40) return;
    const span = Math.max(0.5, loopEndSec - loopStartSec);
    const nextPx = clamp((size.width * 0.92) / span, minPxPerSec, 720);
    const padSec = (size.width / nextPx - span) * 0.5;
    setViewport((prev) => ({
      ...prev,
      pxPerSec: nextPx,
      scrollXSec: clamp(loopStartSec - Math.max(0, padSec), 0, Math.max(0, totalSec - size.width / nextPx)),
    }));
  }, [loopStartSec, loopEndSec, size.width, minPxPerSec, totalSec]);

  // Wheel zoom & scroll (normalized across Windows mouse wheels & laptop trackpads)
  const handleWheel = useCallback(
    (e: React.WheelEvent<HTMLElement>) => {
      e.preventDefault();
      const rect = stageRef.current?.getBoundingClientRect();
      if (!rect) return;
      const localX = clamp(e.clientX - rect.left, 0, size.width);
      const localY = clamp(e.clientY - rect.top, 0, size.height);
      const deltaScale = e.deltaMode === 1 ? 28 : e.deltaMode === 2 ? Math.max(200, size.height * 0.7) : 1;
      const rawX = e.deltaX * deltaScale;
      const rawY = e.deltaY * deltaScale;

      if (e.ctrlKey || e.metaKey) {
        // Horizontal zoom anchored at cursor
        const anchorSec = xToSec(localX);
        const factor = Math.pow(1.0022, -clamp(rawY, -320, 320));
        setViewport((prev) => {
          const nextPx = clamp(prev.pxPerSec * factor, minPxPerSec, 720);
          const nextScroll = clamp(anchorSec - localX / nextPx, 0, Math.max(0, totalSec - size.width / nextPx));
          return { ...prev, pxPerSec: nextPx, scrollXSec: nextScroll };
        });
      } else if (e.altKey) {
        // Vertical zoom anchored at cursor
        const anchorMidi = yToMidi(localY);
        const factor = Math.pow(1.002, -clamp(rawY, -320, 320));
        setViewport((prev) => {
          const nextPx = clamp(prev.pxPerSemitone * factor, 9, 44);
          const nextCenter = clamp(anchorMidi - (size.height / 2 - localY) / nextPx, MIN_PITCH_MIDI + 4, MAX_PITCH_MIDI - 4);
          return { ...prev, pxPerSemitone: nextPx, centerMidi: nextCenter };
        });
      } else {
        // Scroll horizontally (Shift or deltaX) and vertically (deltaY)
        manualScrollUntilRef.current = performance.now() + 2500;
        setViewport((prev) => {
          const dx = e.shiftKey ? rawY : rawX;
          const dy = e.shiftKey ? 0 : rawY;
          const maxScroll = Math.max(0, totalSec - size.width / prev.pxPerSec);
          const nextScroll = clamp(prev.scrollXSec + (dx * 1.15) / prev.pxPerSec, 0, maxScroll);
          const nextCenter = clamp(prev.centerMidi - (dy * 0.65) / prev.pxPerSemitone, MIN_PITCH_MIDI + 4, MAX_PITCH_MIDI - 4);
          return { ...prev, scrollXSec: nextScroll, centerMidi: nextCenter };
        });
      }
    },
    [xToSec, yToMidi, totalSec, size.width, size.height, minPxPerSec]
  );

  // Canvas pointer interactions
  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    setEditingChord(null);
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    if (e.button === 1 || e.button === 2 || (e.button === 0 && e.altKey && !hitTestNote(x, y))) {
      e.preventDefault();
      manualScrollUntilRef.current = performance.now() + 3000;
      e.currentTarget.setPointerCapture(e.pointerId);
      dragRef.current = {
        kind: 'pan',
        startX: x,
        startY: y,
        curX: x,
        curY: y,
        primaryId: null,
        snapshots: new Map(),
        startScrollX: viewport.scrollXSec,
        startCenterMidi: viewport.centerMidi,
        lastAuditionMidi: -1,
        moved: false,
      };
      return;
    }

    if (e.button !== 0) return;

    const hit = hitTestNote(x, y);

    // Note Assignment Mode: toggle ghost / active DNA overtone on click
    if (noteAssignmentMode && hit) {
      const next = project.notes.map((n) =>
        n.id === hit.note.id ? { ...n, isGhost: !n.isGhost, confidence: n.isGhost ? Math.max(n.confidence, 0.72) : 0.2 } : n
      );
      onCommitNotes(next, true);
      if (hit.note.isGhost) {
        onAuditionPitch(hit.note.origPitch + hit.note.pitchShift, hit.note.timbre);
      }
      return;
    }

    // Separation tool: split clicked blob at cursor time
    if (activeTool === 'separation' && hit && !hit.note.isGhost) {
      const splitSec = xToSec(x);
      const result = splitNoteAt(hit.note, splitSec);
      if (result) {
        const [left, right] = result;
        const next = project.notes.flatMap((n) => (n.id === hit.note.id ? [left, right] : [n]));
        onCommitNotes(next, true);
        onSelectIds(new Set([right.id]));
      }
      return;
    }

    // Separation type tool: toggle soft vs hard transition
    if (activeTool === 'separation-type' && hit && !hit.note.isGhost) {
      const next = project.notes.map((n) =>
        n.id === hit.note.id ? { ...n, separationStyle: n.separationStyle === 'hard' ? ('soft' as const) : ('hard' as const) } : n
      );
      onCommitNotes(next, true);
      return;
    }

    if (!hit) {
      if (!e.shiftKey) onSelectIds(new Set());
      e.currentTarget.setPointerCapture(e.pointerId);
      dragRef.current = {
        kind: 'marquee',
        startX: x,
        startY: y,
        curX: x,
        curY: y,
        primaryId: null,
        snapshots: new Map(),
        startScrollX: viewport.scrollXSec,
        startCenterMidi: viewport.centerMidi,
        lastAuditionMidi: -1,
        moved: false,
      };
      return;
    }

    // Selection update
    let nextSel = new Set(selectedIds);
    if (e.shiftKey || e.ctrlKey || e.metaKey) {
      if (nextSel.has(hit.note.id)) nextSel.delete(hit.note.id);
      else nextSel.add(hit.note.id);
      onSelectIds(nextSel);
      if (!nextSel.has(hit.note.id)) return;
    } else if (!nextSel.has(hit.note.id)) {
      nextSel = new Set([hit.note.id]);
      onSelectIds(nextSel);
    }

    if (onAuditionNote) onAuditionNote(hit.note);
    else onAuditionPitch(hit.note.origPitch + hit.note.pitchShift, hit.note.timbre);

    // Choose drag kind based on active tool & hit edge
    let kind: DragState['kind'] = 'pitch';
    if (activeTool === 'main') {
      if (hit.edge === 'left') kind = 'time-left';
      else if (hit.edge === 'right') kind = 'time-right';
      else kind = 'pitch';
    } else if (activeTool === 'pitch') kind = 'pitch';
    else if (activeTool === 'pitch-modulation') kind = 'pitch-modulation';
    else if (activeTool === 'pitch-drift') kind = 'pitch-drift';
    else if (activeTool === 'formant') kind = 'formant';
    else if (activeTool === 'amplitude') kind = 'amplitude';
    else if (activeTool === 'sibilance') kind = 'sibilance';
    else if (activeTool === 'fade') {
      const bx1 = secToX(hit.note.startSec);
      const bx2 = secToX(hit.note.startSec + hit.note.durationSec);
      kind = x - bx1 < (bx2 - bx1) / 2 ? 'fade-in' : 'fade-out';
    } else if (activeTool === 'time') {
      if (hit.edge === 'left') kind = 'time-left';
      else if (hit.edge === 'right') kind = 'time-right';
      else kind = 'time-move';
    } else if (activeTool === 'attack-speed') kind = 'attack-speed';

    const snapshots = new Map<string, NoteBlob>();
    for (const n of project.notes) {
      if (nextSel.has(n.id)) snapshots.set(n.id, { ...n });
    }

    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      kind,
      startX: x,
      startY: y,
      curX: x,
      curY: y,
      primaryId: hit.note.id,
      snapshots,
      startScrollX: viewport.scrollXSec,
      startCenterMidi: viewport.centerMidi,
      lastAuditionMidi: Math.round(hit.note.origPitch + hit.note.pitchShift),
      moved: false,
    };
  };

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const drag = dragRef.current;

    if (!drag) {
      const hit = hitTestNote(x, y);
      if (hit) {
        const curMidi = hit.note.origPitch + hit.note.pitchShift;
        const info = midiToNoteName(curMidi);
        const text = `${info.name} ${formatCents(info.cents)} · ${formatDb(hit.note.gainDb)} · ${Math.round(hit.note.durationSec * 1000)} мс`;
        setHoveredInfo({ noteId: hit.note.id, edge: hit.edge, x, y, text });
      } else {
        setHoveredInfo((prev) => (prev ? null : prev));
      }
      return;
    }

    drag.curX = x;
    drag.curY = y;
    const dx = x - drag.startX;
    const dy = y - drag.startY;
    if (Math.hypot(dx, dy) > 2) drag.moved = true;

    if (drag.kind === 'pan') {
      setViewport((prev) => {
        const maxScroll = Math.max(0, totalSec - size.width / prev.pxPerSec);
        return {
          ...prev,
          scrollXSec: clamp(drag.startScrollX - dx / prev.pxPerSec, 0, maxScroll),
          centerMidi: clamp(drag.startCenterMidi + dy / prev.pxPerSemitone, MIN_PITCH_MIDI + 4, MAX_PITCH_MIDI - 4),
        };
      });
      return;
    }

    if (drag.kind === 'marquee') {
      const rx1 = Math.min(drag.startX, x);
      const rx2 = Math.max(drag.startX, x);
      const ry1 = Math.min(drag.startY, y);
      const ry2 = Math.max(drag.startY, y);
      const nextSel = new Set<string>();
      for (const n of project.notes) {
        if (n.isGhost) continue;
        const nx1 = secToX(n.startSec);
        const nx2 = secToX(n.startSec + n.durationSec);
        const ny = midiToY(n.origPitch + n.pitchShift);
        if (nx2 >= rx1 && nx1 <= rx2 && ny >= ry1 && ny <= ry2) {
          nextSel.add(n.id);
        }
      }
      onSelectIds(nextSel);
      setRenderTick((t) => t + 1);
      return;
    }

    if (!drag.moved) return;

    const pxPerBeat = viewport.pxPerSec * (60 / project.bpm);
    const fine = e.altKey;
    const primarySnap = drag.primaryId ? drag.snapshots.get(drag.primaryId) : undefined;
    let hudText = '';

    const nextNotes = project.notes.map((n) => {
      const snap = drag.snapshots.get(n.id);
      if (!snap) return n;

      if (drag.kind === 'pitch') {
        const rawDelta = -dy / viewport.pxPerSemitone;
        const rawMidi = snap.origPitch + snap.pitchShift + (fine ? rawDelta * 0.35 : rawDelta);
        let targetMidi = clamp(rawMidi, MIN_PITCH_MIDI, MAX_PITCH_MIDI);
        if (!fine && pitchSnap !== 'none') {
          const chord = getChordAtBeat(project.chords, secToBeat(snap.startSec + snap.durationSec * 0.2, project.bpm));
          targetMidi = snapPitch(targetMidi, pitchSnap, project.scale, chord);
        }
        const nextShift = targetMidi - snap.origPitch;
        if (n.id === drag.primaryId) {
          const info = midiToNoteName(targetMidi);
          hudText = `${info.name} ${formatCents(info.cents)} (${nextShift >= 0 ? '+' : ''}${nextShift.toFixed(2)} пт)`;
          const rounded = Math.round(targetMidi);
          if (rounded !== drag.lastAuditionMidi && !isPlaying) {
            drag.lastAuditionMidi = rounded;
            if (onAuditionNote) onAuditionNote({ ...n, pitchShift: nextShift });
            else onAuditionPitch(targetMidi, snap.timbre);
          }
        }
        return { ...n, pitchShift: nextShift };
      }

      if (drag.kind === 'pitch-modulation') {
        const nextMod = clamp(snap.modulationScale - dy / 90, 0, 2);
        if (n.id === drag.primaryId) hudText = `Модуляція (вібрато): ${Math.round(nextMod * 100)}%`;
        return { ...n, modulationScale: nextMod };
      }

      if (drag.kind === 'pitch-drift') {
        const nextDrift = clamp(snap.driftScale - dy / 90, 0, 2);
        if (n.id === drag.primaryId) hudText = `Дрейф висоти: ${Math.round(nextDrift * 100)}%`;
        return { ...n, driftScale: nextDrift };
      }

      if (drag.kind === 'formant') {
        const nextF = clamp(Math.round(snap.formantCents - dy * (fine ? 2 : 8)), -1200, 1200);
        if (n.id === drag.primaryId) hudText = `Форманти: ${formatCents(nextF)}`;
        return { ...n, formantCents: nextF };
      }

      if (drag.kind === 'amplitude') {
        const nextDb = clamp(snap.gainDb - dy * (fine ? 0.05 : 0.14), -24, 12);
        if (n.id === drag.primaryId) hudText = `Амплітуда: ${formatDb(nextDb)}`;
        return { ...n, gainDb: nextDb };
      }

      if (drag.kind === 'sibilance') {
        const nextDb = clamp(snap.sibilanceGainDb - dy * (fine ? 0.05 : 0.14), -24, 12);
        if (n.id === drag.primaryId) hudText = `Сибілянти: ${formatDb(nextDb)}`;
        return { ...n, sibilanceGainDb: nextDb };
      }

      if (drag.kind === 'fade-in') {
        const w = Math.max(20, snap.durationSec * viewport.pxPerSec);
        const nextFi = clamp(snap.fadeIn + dx / w, 0, 0.45);
        if (n.id === drag.primaryId) hudText = `Фейд вх.: ${Math.round(nextFi * snap.durationSec * 1000)} мс`;
        return { ...n, fadeIn: nextFi };
      }

      if (drag.kind === 'fade-out') {
        const w = Math.max(20, snap.durationSec * viewport.pxPerSec);
        const nextFo = clamp(snap.fadeOut - dx / w, 0, 0.45);
        if (n.id === drag.primaryId) hudText = `Фейд вих.: ${Math.round(nextFo * snap.durationSec * 1000)} мс`;
        return { ...n, fadeOut: nextFo };
      }

      if (drag.kind === 'time-move') {
        const dSec = dx / viewport.pxPerSec;
        let nextStart = Math.max(0, snap.startSec + dSec);
        if (!fine && timeGrid !== 'free' && primarySnap) {
          const snappedPrimary = snapSecToGrid(primarySnap.startSec + dSec, project.bpm, timeGrid, pxPerBeat, beatPhaseSec);
          nextStart = Math.max(0, snap.startSec + (snappedPrimary - primarySnap.startSec));
        }
        if (n.id === drag.primaryId) hudText = `Початок: ${nextStart.toFixed(3)} с`;
        return { ...n, startSec: nextStart };
      }

      if (drag.kind === 'time-left') {
        const dSec = dx / viewport.pxPerSec;
        const origEnd = snap.startSec + snap.durationSec;
        let nextStart = clamp(snap.startSec + dSec, 0, origEnd - 0.06);
        if (!fine && timeGrid !== 'free') {
          nextStart = clamp(snapSecToGrid(nextStart, project.bpm, timeGrid, pxPerBeat, beatPhaseSec), 0, origEnd - 0.06);
        }
        const nextDur = origEnd - nextStart;
        if (n.id === drag.primaryId) hudText = `Тривалість: ${Math.round(nextDur * 1000)} мс`;
        return { ...n, startSec: nextStart, durationSec: nextDur };
      }

      if (drag.kind === 'time-right') {
        const dSec = dx / viewport.pxPerSec;
        let nextEnd = Math.max(snap.startSec + 0.06, snap.startSec + snap.durationSec + dSec);
        if (!fine && timeGrid !== 'free') {
          nextEnd = Math.max(snap.startSec + 0.06, snapSecToGrid(nextEnd, project.bpm, timeGrid, pxPerBeat, beatPhaseSec));
        }
        const nextDur = nextEnd - snap.startSec;
        if (n.id === drag.primaryId) hudText = `Тривалість: ${Math.round(nextDur * 1000)} мс`;
        return { ...n, durationSec: nextDur };
      }

      if (drag.kind === 'attack-speed') {
        const nextAtk = clamp(snap.attackSpeed - dy / 80 + dx / 120, 0.25, 2.5);
        if (n.id === drag.primaryId) hudText = `Атака: ${Math.round(nextAtk * 100)}%`;
        return { ...n, attackSpeed: nextAtk };
      }

      return n;
    });

    draftNotesRef.current = nextNotes;
    if (drag.primaryId) {
      setHoveredInfo({ noteId: drag.primaryId, edge: 'body', x, y, text: hudText });
    }
    setRenderTick((t) => t + 1);
  };

  const handleCanvasPointerUp = () => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag) return;
    if (draftNotesRef.current && drag.moved) {
      const committed = draftNotesRef.current;
      draftNotesRef.current = null;
      onCommitNotes(committed, true);
    } else {
      draftNotesRef.current = null;
    }
  };

  const handleCanvasDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (noteAssignmentMode) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const hit = hitTestNote(x, y);
    if (!hit || hit.note.isGhost) return;

    // Separation tool double-click joins with nearest adjacent note
    if (activeTool === 'separation') {
      const sorted = project.notes
        .filter((n) => !n.isGhost && Math.abs(n.origPitch - hit.note.origPitch) < 14)
        .sort((a, b) => a.startSec - b.startSec);
      const idx = sorted.findIndex((n) => n.id === hit.note.id);
      const right = idx >= 0 && idx + 1 < sorted.length ? sorted[idx + 1] : null;
      if (right && right.startSec - (hit.note.startSec + hit.note.durationSec) < 0.25) {
        const merged = joinNotes(hit.note, right);
        const next = project.notes
          .filter((n) => n.id !== right.id)
          .map((n) => (n.id === hit.note.id ? merged : n));
        onCommitNotes(next, true);
        onSelectIds(new Set([merged.id]));
      }
      return;
    }

    const targets = selectedIds.has(hit.note.id) ? selectedIds : new Set([hit.note.id]);
    const pxPerBeat = viewport.pxPerSec * (60 / project.bpm);

    const next = project.notes.map((n) => {
      if (!targets.has(n.id)) return n;
      if (activeTool === 'pitch-modulation') return { ...n, modulationScale: n.modulationScale > 0.05 ? 0 : 1 };
      if (activeTool === 'pitch-drift') return { ...n, driftScale: n.driftScale > 0.05 ? 0 : 1 };
      if (activeTool === 'formant') return { ...n, formantCents: 0 };
      if (activeTool === 'amplitude') return { ...n, gainDb: 0 };
      if (activeTool === 'sibilance') return { ...n, sibilanceGainDb: 0 };
      if (activeTool === 'fade') return { ...n, fadeIn: 0, fadeOut: 0 };
      if (activeTool === 'attack-speed') return { ...n, attackSpeed: 1 };
      if (activeTool === 'time') {
        const snapped = snapSecToGrid(
          n.startSec,
          project.bpm,
          timeGrid === 'free' ? '1/16' : timeGrid,
          pxPerBeat,
          beatPhaseSec
        );
        return { ...n, startSec: snapped };
      }
      // Default (main / pitch): snap to exact nearest semitone / scale / chord
      const mode = pitchSnap === 'none' ? 'chromatic' : pitchSnap;
      const chord = getChordAtBeat(project.chords, secToBeat(n.startSec + n.durationSec * 0.2 - beatPhaseSec, project.bpm));
      const target = snapPitch(n.origPitch + n.pitchShift, mode, project.scale, chord);
      return { ...n, pitchShift: target - n.origPitch };
    });

    onCommitNotes(next, true);
    const updatedPrimary = next.find((n) => n.id === hit.note.id);
    if (updatedPrimary) {
      if (onAuditionNote) onAuditionNote(updatedPrimary);
      else onAuditionPitch(updatedPrimary.origPitch + updatedPrimary.pitchShift, updatedPrimary.timbre);
    }
  };

  // Piano roll click to audition
  const handlePianoPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const midi = clamp(Math.round(yToMidi(e.clientY - rect.top)), MIN_PITCH_MIDI, MAX_PITCH_MIDI);
    setPressedPianoMidi(midi);
    onAuditionPitch(midi, 'piano');
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const handlePianoPointerUp = () => setPressedPianoMidi(null);

  // Bar ruler scrubbing & loop handles
  const handleRulerPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const sec = clamp(xToSec(x), 0, project.durationSec);
    e.currentTarget.setPointerCapture(e.pointerId);

    if (y <= 9) {
      const lx1 = secToX(loopStartSec);
      const lx2 = secToX(loopEndSec);
      if (Math.abs(x - lx1) <= 8) {
        rulerDragRef.current = 'loop-start';
      } else if (Math.abs(x - lx2) <= 8) {
        rulerDragRef.current = 'loop-end';
      } else if (x > lx1 + 8 && x < lx2 - 8 && loopEndSec > loopStartSec + 0.2) {
        rulerDragRef.current = 'loop-move';
        loopDragMetaRef.current = {
          grabOffsetSec: sec - loopStartSec,
          loopLenSec: loopEndSec - loopStartSec,
        };
      } else {
        onLoopChange(sec, Math.min(project.durationSec, sec + beatToSec(project.timeSigNum, project.bpm)));
        rulerDragRef.current = 'loop-end';
      }
      return;
    }

    rulerDragRef.current = 'scrub';
    onSeek(sec);
  };

  const handleRulerPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const mode = rulerDragRef.current;
    if (!mode) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const sec = clamp(xToSec(e.clientX - rect.left), 0, project.durationSec);
    if (mode === 'scrub') {
      onSeek(sec);
    } else if (mode === 'loop-start') {
      const snapped = e.altKey ? sec : snapSecToGrid(sec, project.bpm, '1/4', 90, beatPhaseSec);
      onLoopChange(clamp(snapped, 0, Math.max(0, loopEndSec - 0.25)), loopEndSec);
    } else if (mode === 'loop-end') {
      const snapped = e.altKey ? sec : snapSecToGrid(sec, project.bpm, '1/4', 90, beatPhaseSec);
      onLoopChange(loopStartSec, clamp(snapped, loopStartSec + 0.25, project.durationSec));
    } else if (mode === 'loop-move' && loopDragMetaRef.current) {
      const { grabOffsetSec, loopLenSec } = loopDragMetaRef.current;
      const rawStart = sec - grabOffsetSec;
      const snappedStart = e.altKey ? rawStart : snapSecToGrid(rawStart, project.bpm, '1/4', 90, beatPhaseSec);
      const nextStart = clamp(snappedStart, 0, Math.max(0, project.durationSec - loopLenSec));
      onLoopChange(nextStart, nextStart + loopLenSec);
    }
  };
  const handleRulerPointerUp = () => {
    rulerDragRef.current = null;
    loopDragMetaRef.current = null;
  };

  // Minimap interactions
  const handleMinimapPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const mw = rect.width;
    const viewSpan = size.width / viewport.pxPerSec;
    const vw = Math.max(12, Math.min(mw, (viewSpan / totalSec) * mw));
    const vx = clamp((viewport.scrollXSec / totalSec) * mw, 0, Math.max(0, mw - vw));
    e.currentTarget.setPointerCapture(e.pointerId);

    if (Math.abs(x - vx) < 6) {
      minimapDragRef.current = { mode: 'left', startX: x, origStart: viewport.scrollXSec, origSpan: viewSpan };
    } else if (Math.abs(x - (vx + vw)) < 6) {
      minimapDragRef.current = { mode: 'right', startX: x, origStart: viewport.scrollXSec, origSpan: viewSpan };
    } else if (x >= vx && x <= vx + vw) {
      minimapDragRef.current = { mode: 'move', startX: x, origStart: viewport.scrollXSec, origSpan: viewSpan };
    } else {
      const clickSec = (x / mw) * totalSec;
      const nextStart = clamp(clickSec - viewSpan / 2, 0, Math.max(0, totalSec - viewSpan));
      setViewport((prev) => ({ ...prev, scrollXSec: nextStart }));
      minimapDragRef.current = { mode: 'move', startX: x, origStart: nextStart, origSpan: viewSpan };
    }
  };

  const handleMinimapPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const d = minimapDragRef.current;
    if (!d) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const dSec = ((e.clientX - rect.left - d.startX) / rect.width) * totalSec;
    if (d.mode === 'move') {
      setViewport((prev) => ({ ...prev, scrollXSec: clamp(d.origStart + dSec, 0, Math.max(0, totalSec - d.origSpan)) }));
    } else if (d.mode === 'right') {
      const nextSpan = clamp(d.origSpan + dSec, 1.2, totalSec - d.origStart);
      setViewport((prev) => {
        const nextPx = clamp(size.width / nextSpan, minPxPerSec, 720);
        return { ...prev, pxPerSec: nextPx, scrollXSec: clamp(prev.scrollXSec, 0, Math.max(0, totalSec - size.width / nextPx)) };
      });
    } else if (d.mode === 'left') {
      const nextStart = clamp(d.origStart + dSec, 0, d.origStart + d.origSpan - 1.2);
      const nextSpan = d.origStart + d.origSpan - nextStart;
      setViewport((prev) => {
        const nextPx = clamp(size.width / nextSpan, minPxPerSec, 720);
        return { ...prev, scrollXSec: clamp(nextStart, 0, Math.max(0, totalSec - size.width / nextPx)), pxPerSec: nextPx };
      });
    }
  };
  const handleMinimapPointerUp = () => {
    minimapDragRef.current = null;
  };

  // Dynamic cursor
  const canvasCursor = useMemo(() => {
    if (dragRef.current?.kind === 'pan') return 'cursor-grabbing';
    if (!hoveredInfo) return activeTool === 'separation' ? 'cursor-crosshair' : 'cursor-default';
    if (noteAssignmentMode) return 'cursor-pointer';
    if (activeTool === 'separation') return 'cursor-col-resize';
    if (activeTool === 'separation-type') return 'cursor-pointer';
    if ((activeTool === 'main' || activeTool === 'time') && (hoveredInfo.edge === 'left' || hoveredInfo.edge === 'right')) {
      return 'cursor-ew-resize';
    }
    if (activeTool === 'time' || activeTool === 'fade') return 'cursor-ew-resize';
    if (
      activeTool === 'pitch' ||
      activeTool === 'pitch-modulation' ||
      activeTool === 'pitch-drift' ||
      activeTool === 'formant' ||
      activeTool === 'amplitude' ||
      activeTool === 'sibilance'
    ) {
      return 'cursor-ns-resize';
    }
    return 'cursor-grab';
  }, [hoveredInfo, activeTool, noteAssignmentMode]);

  const activeNoteCount = useMemo(() => activeNotes.filter((n) => !n.isGhost).length, [activeNotes]);
  const ghostCount = useMemo(() => activeNotes.filter((n) => n.isGhost).length, [activeNotes]);

  return (
    <div
      className="flex-1 flex flex-col min-w-0 min-h-0 bg-[#E5E8EC] relative"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          setIsDragOverFile(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) {
          setIsDragOverFile(false);
        }
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragOverFile(false);
        const file = e.dataTransfer.files?.[0];
        if (file) onDropAudioFile(file);
      }}
    >
      {/* Top Rulers Row */}
      <div className="flex shrink-0 bg-[#D8DCE2] border-b border-[#AEB5C0]">
        {/* Corner scale label */}
        <div
          className="shrink-0 bg-[#25282D] border-r border-[#14161A] flex items-center justify-center text-[11px] font-mono font-medium text-[#D6DAE2] px-1 truncate"
          style={{ width: PIANO_WIDTH }}
          title="Поточна тональність"
        >
          {formatScaleLabel(project.scale)}
        </div>

        <div className="flex-1 min-w-0 flex flex-col">
          {/* Chord Track (Melodyne 5) */}
          {viewOptions.showChordTrack && (
            <div className="h-6 relative bg-[#D4D8DF] border-b border-[#B4BBC6] overflow-hidden">
              {project.chords.map((chord) => {
                const x1 = secToX(beatPhaseSec + beatToSec(chord.startBeat, project.bpm));
                const x2 = secToX(beatPhaseSec + beatToSec(chord.endBeat, project.bpm));
                if (x2 < -10 || x1 > size.width + 10) return null;
                const isEditing = editingChord?.chord.id === chord.id;
                return (
                  <button
                    key={chord.id}
                    type="button"
                    onClick={() => {
                      // Also select notes inside this chord
                      const cStart = beatPhaseSec + beatToSec(chord.startBeat, project.bpm);
                      const cEnd = beatPhaseSec + beatToSec(chord.endBeat, project.bpm);
                      const ids = new Set(
                        project.notes
                          .filter((n) => !n.isGhost && n.startSec + n.durationSec * 0.2 >= cStart && n.startSec < cEnd)
                          .map((n) => n.id)
                      );
                      onSelectIds(ids);
                      setEditingChord({
                        chord,
                        x: clamp(x1 + 8, 8, Math.max(8, size.width - 230)),
                        root: chord.root,
                        quality: chord.quality,
                      });
                    }}
                    className={`absolute top-0 bottom-0 px-2 flex items-center text-[11px] font-semibold border-r border-[#A6AEBA] transition-colors truncate ${
                      isEditing
                        ? 'bg-[#E26D28] text-white'
                        : 'text-[#22262D] hover:bg-[#C6CCD5]'
                    }`}
                    style={{ left: x1, width: Math.max(24, x2 - x1) }}
                    title={`Акорд ${chord.label} — натисніть для зміни або регармонізації`}
                  >
                    {chord.label}
                  </button>
                );
              })}
            </div>
          )}

          {/* Time & Bar Ruler */}
          <canvas
            ref={rulerCanvasRef}
            className="h-7 w-full block cursor-pointer"
            onPointerDown={handleRulerPointerDown}
            onPointerMove={handleRulerPointerMove}
            onPointerUp={handleRulerPointerUp}
          />
        </div>
      </div>

      {/* Inline Chord Re-Harmonizer Popover */}
      {editingChord && (
        <div
          className="absolute top-7 z-30 w-56 bg-[#23262B] border border-[#121417] rounded shadow-xl p-3 text-xs text-[#E7E9ED]"
          style={{ left: PIANO_WIDTH + editingChord.x }}
        >
          <div className="flex items-center justify-between mb-2">
            <span className="font-semibold">
              Акорд: {makeChordLabel(editingChord.root, editingChord.quality)}
            </span>
            <button
              type="button"
              onClick={() => setEditingChord(null)}
              className="text-[#8C939E] hover:text-white px-1"
            >
              ×
            </button>
          </div>
          <div className="grid grid-cols-2 gap-2 mb-3">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[#9EA5B0]">Тоніка</span>
              <select
                value={editingChord.root}
                onChange={(e) => setEditingChord({ ...editingChord, root: Number(e.target.value) })}
                className="bg-[#181A1E] border border-[#3B4048] rounded px-1.5 py-1 text-xs text-[#E7E9ED] focus:outline-none focus:border-[#E26D28]"
              >
                {NOTE_NAMES_SHARP.map((name, idx) => (
                  <option key={name} value={idx}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[#9EA5B0]">Тип</span>
              <select
                value={editingChord.quality}
                onChange={(e) => setEditingChord({ ...editingChord, quality: e.target.value as ChordQuality })}
                className="bg-[#181A1E] border border-[#3B4048] rounded px-1.5 py-1 text-xs text-[#E7E9ED] focus:outline-none focus:border-[#E26D28]"
              >
                {CHORD_TEMPLATES.map((t) => (
                  <option key={t.quality} value={t.quality}>
                    {t.suffix || 'maj'}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="flex flex-col gap-1.5">
            <button
              type="button"
              onClick={() => {
                onUpdateChord(editingChord.chord.id, editingChord.root, editingChord.quality, true);
                setEditingChord(null);
              }}
              className="w-full py-1.5 px-2.5 bg-[#E26D28] hover:bg-[#EB7B36] text-white font-medium rounded text-xs transition-colors"
            >
              Адаптувати ноти до акорду
            </button>
            <button
              type="button"
              onClick={() => {
                onUpdateChord(editingChord.chord.id, editingChord.root, editingChord.quality, false);
                setEditingChord(null);
              }}
              className="w-full py-1 px-2.5 bg-[#32363D] hover:bg-[#3E434C] text-[#D6DAE2] rounded text-xs transition-colors"
            >
              Лише змінити підпис
            </button>
          </div>
        </div>
      )}

      {/* Main Editor Body: Piano Roll + HiDPI Canvas */}
      <div className="flex-1 flex min-h-0 relative">
        <canvas
          ref={pianoCanvasRef}
          className="shrink-0 block h-full cursor-pointer"
          style={{ width: PIANO_WIDTH }}
          onPointerDown={handlePianoPointerDown}
          onPointerUp={handlePianoPointerUp}
          onPointerLeave={handlePianoPointerUp}
          onWheel={handleWheel}
        />

        <div ref={stageRef} className="flex-1 relative min-w-0 min-h-0 overflow-hidden" onWheel={handleWheel}>
          <canvas
            ref={canvasRef}
            className={`w-full h-full block ${canvasCursor}`}
            onPointerDown={handleCanvasPointerDown}
            onPointerMove={handleCanvasPointerMove}
            onPointerUp={handleCanvasPointerUp}
            onPointerLeave={() => {
              if (!dragRef.current) setHoveredInfo(null);
            }}
            onContextMenu={(e) => e.preventDefault()}
            onDoubleClick={handleCanvasDoubleClick}
          />

          {/* Note Assignment Mode Floating Control Strip */}
          {noteAssignmentMode && (
            <div className="absolute top-3 left-3 z-20 flex items-center gap-3 bg-[#23262B]/95 border border-[#121417] rounded px-3 py-2 text-xs text-[#E7E9ED] shadow-lg">
              <span className="font-semibold text-[#F28A46] whitespace-nowrap">Призначення нот (DNA)</span>
              <span className="text-[#9EA5B0] whitespace-nowrap">Клікніть по пунктирній ноті, щоб активувати</span>
              <label className="flex items-center gap-2 border-l border-[#3B4048] pl-3">
                <span className="text-[#B4BAC4] whitespace-nowrap">Поріг</span>
                <input
                  type="range"
                  min={0.1}
                  max={0.85}
                  step={0.02}
                  value={project.detectionThreshold}
                  onChange={(e) => onDetectionThresholdChange(Number(e.target.value))}
                  className="studio-slider w-24"
                />
                <span className="font-mono tabular-nums text-[11px] w-8 text-right">
                  {Math.round(project.detectionThreshold * 100)}%
                </span>
              </label>
              <span className="text-[11px] font-mono text-[#9EA5B0] whitespace-nowrap">
                {ghostCount} прихов.
              </span>
            </div>
          )}

          {/* Contextual Cursor Readout HUD */}
          {hoveredInfo && hoveredInfo.text && (
            <div
              className="pointer-events-none absolute z-20 bg-[#1B1E23]/92 text-[#F1F3F6] border border-[#3B4048] rounded px-2 py-0.5 text-[11px] font-mono tabular-nums whitespace-nowrap shadow-md"
              style={{
                left: clamp(hoveredInfo.x + 14, 8, Math.max(8, size.width - 210)),
                top: clamp(hoveredInfo.y - 26, 8, Math.max(8, size.height - 28)),
              }}
            >
              {hoveredInfo.text}
            </div>
          )}

          {/* Empty state if user deleted all notes or awaiting DAW audio */}
          {activeNoteCount === 0 && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-4">
              <div className="pointer-events-auto bg-[#23262B]/95 border border-[#3B4048] rounded-md px-6 py-5 text-center text-sm text-[#D6DAE2] max-w-md shadow-xl flex flex-col items-center gap-3">
                <div className="flex flex-col items-center gap-1.5">
                  <img
                    src={bravoUaLogo}
                    alt="BravoUA — New_Melodyne"
                    referrerPolicy="no-referrer"
                    className="w-16 h-16 rounded-xl object-cover border border-[#454B55] shadow-lg"
                  />
                  <div className="text-sm font-bold tracking-tight text-white">New_Melodyne</div>
                  <div className="text-[10px] font-medium uppercase tracking-widest text-[#F28A46]">
                    BravoUA
                  </div>
                </div>
                <p className="leading-relaxed">
                  {emptyMessage || 'Перетягніть аудіофайл (WAV, MP3, OGG, FLAC) сюди або відкрийте з комп’ютера для аналізу.'}
                </p>
                {onOpenAudioFile && (
                  <button
                    type="button"
                    onClick={onOpenAudioFile}
                    className="px-4 py-1.5 text-xs font-medium bg-[#E26D28] hover:bg-[#EB7B36] text-white rounded transition-colors"
                  >
                    Відкрити аудіофайл
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Drag-and-drop audio overlay */}
        {isDragOverFile && (
          <div className="absolute inset-0 z-40 bg-[#1D2024]/75 border-2 border-dashed border-[#F28A46] flex items-center justify-center pointer-events-none">
            <div className="bg-[#23262B] px-6 py-4 rounded border border-[#3B4048] text-sm font-semibold text-white">
              Відпустіть аудіофайл для автоматичного аналізу
            </div>
          </div>
        )}
      </div>

      {/* Bottom Navigator, Output Meter & Zoom Bar */}
      <div className="h-8 shrink-0 bg-[#23262B] border-t border-[#14161A] px-2.5 flex items-center gap-3 text-[11px] text-[#A8AFB9]">
        {/* Master Volume & Meter */}
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => onMasterVolumeChange(masterVolume > 0 ? 0 : 0.85)}
            className="text-[#B4BAC4] hover:text-white p-0.5"
            title={masterVolume > 0 ? 'Вимкнути звук' : 'Увімкнути звук'}
          >
            {masterVolume > 0 ? <Volume2 className="w-3.5 h-3.5" /> : <VolumeX className="w-3.5 h-3.5 text-[#E06B26]" />}
          </button>
          <input
            type="range"
            min={0}
            max={1.2}
            step={0.01}
            value={masterVolume}
            onChange={(e) => onMasterVolumeChange(Number(e.target.value))}
            className="studio-slider w-16"
            aria-label="Загальна гучність"
          />
          <canvas ref={meterCanvasRef} className="w-[84px] h-3 rounded-[2px] border border-[#353941]" />
        </div>

        {/* Minimap Navigator */}
        <canvas
          ref={minimapCanvasRef}
          className="flex-1 h-4 rounded-[2px] border border-[#353941] cursor-ew-resize min-w-[100px]"
          onPointerDown={handleMinimapPointerDown}
          onPointerMove={handleMinimapPointerMove}
          onPointerUp={handleMinimapPointerUp}
        />

        {/* Unboxed track summary metadata */}
        <div className="hidden lg:flex items-center gap-1.5 font-mono tabular-nums text-[11px] text-[#9EA5B0] shrink-0 whitespace-nowrap">
          <span>{activeNoteCount} нот</span>
          <span aria-hidden="true">·</span>
          <span>{(project.sampleRate / 1000).toFixed(project.sampleRate % 1000 === 0 ? 0 : 1)} kHz</span>
          <span aria-hidden="true">·</span>
          <span>
            {project.instrumentProfile && project.instrumentProfile !== 'auto'
              ? `${getInstrumentProfileConfig(project.instrumentProfile).shortLabel} · ${ALGORITHM_LABELS[project.algorithm]}`
              : ALGORITHM_LABELS[project.algorithm]}
          </span>
        </div>

        {/* Zoom Controls */}
        <div className="flex items-center gap-0.5 shrink-0 border-l border-[#353941] pl-2">
          {onToggleFollowPlayhead && (
            <button
              type="button"
              onClick={onToggleFollowPlayhead}
              className={`p-1 rounded mr-0.5 transition-colors ${
                followPlayhead
                  ? 'bg-[#302723] text-[#F28A46]'
                  : 'text-[#B4BAC4] hover:text-white hover:bg-[#32363D]'
              }`}
              title="Слідувати за курсором"
              aria-pressed={followPlayhead}
            >
              <ArrowRightToLine className="w-3.5 h-3.5" />
            </button>
          )}
          <span className="text-[10px] font-mono text-[#7E8591] pl-0.5 pr-0.5 select-none" title="Горизонтальний масштаб (Ctrl + колесо)">
            H
          </span>
          <button
            type="button"
            onClick={() => zoomHorizontalBy(1 / 1.35)}
            className="p-1 text-[#B4BAC4] hover:text-white hover:bg-[#32363D] rounded"
            title="Зменшити по часу (Ctrl + колесо)"
          >
            <Minus className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => zoomHorizontalBy(1.35)}
            className="p-1 text-[#B4BAC4] hover:text-white hover:bg-[#32363D] rounded"
            title="Збільшити по часу (Ctrl + колесо)"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
          <span className="text-[10px] font-mono text-[#7E8591] pl-1 pr-0.5 border-l border-[#353941] ml-0.5 select-none" title="Вертикальний масштаб (Alt + колесо)">
            V
          </span>
          <button
            type="button"
            onClick={() => zoomVerticalBy(1 / 1.2)}
            className="p-1 text-[#B4BAC4] hover:text-white hover:bg-[#32363D] rounded"
            title="Зменшити по висоті (Alt + колесо)"
          >
            <Minus className="w-3 h-3" />
          </button>
          <button
            type="button"
            onClick={() => zoomVerticalBy(1.2)}
            className="p-1 text-[#B4BAC4] hover:text-white hover:bg-[#32363D] rounded"
            title="Збільшити по висоті (Alt + колесо)"
          >
            <Plus className="w-3 h-3" />
          </button>
          {loopEndSec > loopStartSec + 0.25 && (
            <button
              type="button"
              onClick={zoomToLoop}
              className="px-1.5 py-0.5 text-[10px] font-mono text-[#B4BAC4] hover:text-white hover:bg-[#32363D] rounded ml-0.5 border border-[#353941]"
              title="Наблизити виділений цикл"
            >
              Цикл
            </button>
          )}
          <button
            type="button"
            onClick={() => fitToView(size.width, size.height, true)}
            className="p-1 text-[#B4BAC4] hover:text-white hover:bg-[#32363D] rounded ml-0.5"
            title="Вмістити весь трек"
          >
            <Maximize2 className="w-3 h-3" />
          </button>
        </div>
      </div>
    </div>
  );
};
