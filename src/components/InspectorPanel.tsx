import React, { useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, RotateCcw, Trash2, Volume2, VolumeX } from 'lucide-react';
import type { NoteBlob, ProjectState, ScaleConfig, ScaleId, TemperamentId } from '../types/melodyne';
import {
  extractScaleFromNotes,
  formatCents,
  formatDb,
  getScaleIntervals,
  midiToHz,
  midiToNoteName,
  NOTE_NAMES_SHARP,
  SCALE_GROUPS,
  SCALES,
  TEMPERAMENTS,
} from '../audio/musicTheory';
import { clamp, defaultHarmonicEq } from '../audio/noteUtils';

interface InspectorPanelProps {
  project: ProjectState;
  selectedIds: Set<string>;
  onSelectIds: (ids: Set<string>) => void;
  onPatchSelected: (patcher: (note: NoteBlob) => NoteBlob, pushHistory?: boolean) => void;
  onPatchNoteById: (id: string, patcher: (note: NoteBlob) => NoteBlob) => void;
  onResetSelected: () => void;
  onDeleteSelected: () => void;
  onSnapSelected: () => void;
  onScaleChange: (scale: ScaleConfig) => void;
  onAutoDetectKey?: () => void;
  onGlobalHarmonicEqChange: (eq: number[]) => void;
  onAuditionPitch: (midi: number, timbre?: NoteBlob['timbre']) => void;
  playheadSec: number;
}

interface ParamSliderRowProps {
  label: string;
  valueText: string;
  min: number;
  max: number;
  step: number;
  value: number;
  defaultValue: number;
  onChange: (val: number) => void;
  onCommit: () => void;
  disabled?: boolean;
}

const ParamSliderRow: React.FC<ParamSliderRowProps> = ({
  label,
  valueText,
  min,
  max,
  step,
  value,
  defaultValue,
  onChange,
  onCommit,
  disabled,
}) => {
  const isModified = !disabled && Math.abs(value - defaultValue) > Math.max(0.005, step * 0.6);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between text-[11px]">
        <span className={`flex items-center gap-1.5 ${isModified ? 'text-[#E7E9ED]' : 'text-[#A8AFB9]'}`}>
          {label}
          {isModified && (
            <span
              className="inline-block w-1 h-1 rounded-full bg-[#F28A46] shrink-0"
              aria-hidden="true"
            />
          )}
        </span>
        <button
          type="button"
          disabled={disabled}
          onDoubleClick={() => {
            onChange(defaultValue);
            onCommit();
          }}
          className={`font-mono tabular-nums transition-colors ${
            isModified ? 'text-[#F6A166] hover:text-white' : 'text-[#E7E9ED] hover:text-[#F28A46]'
          } disabled:text-[#666C76]`}
          title="Подвійний клік — скинути"
        >
          {valueText}
        </button>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(Number(e.target.value))}
        onPointerUp={onCommit}
        onKeyUp={onCommit}
        className="studio-slider w-full disabled:opacity-40"
      />
    </div>
  );
};

