import React, { useState } from 'react';
import type { MacroLevelState, MacroPitchState, MacroTimeState } from '../types/melodyne';

export type ActiveMacroId = 'pitch' | 'time' | 'level' | null;

interface MacroPopoverProps {
  active: ActiveMacroId;
  selectedCount: number;
  totalCount: number;
  onClose: () => void;
  onApplyPitch: (cfg: MacroPitchState) => void;
  onApplyTime: (cfg: MacroTimeState) => void;
  onApplyLevel: (cfg: MacroLevelState) => void;
}

export const MacroPopover: React.FC<MacroPopoverProps> = ({
  active,
  selectedCount,
  totalCount,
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
  });

  const [time, setTime] = useState<MacroTimeState>({
    grid: '1/16',
    intensity: 75,
  });

  const [level, setLevel] = useState<MacroLevelState>({
    makeQuietLouder: 55,
    makeLoudQuieter: 45,
  });

  if (!active) return null;

  const scopeLabel = selectedCount > 0 ? `для ${selectedCount} вибраних` : `для всіх ${totalCount} нот`;

  return (
    <div className="absolute right-4 top-12 z-40 w-72 bg-[#23262B] border border-[#121417] rounded-md shadow-2xl p-3.5 text-xs text-[#E7E9ED]">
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
        <button type="button" onClick={onClose} className="text-[#8C939E] hover:text-white px-1 text-sm">
          ×
        </button>
      </div>

      {active === 'pitch' && (
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1">
            <div className="flex justify-between">
              <span className="text-[#B4BAC4]">Центр висоти</span>
              <span className="font-mono tabular-nums">{pitch.pitchCenter}%</span>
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
              <span className="font-mono tabular-nums">{pitch.pitchDrift}%</span>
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
              <span className="font-mono tabular-nums">{time.intensity}%</span>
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
              <span className="font-mono tabular-nums">{level.makeQuietLouder}%</span>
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
              <span className="font-mono tabular-nums">{level.makeLoudQuieter}%</span>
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
