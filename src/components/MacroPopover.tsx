import React, { useEffect, useState } from 'react';
import type { MacroLevelState, MacroPitchState, MacroTimeState } from '../types/melodyne';

export type ActiveMacroId = 'pitch' | 'time' | 'level' | null;

interface MacroPopoverProps {
  active: ActiveMacroId;
  selectedCount: number;
  totalCount: number;
  visibleTrackCount?: number;
  hasReferenceTrack?: boolean;
  onClose: () => void;
  onApplyPitch: (cfg: MacroPitchState) => void;
  onApplyTime: (cfg: MacroTimeState) => void;
  onApplyLevel: (cfg: MacroLevelState) => void;
}

const PITCH_PRESETS: { label: string; pitchCenter: number; pitchDrift: number; snapToScale: boolean }[] = [
  { label: 'М’яко', pitchCenter: 55, pitchDrift: 35, snapToScale: true },
  { label: 'Природно', pitchCenter: 80, pitchDrift: 55, snapToScale: true },
  { label: 'Щільно', pitchCenter: 100, pitchDrift: 92, snapToScale: true },
];

export const MacroPopover: React.FC<MacroPopoverProps> = ({
  active,
  selectedCount,
  totalCount,
  visibleTrackCount = 1,
  hasReferenceTrack = false,
  onClose,
  onApplyPitch,
  onApplyTime,
  onApplyLevel,
}) => {
  const [pitch, setPitch] = useState<MacroPitchState>({
    pitchCenter: 85,
    pitchDrift: 60,
    snapToScale: true,
    snapToChord: false,
    musicalWeighting: true,
    applyAllVisibleTracks: false,
  });

  const [time, setTime] = useState<MacroTimeState>({
    grid: '1/16',
    intensity: 75,
    quantizeToRef: false,
    applyAllVisibleTracks: false,
  });

  const [level, setLevel] = useState<MacroLevelState>({
    makeQuietLouder: 55,
    makeLoudQuieter: 45,
    applyAllVisibleTracks: false,
  });

  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, onClose]);

  if (!active) return null;

  const scopeLabel = selectedCount > 0 ? `для ${selectedCount} вибраних` : `для всіх ${totalCount} нот`;

  return (
    <div
      role="dialog"
      aria-label={
        active === 'pitch'
          ? 'Макрос корекції висоти'
          : active === 'time'
          ? 'Макрос квантизації ритму'
          : 'Макрос вирівнювання рівня'
      }
      className="absolute right-4 top-12 z-40 w-72 bg-[#23262B] border border-[#353A42] rounded-md shadow-2xl p-3.5 text-xs text-[#E7E9ED]"
    >
      <div className="flex items-center justify-between pb-2 mb-3 border-b border-[#14161A]">
        <div>
          <div className="font-semibold">
            {active === 'pitch'
              ? 'Макрос корекції висоти'
              : active === 'time'
              ? 'Макрос квантизації ритму'
              : 'Макрос вирівнювання рівня'}
          </div>
          <div className="text-[11px] text-[#8C939E] mt-0.5">{scopeLabel}</div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="text-[#8C939E] hover:text-white px-1.5 py-0.5 rounded text-sm leading-none transition-colors"
          aria-label="Закрити"
        >
          ×
        </button>
      </div>

      {active === 'pitch' && (
        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-3 gap-1">
            {PITCH_PRESETS.map((preset) => {
              const isMatch =
                pitch.pitchCenter === preset.pitchCenter &&
                pitch.pitchDrift === preset.pitchDrift &&
                pitch.snapToScale === preset.snapToScale;
              return (
                <button
                  key={preset.label}
                  type="button"
                  onClick={() =>
                    setPitch({
                      ...pitch,
                      pitchCenter: preset.pitchCenter,
                      pitchDrift: preset.pitchDrift,
                      snapToScale: preset.snapToScale,
                      snapToChord: false,
                    })
                  }
                  className={`py-1 text-[11px] rounded border transition-colors ${
                    isMatch
                      ? 'bg-[#312824] border-[#E26D28] text-[#F6A166]'
                      : 'bg-[#181A1E] border-[#353941] text-[#B4BAC4] hover:text-white'
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
          <label className="flex flex-col gap-1">
            <div className="flex justify-between">
              <span className="text-[#B4BAC4]">Центр висоти</span>
              <span
                onDoubleClick={() => setPitch({ ...pitch, pitchCenter: 85 })}
                title="Подвійний клік — скинути"
                className="font-mono tabular-nums cursor-pointer hover:text-[#F28A46]"
              >
                {pitch.pitchCenter}%
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={100}
              value={pitch.pitchCenter}
              onChange={(e) => setPitch({ ...pitch, pitchCenter: Number(e.target.value) })}
              className="studio-slider w-full"
            />
          </label>
          <label className="flex flex-col gap-1">
            <div className="flex justify-between">
              <span className="text-[#B4BAC4]">Прибрати дрейф висоти</span>
              <span
                onDoubleClick={() => setPitch({ ...pitch, pitchDrift: 60 })}
                title="Подвійний клік — скинути"
                className="font-mono tabular-nums cursor-pointer hover:text-[#F28A46]"
              >
                {pitch.pitchDrift}%
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={100}
              value={pitch.pitchDrift}
              onChange={(e) => setPitch({ ...pitch, pitchDrift: Number(e.target.value) })}
              className="studio-slider w-full"
            />
          </label>
          <label className="flex items-center gap-2 text-[#C8CDD6] cursor-pointer">
            <input
              type="checkbox"
              checked={pitch.snapToScale}
              onChange={(e) =>
                setPitch({ ...pitch, snapToScale: e.target.checked, snapToChord: e.target.checked ? false : pitch.snapToChord })
              }
              className="accent-[#E26D28]"
            />
            <span>Прив’язати до поточної тональності</span>
          </label>
          <label className="flex items-center gap-2 text-[#C8CDD6] cursor-pointer">
            <input
              type="checkbox"
              checked={pitch.snapToChord}
              onChange={(e) =>
                setPitch({ ...pitch, snapToChord: e.target.checked, snapToScale: e.target.checked ? false : pitch.snapToScale })
              }
              className="accent-[#E26D28]"
            />
            <span>Прив’язати до акордового треку</span>
          </label>
          <label className="flex items-center gap-2 text-[#C8CDD6] cursor-pointer">
            <input
              type="checkbox"
              checked={Boolean(pitch.musicalWeighting)}
              onChange={(e) => setPitch({ ...pitch, musicalWeighting: e.target.checked })}
              className="accent-[#E26D28]"
            />
            <span>Музичний центр висоти</span>
          </label>
          {visibleTrackCount > 1 && (
            <label className="flex items-center gap-2 text-[#F6A166] cursor-pointer">
              <input
                type="checkbox"
                checked={Boolean(pitch.applyAllVisibleTracks)}
                onChange={(e) => setPitch({ ...pitch, applyAllVisibleTracks: e.target.checked })}
                className="accent-[#E26D28]"
              />
              <span>Для всіх видимих доріжок ({visibleTrackCount})</span>
            </label>
          )}
          <button
            type="button"
            onClick={() => {
              onApplyPitch(pitch);
              onClose();
            }}
            className="mt-1 w-full py-1.5 bg-[#E26D28] hover:bg-[#EB7B36] text-white font-medium rounded transition-colors"
          >
            Застосувати
          </button>
        </div>
      )}

      {active === 'time' && (
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1">
            <span className="text-[#B4BAC4]">Ритмічна сітка</span>
            <select
              value={time.grid}
              onChange={(e) => setTime({ ...time, grid: e.target.value as MacroTimeState['grid'] })}
              className="bg-[#15171A] border border-[#353941] rounded px-2 py-1.5 font-mono text-xs text-[#E7E9ED]"
            >
              <option value="1">1/1 (цілі)</option>
              <option value="1/2">1/2 (половинні)</option>
              <option value="1/4">1/4 (чверті)</option>
              <option value="1/8">1/8 (восьмі)</option>
              <option value="1/16">1/16 (шістнадцяті)</option>
              <option value="1/8T">1/8T (тріолі)</option>
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <div className="flex justify-between">
              <span className="text-[#B4BAC4]">Сила квантизації</span>
              <span
                onDoubleClick={() => setTime({ ...time, intensity: 75 })}
                title="Подвійний клік — скинути"
                className="font-mono tabular-nums cursor-pointer hover:text-[#F28A46]"
              >
                {time.intensity}%
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={100}
              value={time.intensity}
              onChange={(e) => setTime({ ...time, intensity: Number(e.target.value) })}
              className="studio-slider w-full"
            />
          </label>
          {hasReferenceTrack && (
            <label className="flex items-center gap-2 text-[#8CD0FF] cursor-pointer">
              <input
                type="checkbox"
                checked={Boolean(time.quantizeToRef)}
                onChange={(e) => setTime({ ...time, quantizeToRef: e.target.checked })}
                className="accent-[#E26D28]"
              />
              <span>Квантизувати за Ref-доріжкою</span>
            </label>
          )}
          {visibleTrackCount > 1 && (
            <label className="flex items-center gap-2 text-[#F6A166] cursor-pointer">
              <input
                type="checkbox"
                checked={Boolean(time.applyAllVisibleTracks)}
                onChange={(e) => setTime({ ...time, applyAllVisibleTracks: e.target.checked })}
                className="accent-[#E26D28]"
              />
              <span>Для всіх видимих доріжок ({visibleTrackCount})</span>
            </label>
          )}
          <button
            type="button"
            onClick={() => {
              onApplyTime(time);
              onClose();
            }}
            className="mt-1 w-full py-1.5 bg-[#E26D28] hover:bg-[#EB7B36] text-white font-medium rounded transition-colors"
          >
            Квантизувати
          </button>
        </div>
      )}

      {active === 'level' && (
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1">
            <div className="flex justify-between">
              <span className="text-[#B4BAC4]">Підняти тихі ноти</span>
              <span
                onDoubleClick={() => setLevel({ ...level, makeQuietLouder: 55 })}
                title="Подвійний клік — скинути"
                className="font-mono tabular-nums cursor-pointer hover:text-[#F28A46]"
              >
                {level.makeQuietLouder}%
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={100}
              value={level.makeQuietLouder}
              onChange={(e) => setLevel({ ...level, makeQuietLouder: Number(e.target.value) })}
              className="studio-slider w-full"
            />
          </label>
          <label className="flex flex-col gap-1">
            <div className="flex justify-between">
              <span className="text-[#B4BAC4]">Притишити гучні ноти</span>
              <span
                onDoubleClick={() => setLevel({ ...level, makeLoudQuieter: 45 })}
                title="Подвійний клік — скинути"
                className="font-mono tabular-nums cursor-pointer hover:text-[#F28A46]"
              >
                {level.makeLoudQuieter}%
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={100}
              value={level.makeLoudQuieter}
              onChange={(e) => setLevel({ ...level, makeLoudQuieter: Number(e.target.value) })}
              className="studio-slider w-full"
            />
          </label>
          {visibleTrackCount > 1 && (
            <label className="flex items-center gap-2 text-[#F6A166] cursor-pointer">
              <input
                type="checkbox"
                checked={Boolean(level.applyAllVisibleTracks)}
                onChange={(e) => setLevel({ ...level, applyAllVisibleTracks: e.target.checked })}
                className="accent-[#E26D28]"
              />
              <span>Для всіх видимих доріжок ({visibleTrackCount})</span>
            </label>
          )}
          <button
            type="button"
            onClick={() => {
              onApplyLevel(level);
              onClose();
            }}
            className="mt-1 w-full py-1.5 bg-[#E26D28] hover:bg-[#EB7B36] text-white font-medium rounded transition-colors"
          >
            Вирівняти динаміку
          </button>
        </div>
      )}
    </div>
  );
};