export const InspectorPanel: React.FC<InspectorPanelProps> = ({
  project,
  selectedIds,
  onSelectIds,
  onPatchSelected,
  onPatchNoteById,
  onResetSelected,
  onDeleteSelected,
  onSnapSelected,
  onScaleChange,
  onAutoDetectKey,
  onGlobalHarmonicEqChange,
  onAuditionPitch,
  playheadSec,
}) => {
  const [tab, setTab] = useState<'note' | 'harmonics'>('note');
  const [hoveredHarmonic, setHoveredHarmonic] = useState<number | null>(null);
  const eqBarRef = useRef<HTMLDivElement | null>(null);
  const draggingEqRef = useRef(false);

  const selectedNotes = useMemo(
    () => project.notes.filter((n) => selectedIds.has(n.id) && !n.isGhost),
    [project.notes, selectedIds]
  );
  const primary = selectedNotes[0] ?? null;

  // Find simultaneous DNA voicing notes at selected note's center (or playhead)
  const chordVoicing = useMemo(() => {
    const refSec = primary ? primary.startSec + Math.min(0.25, primary.durationSec * 0.4) : playheadSec + 0.08;
    const simultaneous = project.notes.filter(
      (n) => !n.isGhost && refSec >= n.startSec - 0.02 && refSec <= n.startSec + n.durationSec
    );
    return simultaneous.sort((a, b) => (b.origPitch + b.pitchShift) - (a.origPitch + a.pitchShift));
  }, [project.notes, primary, playheadSec]);

  const activeEq = primary ? primary.harmonicEq : project.globalHarmonicEq;
  const activeSpectrum = primary
    ? primary.harmonics
    : project.notes.find((n) => !n.isGhost)?.harmonics ?? new Array(16).fill(0.5);

  const updateHarmonicFromPointer = (clientX: number, clientY: number) => {
    const el = eqBarRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const idx = clamp(Math.floor(((clientX - rect.left) / rect.width) * 16), 0, 15);
    const val = clamp(1 - (clientY - rect.top) / rect.height, 0, 1) * 2; // 0..2x multiplier
    if (primary) {
      onPatchSelected(
        (n) => {
          const nextEq = [...n.harmonicEq];
          nextEq[idx] = val;
          return { ...n, harmonicEq: nextEq };
        },
        false
      );
    } else {
      const nextEq = [...project.globalHarmonicEq];
      nextEq[idx] = val;
      onGlobalHarmonicEqChange(nextEq);
    }
  };

  const applyEqPreset = (preset: 'flat' | 'warm' | 'bright' | 'hollow') => {
    const eq = new Array<number>(16).fill(1);
    for (let i = 0; i < 16; i++) {
      if (preset === 'warm') eq[i] = clamp(1.3 - i * 0.075, 0.2, 1.3);
      else if (preset === 'bright') eq[i] = clamp(0.85 + i * 0.08, 0.85, 1.85);
      else if (preset === 'hollow') eq[i] = i % 2 === 1 ? 0.25 : 1.35;
    }
    if (primary) {
      onPatchSelected((n) => ({ ...n, harmonicEq: [...eq] }), true);
    } else {
      onGlobalHarmonicEqChange(eq);
    }
  };

  const noteInfo = primary ? midiToNoteName(primary.origPitch + primary.pitchShift) : null;
  const noteHz = primary ? midiToHz(primary.origPitch + primary.pitchShift, project.scale.referenceHz) : null;

  return (
    <aside className="w-60 shrink-0 bg-[#23262B] border-r border-[#14161A] flex flex-col min-h-0 text-[#E7E9ED]">
      {/* Tab switcher */}
      <div className="h-9 shrink-0 grid grid-cols-2 border-b border-[#14161A] bg-[#1D2024]">
        <button
          type="button"
          onClick={() => setTab('note')}
          className={`text-xs font-medium transition-colors border-r border-[#14161A] border-b-2 ${
            tab === 'note'
              ? 'bg-[#23262B] text-white border-b-[#E26D28]'
              : 'text-[#8C939E] hover:text-[#D6DAE2] border-b-transparent'
          }`}
        >
          Інспектор
        </button>
        <button
          type="button"
          onClick={() => setTab('harmonics')}
          className={`text-xs font-medium transition-colors border-b-2 ${
            tab === 'harmonics'
              ? 'bg-[#23262B] text-white border-b-[#E26D28]'
              : 'text-[#8C939E] hover:text-[#D6DAE2] border-b-transparent'
          }`}
        >
          Обертони
        </button>
      </div>

      <div className="flex-1 overflow-y-auto studio-scroll">
        {tab === 'note' ? (
          <div className="flex flex-col divide-y divide-[#17191D]">
            {/* Selected note header */}
            <div className="p-3.5">
              {primary && noteInfo && noteHz ? (
                <>
                  <div className="flex items-baseline justify-between gap-2">
                    <div className="flex items-baseline gap-2">
                      <button
                        type="button"
                        onClick={() => onAuditionPitch(primary.origPitch + primary.pitchShift, primary.timbre)}
                        className="text-2xl font-mono font-semibold tabular-nums tracking-tight text-white hover:text-[#F28A46] transition-colors rounded"
                        title="Натисніть, щоб прослухати ноту"
                      >
                        {noteInfo.name}
                      </button>
                      <span
                        className={`text-xs font-mono tabular-nums ${
                          Math.abs(noteInfo.cents) <= 5 ? 'text-[#7AB885]' : 'text-[#F28A46]'
                        }`}
                      >
                        {formatCents(noteInfo.cents)}
                      </span>
                    </div>
                    <span className="text-[11px] font-mono tabular-nums text-[#8C939E]">
                      {noteHz.toFixed(1)} Hz
                    </span>
                  </div>
                  <div className="mt-1 text-[11px] text-[#8C939E] flex items-center gap-1.5 font-mono tabular-nums">
                    <span>
                      {selectedNotes.length > 1
                        ? `Вибрано: ${selectedNotes.length}`
                        : `Голос ${primary.voiceIndex}`}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>{Math.round(primary.durationSec * 1000)} мс</span>
                    <span aria-hidden="true">·</span>
                    <span>{primary.startSec.toFixed(2)} с</span>
                  </div>

                  {/* Quick action row */}
                  <div className="mt-3 flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={onSnapSelected}
                      className="flex-1 py-1 px-2 text-[11px] font-medium bg-[#E26D28] hover:bg-[#EB7B36] text-white rounded transition-colors whitespace-nowrap"
                    >
                      Вирівняти
                    </button>
                    <button
                      type="button"
                      onClick={() => onPatchSelected((n) => ({ ...n, muted: !n.muted }), true)}
                      className={`p-1.5 rounded border transition-colors ${
                        primary.muted
                          ? 'bg-[#3D2C24] border-[#E26D28] text-[#F28A46]'
                          : 'bg-[#2C3037] border-[#3B4048] text-[#C8CDD6] hover:text-white'
                      }`}
                      title={primary.muted ? 'Увімкнути ноту (M)' : 'Вимкнути ноту (M)'}
                    >
                      {primary.muted ? <VolumeX className="w-3.5 h-3.5" /> : <Volume2 className="w-3.5 h-3.5" />}
                    </button>
                    <button
                      type="button"
                      onClick={onResetSelected}
                      className="p-1.5 rounded bg-[#2C3037] border border-[#3B4048] text-[#C8CDD6] hover:text-white transition-colors"
                      title="Скинути правки ноти"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={onDeleteSelected}
                      className="p-1.5 rounded bg-[#2C3037] border border-[#3B4048] text-[#C8CDD6] hover:text-[#F07167] transition-colors"
                      title="Видалити ноту (Del)"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </>
              ) : (
                <div className="py-2 text-xs text-[#8C939E] leading-relaxed">
                  Оберіть одну або кілька нот на полі редактора, щоб точно налаштувати висоту, вібрато, форманти та сибілянти.
                </div>
              )}
            </div>

            {/* Pitch & Modulation Parameters */}
            <div className="p-3.5 flex flex-col gap-3">
              <div className="text-xs font-semibold text-[#D6DAE2]">Висота та тембр</div>
              <ParamSliderRow
                label="Зсув висоти"
                valueText={
                  primary
                    ? `${primary.pitchShift >= 0 ? '+' : ''}${primary.pitchShift.toFixed(2)} пт`
                    : '—'
                }
                min={-12}
                max={12}
                step={0.05}
                value={primary?.pitchShift ?? 0}
                defaultValue={0}
                disabled={!primary}
                onChange={(v) => onPatchSelected((n) => ({ ...n, pitchShift: v }), false)}
                onCommit={() => onPatchSelected((n) => n, true)}
              />
              <ParamSliderRow
                label="Модуляція (вібрато)"
                valueText={primary ? `${Math.round(primary.modulationScale * 100)}%` : '—'}
                min={0}
                max={2}
                step={0.02}
                value={primary?.modulationScale ?? 1}
                defaultValue={1}
                disabled={!primary}
                onChange={(v) => onPatchSelected((n) => ({ ...n, modulationScale: v }), false)}
                onCommit={() => onPatchSelected((n) => n, true)}
              />
              <ParamSliderRow
                label="Дрейф висоти"
                valueText={primary ? `${Math.round(primary.driftScale * 100)}%` : '—'}
                min={0}
                max={2}
                step={0.02}
                value={primary?.driftScale ?? 1}
                defaultValue={1}
                disabled={!primary}
                onChange={(v) => onPatchSelected((n) => ({ ...n, driftScale: v }), false)}
                onCommit={() => onPatchSelected((n) => n, true)}
              />
              <ParamSliderRow
                label="Форманти"
                valueText={primary ? formatCents(primary.formantCents) : '—'}
                min={-1200}
                max={1200}
                step={10}
                value={primary?.formantCents ?? 0}
                defaultValue={0}
                disabled={!primary}
                onChange={(v) => onPatchSelected((n) => ({ ...n, formantCents: v }), false)}
                onCommit={() => onPatchSelected((n) => n, true)}
              />
            </div>

            {/* Dynamics & Sibilance Parameters */}
            <div className="p-3.5 flex flex-col gap-3">
              <div className="text-xs font-semibold text-[#D6DAE2]">Динаміка та атака</div>
              <ParamSliderRow
                label="Амплітуда"
                valueText={primary ? formatDb(primary.gainDb) : '—'}
                min={-24}
                max={12}
                step={0.1}
                value={primary?.gainDb ?? 0}
                defaultValue={0}
                disabled={!primary}
                onChange={(v) => onPatchSelected((n) => ({ ...n, gainDb: v }), false)}
                onCommit={() => onPatchSelected((n) => n, true)}
              />
              <ParamSliderRow
                label="Сибілянти"
                valueText={primary ? formatDb(primary.sibilanceGainDb) : '—'}
                min={-24}
                max={12}
                step={0.2}
                value={primary?.sibilanceGainDb ?? 0}
                defaultValue={0}
                disabled={!primary}
                onChange={(v) => onPatchSelected((n) => ({ ...n, sibilanceGainDb: v }), false)}
                onCommit={() => onPatchSelected((n) => n, true)}
              />
              <ParamSliderRow
                label="Швидкість атаки"
                valueText={primary ? `${Math.round(primary.attackSpeed * 100)}%` : '—'}
                min={0.25}
                max={2.5}
                step={0.05}
                value={primary?.attackSpeed ?? 1}
                defaultValue={1}
                disabled={!primary}
                onChange={(v) => onPatchSelected((n) => ({ ...n, attackSpeed: v }), false)}
                onCommit={() => onPatchSelected((n) => n, true)}
              />
              <div className="grid grid-cols-2 gap-2.5">
                <ParamSliderRow
                  label="Фейд вх."
                  valueText={primary ? `${Math.round(primary.fadeIn * 100)}%` : '—'}
                  min={0}
                  max={0.45}
                  step={0.01}
                  value={primary?.fadeIn ?? 0}
                  defaultValue={0}
                  disabled={!primary}
                  onChange={(v) => onPatchSelected((n) => ({ ...n, fadeIn: v }), false)}
                  onCommit={() => onPatchSelected((n) => n, true)}
                />
                <ParamSliderRow
                  label="Фейд вих."
                  valueText={primary ? `${Math.round(primary.fadeOut * 100)}%` : '—'}
                  min={0}
                  max={0.45}
                  step={0.01}
                  value={primary?.fadeOut ?? 0}
                  defaultValue={0}
                  disabled={!primary}
                  onChange={(v) => onPatchSelected((n) => ({ ...n, fadeOut: v }), false)}
                  onCommit={() => onPatchSelected((n) => n, true)}
                />
              </div>
            </div>

            {/* DNA Polyphonic Voicing Inspector */}
            {chordVoicing.length > 1 && (
              <div className="p-3.5 flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-[#D6DAE2]">Голоси в акорді (DNA)</span>
                  <span className="text-[11px] font-mono tabular-nums text-[#8C939E]">{chordVoicing.length}</span>
                </div>
                <div className="flex flex-col gap-1">
                  {chordVoicing.map((vn) => {
                    const info = midiToNoteName(vn.origPitch + vn.pitchShift);
                    const isSel = selectedIds.has(vn.id);
                    return (
                      <div
                        key={vn.id}
                        className={`flex items-center justify-between px-2 py-1 rounded text-[11px] border transition-colors ${
                          isSel
                            ? 'bg-[#312824] border-[#E26D28]/70 text-white'
                            : 'bg-[#1D2024] border-[#2E3239] text-[#C8CDD6] hover:border-[#494F5A]'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            onSelectIds(new Set([vn.id]));
                            onAuditionPitch(vn.origPitch + vn.pitchShift, vn.timbre);
                          }}
                          className="flex items-center gap-2 font-mono tabular-nums text-left flex-1 min-w-0"
                        >
                          <span className={`font-semibold ${vn.muted ? 'line-through text-[#737A86]' : ''}`}>
                            {info.name}
                          </span>
                          <span className="text-[#8C939E] text-[10px]">{formatCents(info.cents)}</span>
                        </button>
                        <div className="flex items-center gap-0.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => {
                              onPatchNoteById(vn.id, (n) => ({ ...n, pitchShift: n.pitchShift - 1 }));
                              onAuditionPitch(vn.origPitch + vn.pitchShift - 1, vn.timbre);
                            }}
                            className="p-0.5 text-[#9EA5B0] hover:text-white rounded"
                            title="-1 півтон"
                          >
                            <ChevronDown className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              onPatchNoteById(vn.id, (n) => ({ ...n, pitchShift: n.pitchShift + 1 }));
                              onAuditionPitch(vn.origPitch + vn.pitchShift + 1, vn.timbre);
                            }}
                            className="p-0.5 text-[#9EA5B0] hover:text-white rounded"
                            title="+1 півтон"
                          >
                            <ChevronUp className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => onPatchNoteById(vn.id, (n) => ({ ...n, muted: !n.muted }))}
                            className={`p-0.5 rounded ml-0.5 ${
                              vn.muted ? 'text-[#E26D28]' : 'text-[#8C939E] hover:text-white'
                            }`}
                            title={vn.muted ? 'Увімкнути голос' : 'Вимкнути голос'}
                          >
                            {vn.muted ? <VolumeX className="w-3 h-3" /> : <Volume2 className="w-3 h-3" />}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        ) : (
          /* 16-Harmonic Sound Editor Tab */
          <div className="p-3.5 flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-[#D6DAE2]">Спектр обертонів</span>
              <span className="text-[11px] text-[#8C939E]">
                {primary ? 'Для ноти' : 'Весь трек'}
              </span>
            </div>
            <p className="text-[11px] text-[#9EA5B0] leading-snug">
              Проведіть по стовпцях, щоб змінити баланс 16 гармонік (від основного тону до високих обертонів).
            </p>

            <div
              ref={eqBarRef}
              onPointerDown={(e) => {
                draggingEqRef.current = true;
                e.currentTarget.setPointerCapture(e.pointerId);
                updateHarmonicFromPointer(e.clientX, e.clientY);
              }}
              onPointerMove={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                const idx = clamp(Math.floor(((e.clientX - rect.left) / rect.width) * 16), 0, 15);
                setHoveredHarmonic(idx);
                if (draggingEqRef.current) updateHarmonicFromPointer(e.clientX, e.clientY);
              }}
              onPointerLeave={() => {
                if (!draggingEqRef.current) setHoveredHarmonic(null);
              }}
              onPointerUp={() => {
                if (draggingEqRef.current) {
                  draggingEqRef.current = false;
                  if (primary) onPatchSelected((n) => n, true);
                }
              }}
              className="h-44 bg-[#17191D] border border-[#353941] rounded p-1.5 flex items-end gap-1 cursor-crosshair relative touch-none"
            >
              {/* Neutral 1.0x midline */}
              <div className="pointer-events-none absolute left-0 right-0 top-1/2 border-t border-dashed border-[#4A505B]/70" />
              {activeEq.map((mult, idx) => {
                const natural = activeSpectrum[idx] ?? 0;
                const heightPct = clamp((mult / 2) * 100, 2, 100);
                const natPct = clamp(natural * 50, 2, 50);
                const isHov = hoveredHarmonic === idx;
                return (
                  <div key={idx} className="flex-1 h-full flex flex-col justify-end relative">
                    {/* Source natural partial reference */}
                    <div
                      className="absolute bottom-0 left-0 right-0 bg-[#3B4048]/60 rounded-t-[1px] pointer-events-none"
                      style={{ height: `${natPct}%` }}
                    />
                    {/* Active EQ multiplier bar */}
                    <div
                      className={`relative w-full rounded-t-[1px] transition-[height,background-color] duration-75 ${
                        isHov ? 'bg-[#FFA05A]' : 'bg-[#E26D28]'
                      }`}
                      style={{ height: `${heightPct}%`, opacity: isHov ? 1 : 0.45 + Math.min(0.55, natural + 0.25) }}
                    />
                  </div>
                );
              })}
            </div>
            <div className="flex items-center justify-between text-[10px] font-mono text-[#7E8591] px-0.5 min-h-[14px]">
              {hoveredHarmonic !== null ? (
                <>
                  <span className="text-[#F28A46]">H{hoveredHarmonic + 1}</span>
                  <span className="tabular-nums text-[#D6DAE2]">
                    {activeEq[hoveredHarmonic] > 0.01
                      ? `${formatDb(20 * Math.log10(activeEq[hoveredHarmonic]))} · ${activeEq[hoveredHarmonic].toFixed(2)}×`
                      : '−∞ dB · 0.00×'}
                  </span>
                </>
              ) : (
                <>
                  <span>1</span>
                  <span>4</span>
                  <span>8</span>
                  <span>12</span>
                  <span>16</span>
                </>
              )}
            </div>

            <div className="grid grid-cols-2 gap-1.5 mt-1">
              <button
                type="button"
                onClick={() => applyEqPreset('flat')}
                className="py-1.5 px-2 text-[11px] bg-[#2C3037] hover:bg-[#383D46] border border-[#3B4048] rounded text-[#D6DAE2]"
              >
                Рівний
              </button>
              <button
                type="button"
                onClick={() => applyEqPreset('warm')}
                className="py-1.5 px-2 text-[11px] bg-[#2C3037] hover:bg-[#383D46] border border-[#3B4048] rounded text-[#D6DAE2]"
              >
                Тепліше
              </button>
              <button
                type="button"
                onClick={() => applyEqPreset('bright')}
                className="py-1.5 px-2 text-[11px] bg-[#2C3037] hover:bg-[#383D46] border border-[#3B4048] rounded text-[#D6DAE2]"
              >
                Яскравіше
              </button>
              <button
                type="button"
                onClick={() => applyEqPreset('hollow')}
                className="py-1.5 px-2 text-[11px] bg-[#2C3037] hover:bg-[#383D46] border border-[#3B4048] rounded text-[#D6DAE2]"
              >
                Непарні
              </button>
            </div>
            <button
              type="button"
              onClick={() => {
                if (primary) onPatchSelected((n) => ({ ...n, harmonicEq: defaultHarmonicEq() }), true);
                else onGlobalHarmonicEqChange(defaultHarmonicEq());
              }}
              className="py-1 text-[11px] text-[#9EA5B0] hover:text-white underline underline-offset-2 self-start"
            >
              Скинути спектр
            </button>
          </div>
        )}
      </div>

      {/* Bottom Scale & Reference Tuning Section */}
      <div className="shrink-0 p-3.5 border-t border-[#14161A] bg-[#1E2126] flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-[#D6DAE2]">Тональність і стрій</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                const extracted = extractScaleFromNotes(
                  project.notes,
                  project.scale.referenceHz,
                  project.scale.temperament ?? 'equal'
                );
                onScaleChange(extracted);
              }}
              disabled={project.notes.filter((n) => !n.isGhost).length === 0}
              className="text-[10px] font-medium text-[#8CD0FF] hover:text-white disabled:text-[#5F6672] transition-colors"
              title="Витягти унікальний лад прямо з нот аудіо"
            >
              Витягти лад
            </button>
            {onAutoDetectKey && (
              <button
                type="button"
                onClick={onAutoDetectKey}
                disabled={project.notes.filter((n) => !n.isGhost).length === 0}
                className="text-[10px] font-medium text-[#F28A46] hover:text-[#FFA96B] disabled:text-[#5F6672] transition-colors"
                title="Автоматично визначити тональність за нотами"
              >
                Визначити
              </button>
            )}
          </div>
        </div>
        <div className="grid grid-cols-[64px_1fr] gap-1.5">
          <select
            value={project.scale.root}
            onChange={(e) => onScaleChange({ ...project.scale, root: Number(e.target.value) })}
            className="bg-[#15171A] border border-[#353941] rounded px-1.5 py-1 text-xs font-mono text-[#E7E9ED] focus:outline-none focus:border-[#E26D28]"
            aria-label="Тоніка"
          >
            {NOTE_NAMES_SHARP.map((name, idx) => (
              <option key={name} value={idx}>
                {name}
              </option>
            ))}
          </select>
          <select
            value={project.scale.scaleId}
            onChange={(e) => {
              const nextId = e.target.value as ScaleId;
              const currentIntervals = getScaleIntervals(project.scale);
              onScaleChange({
                ...project.scale,
                scaleId: nextId,
                customIntervals: nextId === 'custom' ? currentIntervals : project.scale.customIntervals,
              });
            }}
            className="bg-[#15171A] border border-[#353941] rounded px-1.5 py-1 text-xs text-[#E7E9ED] focus:outline-none focus:border-[#E26D28] truncate"
            aria-label="Лад"
          >
            {SCALE_GROUPS.map((grp) => (
              <optgroup key={grp.id} label={grp.labelUk}>
                {SCALES.filter((s) => s.group === grp.id).map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.nameUk}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </div>

        {/* Custom Scale Degree Editor (toggle any semitone to build/modify scales) */}
        <div className="grid grid-cols-6 gap-1">
          {Array.from({ length: 12 }, (_, step) => {
            const pc = (project.scale.root + step) % 12;
            const activeIntervals = getScaleIntervals(project.scale);
            const isOn = activeIntervals.includes(step);
            return (
              <button
                key={step}
                type="button"
                onClick={() => {
                  const base = new Set(getScaleIntervals(project.scale));
                  if (step === 0) {
                    base.add(0);
                  } else if (base.has(step)) {
                    base.delete(step);
                  } else {
                    base.add(step);
                  }
                  const nextIntervals = Array.from(base).sort((a, b) => a - b);
                  onScaleChange({
                    ...project.scale,
                    scaleId: 'custom',
                    customIntervals: nextIntervals,
                  });
                }}
                className={`py-0.5 text-[9px] font-mono rounded border transition-colors ${
                  step === 0
                    ? 'bg-[#E26D28] border-[#E26D28] text-white font-semibold'
                    : isOn
                    ? 'bg-[#312824] border-[#B86332] text-[#F6A166]'
                    : 'bg-[#17191D] border-[#2C3037] text-[#6D7480] hover:text-[#CBD0D8]'
                }`}
                title={step === 0 ? 'Тоніка (завжди активна)' : `Перемкнути ступінь ${NOTE_NAMES_SHARP[pc]}`}
              >
                {NOTE_NAMES_SHARP[pc]}
              </button>
            );
          })}
        </div>

        <label className="flex items-center justify-between text-[11px] gap-2">
          <span className="text-[#8C939E] shrink-0">Темперація</span>
          <select
            value={project.scale.temperament ?? 'equal'}
            onChange={(e) => onScaleChange({ ...project.scale, temperament: e.target.value as TemperamentId })}
            className="flex-1 min-w-0 bg-[#15171A] border border-[#353941] rounded px-1.5 py-0.5 text-[10px] text-[#E7E9ED] focus:outline-none focus:border-[#E26D28] truncate"
            aria-label="Система темперації"
          >
            {TEMPERAMENTS.map((t) => (
              <option key={t.id} value={t.id}>
                {t.nameUk}
              </option>
            ))}
          </select>
        </label>

        <div className="flex items-center justify-between text-[11px]">
          <span className="text-[#8C939E]">Камертон A4</span>
          <div className="flex items-center gap-1">
            <input
              type="number"
              min={415}
              max={466}
              step={0.5}
              value={project.scale.referenceHz}
              onChange={(e) => {
                const v = clamp(Number(e.target.value) || 440, 415, 466);
                onScaleChange({ ...project.scale, referenceHz: v });
              }}
              className="w-16 bg-[#15171A] border border-[#353941] rounded px-1.5 py-0.5 text-right font-mono tabular-nums text-[11px] text-[#E7E9ED] focus:outline-none focus:border-[#E26D28]"
              aria-label="Камертон A4 в герцах"
            />
            <span className="font-mono text-[#8C939E]">Hz</span>
          </div>
        </div>
        <div className="grid grid-cols-3 gap-1">
          {[432, 440, 442].map((hz) => {
            const active = Math.abs(project.scale.referenceHz - hz) < 0.2;
            return (
              <button
                key={hz}
                type="button"
                onClick={() => onScaleChange({ ...project.scale, referenceHz: hz })}
                className={`py-0.5 text-[10px] font-mono tabular-nums rounded border transition-colors ${
                  active
                    ? 'bg-[#312824] border-[#E26D28] text-[#F6A166]'
                    : 'bg-[#17191D] border-[#2E3239] text-[#8C939E] hover:text-[#E7E9ED]'
                }`}
              >
                {hz}
              </button>
            );
          })}
        </div>
      </div>
    </aside>
  );
};
