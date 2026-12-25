import React from 'react';
import { Anchor, Eye, EyeOff, Plus, Trash2, X } from 'lucide-react';
import type { TrackItem } from '../types/melodyne';

interface TracksPanelProps {
  tracks: TrackItem[];
  activeTrackId: string;
  onSelectTrack: (id: string) => void;
  onToggleVisible: (id: string) => void;
  onToggleMuted: (id: string) => void;
  onToggleSolo: (id: string) => void;
  onSetReference: (id: string) => void;
  onDeleteTrack: (id: string) => void;
  onAddAudioTrack: () => void;
  onAddDemoTrack: () => void;
  onQuantizeToRef: () => void;
  onClose: () => void;
}

export const TracksPanel: React.FC<TracksPanelProps> = ({
  tracks,
  activeTrackId,
  onSelectTrack,
  onToggleVisible,
  onToggleMuted,
  onToggleSolo,
  onSetReference,
  onDeleteTrack,
  onAddAudioTrack,
  onAddDemoTrack,
  onQuantizeToRef,
  onClose,
}) => {
  const refTrack = tracks.find((t) => t.isReference && t.id !== activeTrackId);

  return (
    <aside className="w-[228px] shrink-0 bg-[#1E2126] border-r border-[#14161A] flex flex-col min-h-0 select-none text-xs text-[#E7E9ED]">
      <div className="flex items-center justify-between px-3 py-2 border-b border-[#14161A] bg-[#23262B]">
        <div className="flex items-center gap-1.5">
          <span className="font-semibold text-[12px]">Доріжки</span>
          <span className="font-mono text-[10px] text-[#8C939E]">{tracks.length}</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="p-0.5 text-[#8C939E] hover:text-white rounded"
          title="Сховати панель доріжок"
          aria-label="Сховати панель доріжок"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-2 flex flex-col gap-1.5">
        {tracks.map((track) => {
          const isActive = track.id === activeTrackId;
          const noteCount = track.project.notes.filter((n) => !n.isGhost).length;
          return (
            <div
              key={track.id}
              onClick={() => onSelectTrack(track.id)}
              className={`group rounded border p-2 cursor-pointer transition-colors ${
                isActive
                  ? 'bg-[#2C2724] border-[#E26D28]'
                  : 'bg-[#171A1E] border-[#2C3037] hover:border-[#414752]'
              }`}
            >
              <div className="flex items-center gap-2 min-w-0">
                <span
                  className="w-2.5 h-2.5 rounded-full shrink-0"
                  style={{ backgroundColor: track.color }}
                  aria-hidden="true"
                />
                <span className={`truncate font-medium flex-1 ${isActive ? 'text-white' : 'text-[#CBD0D8]'}`}>
                  {track.project.name}
                </span>
                {tracks.length > 1 && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onDeleteTrack(track.id);
                    }}
                    className="opacity-0 group-hover:opacity-100 p-0.5 text-[#7E8591] hover:text-[#FF7F73] rounded transition-opacity"
                    title="Видалити доріжку"
                    aria-label="Видалити доріжку"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                )}
              </div>

              <div className="flex items-center justify-between mt-1.5 gap-1">
                <span className="font-mono text-[10px] text-[#7E8591] tabular-nums">{noteCount} нот</span>
                <div className="flex items-center gap-0.5">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleVisible(track.id);
                    }}
                    className={`p-1 rounded transition-colors ${
                      track.visible ? 'text-[#E7E9ED] hover:bg-[#32363D]' : 'text-[#5C626D] hover:text-[#A8AFB9]'
                    }`}
                    title={track.visible ? 'Приховати ноти на полотні' : 'Показати ноти як орієнтир'}
                    aria-pressed={track.visible}
                  >
                    {track.visible ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleMuted(track.id);
                    }}
                    className={`w-5 h-5 text-[10px] font-mono rounded font-semibold transition-colors ${
                      track.muted ? 'bg-[#6E342D] text-[#FFD1CB]' : 'text-[#8C939E] hover:bg-[#32363D] hover:text-white'
                    }`}
                    title="Вимкнути звук доріжки (Mute)"
                    aria-pressed={track.muted}
                  >
                    M
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleSolo(track.id);
                    }}
                    className={`w-5 h-5 text-[10px] font-mono rounded font-semibold transition-colors ${
                      track.solo ? 'bg-[#7A5D24] text-[#FFE8B0]' : 'text-[#8C939E] hover:bg-[#32363D] hover:text-white'
                    }`}
                    title="Соло доріжки (Solo)"
                    aria-pressed={track.solo}
                  >
                    S
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSetReference(track.id);
                    }}
                    className={`px-1 h-5 text-[9px] font-mono rounded font-semibold transition-colors flex items-center gap-0.5 ${
                      track.isReference
                        ? 'bg-[#2C4759] text-[#8CD0FF]'
                        : 'text-[#8C939E] hover:bg-[#32363D] hover:text-white'
                    }`}
                    title="Зробити референсом для квантизації"
                    aria-pressed={track.isReference}
                  >
                    <Anchor className="w-2.5 h-2.5" />
                    Ref
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      <div className="p-2 border-t border-[#14161A] flex flex-col gap-1.5 bg-[#191C20]">
        {refTrack && (
          <button
            type="button"
            onClick={onQuantizeToRef}
            className="w-full py-1.5 px-2 bg-[#233847] hover:bg-[#2B4659] border border-[#3B627E] text-[#CBE8FF] rounded text-[11px] font-medium transition-colors truncate"
            title={`Підрівняти старт нот під ${refTrack.project.name}`}
          >
            Квантизувати за Ref
          </button>
        )}
        <button
          type="button"
          onClick={onAddAudioTrack}
          className="w-full py-1.5 px-2 bg-[#2A2D33] hover:bg-[#363B43] border border-[#3E434D] text-[#E7E9ED] rounded text-[11px] font-medium flex items-center justify-center gap-1 transition-colors"
        >
          <Plus className="w-3 h-3" />
          Додати аудіо-доріжку
        </button>
        <button
          type="button"
          onClick={onAddDemoTrack}
          className="w-full py-1 px-2 bg-[#1B1E22] hover:bg-[#262A30] border border-[#30353D] text-[#A8AFB9] hover:text-white rounded text-[10px] transition-colors"
        >
          + Демо-партія для тесту
        </button>
      </div>
    </aside>
  );
};
