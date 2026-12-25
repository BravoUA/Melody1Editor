import React from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import type { TempoPoint } from '../types/melodyne';

interface TempoMapPopoverProps {
  baseBpm: number;
  tempoMap: TempoPoint[];
  playheadSec: number;
  durationSec: number;
  onChange: (next: TempoPoint[]) => void;
  onClose: () => void;
}

export const TempoMapPopover: React.FC<TempoMapPopoverProps> = ({
  baseBpm,
  tempoMap,
  playheadSec,
  durationSec,
  onChange,
  onClose,
}) => {
  const sorted = [...tempoMap].sort((a, b) => a.sec - b.sec);

  const addPoint = () => {
    const sec = Math.max(0, Math.min(durationSec, Math.round(playheadSec * 100) / 100));
    const next: TempoPoint = {
      id: `tmp-${Date.now().toString(36)}`,
      sec,
      bpm: baseBpm,
      curve: 'step',
    };
    onChange([...sorted, next].sort((a, b) => a.sec - b.sec));
  };

  const updatePoint = (id: string, patch: Partial<TempoPoint>) => {
    onChange(
      sorted
        .map((p) => (p.id === id ? { ...p, ...patch } : p))
        .sort((a, b) => a.sec - b.sec)
    );
  };

  const removePoint = (id: string) => {
    onChange(sorted.filter((p) => p.id !== id));
  };

  return (
    <div
      role="dialog"
      aria-label="Карта змінного темпу"
      className="fixed left-1/2 -translate-x-1/2 top-12 z-50 w-80 bg-[#23262B] border border-[#353A42] rounded-md shadow-2xl p-3 text-xs text-[#E7E9ED]"
    >
      <div className="flex items-center justify-between pb-2 mb-2 border-b border-[#14161A]">
        <div>
          <div className="font-semibold">Карта темпу (Tempo Map)</div>
          <div className="text-[10px] text-[#8C939E]">Різкі або плавні зміни BPM усередині треку</div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="text-[#8C939E] hover:text-white p-0.5 rounded"
          aria-label="Закрити"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="max-h-48 overflow-y-auto flex flex-col gap-1.5 mb-2.5">
        {sorted.length === 0 ? (
          <div className="text-[11px] text-[#8C939E] py-2 text-center">
            Сталий темп {baseBpm} BPM. Додайте маркер у позиції курсора.
          </div>
        ) : (
          sorted.map((pt) => (
            <div key={pt.id} className="grid grid-cols-[62px_62px_1fr_24px] items-center gap-1.5">
              <label className="flex items-center bg-[#15171A] border border-[#353941] rounded px-1 py-0.5">
                <input
                  type="number"
                  min={0}
                  max={Math.max(10, Math.ceil(durationSec))}
                  step={0.1}
                  value={pt.sec}
                  onChange={(e) => updatePoint(pt.id, { sec: Math.max(0, Number(e.target.value) || 0) })}
                  className="w-full bg-transparent font-mono text-[11px] text-right focus:outline-none"
                />
                <span className="text-[9px] text-[#7E8591] ml-0.5">с</span>
              </label>
              <label className="flex items-center bg-[#15171A] border border-[#353941] rounded px-1 py-0.5">
                <input
                  type="number"
                  min={40}
                  max={240}
                  step={1}
                  value={pt.bpm}
                  onChange={(e) =>
                    updatePoint(pt.id, { bpm: Math.min(240, Math.max(40, Number(e.target.value) || baseBpm)) })
                  }
                  className="w-full bg-transparent font-mono text-[11px] text-right focus:outline-none"
                />
              </label>
              <select
                value={pt.curve}
                onChange={(e) => updatePoint(pt.id, { curve: e.target.value as 'step' | 'linear' })}
                className="bg-[#15171A] border border-[#353941] rounded px-1 py-0.5 text-[11px] focus:outline-none"
              >
                <option value="step">Різко</option>
                <option value="linear">Плавно</option>
              </select>
              <button
                type="button"
                onClick={() => removePoint(pt.id)}
                className="p-1 text-[#7E8591] hover:text-[#FF7F73] rounded"
                aria-label="Видалити маркер"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </div>
          ))
        )}
      </div>

      <div className="flex items-center gap-1.5">
        <button
          type="button"
          onClick={addPoint}
          className="flex-1 py-1.5 px-2 bg-[#E26D28] hover:bg-[#EB7B36] text-white rounded text-[11px] font-medium flex items-center justify-center gap-1 transition-colors"
        >
          <Plus className="w-3 h-3" />
          Маркер на {playheadSec.toFixed(1)} с
        </button>
        {sorted.length > 0 && (
          <button
            type="button"
            onClick={() => onChange([])}
            className="py-1.5 px-2.5 bg-[#32363D] hover:bg-[#3F454F] text-[#D6DAE2] rounded text-[11px] transition-colors"
          >
            Скинути
          </button>
        )}
      </div>
    </div>
  );
};
