import React, { useEffect, useState } from 'react';
import { Download, FileAudio, FileJson, FileMusic, Package, X } from 'lucide-react';
import type { ProjectState } from '../types/melodyne';

interface ExportModalProps {
  project: ProjectState;
  onClose: () => void;
  onExportWav: (bitDepth: 16 | 24, sampleRate: number, includeOriginal: boolean) => Promise<void>;
  onExportMidi: () => void;
  onExportProject: () => void;
  onExportVst3Source: () => void;
}

export const ExportModal: React.FC<ExportModalProps> = ({
  project,
  onClose,
  onExportWav,
  onExportMidi,
  onExportProject,
  onExportVst3Source,
}) => {
  const [format, setFormat] = useState<'wav' | 'midi' | 'project' | 'vst3'>('wav');
  const [bitDepth, setBitDepth] = useState<16 | 24>(24);
  const [sampleRate, setSampleRate] = useState<number>(project.sampleRate === 44100 ? 44100 : 48000);
  const [includeOriginal, setIncludeOriginal] = useState(false);
  const [busy, setBusy] = useState(false);

  const activeCount = project.notes.filter((n) => !n.isGhost && !n.muted).length;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const handleConfirm = async () => {
    if (format === 'midi') {
      onExportMidi();
      onClose();
      return;
    }
    if (format === 'project') {
      onExportProject();
      onClose();
      return;
    }
    if (format === 'vst3') {
      onExportVst3Source();
      onClose();
      return;
    }
    setBusy(true);
    try {
      await onExportWav(bitDepth, sampleRate, includeOriginal);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Експорт сесії та плагіна"
        className="w-full max-w-lg bg-[#23262B] border border-[#3B4048] rounded-md shadow-2xl text-[#E7E9ED] overflow-hidden"
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-[#14161A] bg-[#1D2024]">
          <h2 className="text-sm font-semibold">Експорт сесії та плагіна</h2>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="text-[#8C939E] hover:text-white p-1 rounded transition-colors"
            aria-label="Закрити"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 flex flex-col gap-4">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <button
              type="button"
              onClick={() => setFormat('wav')}
              className={`flex flex-col items-center gap-1.5 p-2.5 rounded border text-xs font-medium transition-colors whitespace-nowrap ${
                format === 'wav'
                  ? 'bg-[#312824] border-[#E26D28] text-white'
                  : 'bg-[#1B1E22] border-[#353941] text-[#B4BAC4] hover:text-white'
              }`}
            >
              <FileAudio className="w-4 h-4" />
              <span>WAV аудіо</span>
            </button>
            <button
              type="button"
              onClick={() => setFormat('midi')}
              className={`flex flex-col items-center gap-1.5 p-2.5 rounded border text-xs font-medium transition-colors whitespace-nowrap ${
                format === 'midi'
                  ? 'bg-[#312824] border-[#E26D28] text-white'
                  : 'bg-[#1B1E22] border-[#353941] text-[#B4BAC4] hover:text-white'
              }`}
            >
              <FileMusic className="w-4 h-4" />
              <span>MIDI (.mid)</span>
            </button>
            <button
              type="button"
              onClick={() => setFormat('project')}
              className={`flex flex-col items-center gap-1.5 p-2.5 rounded border text-xs font-medium transition-colors whitespace-nowrap ${
                format === 'project'
                  ? 'bg-[#312824] border-[#E26D28] text-white'
                  : 'bg-[#1B1E22] border-[#353941] text-[#B4BAC4] hover:text-white'
              }`}
            >
              <FileJson className="w-4 h-4" />
              <span>Проєкт</span>
            </button>
            <button
              type="button"
              onClick={() => setFormat('vst3')}
              className={`flex flex-col items-center gap-1.5 p-2.5 rounded border text-xs font-medium transition-colors whitespace-nowrap ${
                format === 'vst3'
                  ? 'bg-[#312824] border-[#E26D28] text-white'
                  : 'bg-[#1B1E22] border-[#353941] text-[#B4BAC4] hover:text-white'
              }`}
            >
              <Package className="w-4 h-4" />
              <span>VST3 / ARA</span>
            </button>
          </div>

          {format === 'wav' && (
            <div className="flex flex-col gap-3 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <label className="flex flex-col gap-1">
                  <span className="text-[#9EA5B0]">Розрядність</span>
                  <select
                    value={bitDepth}
                    onChange={(e) => setBitDepth(Number(e.target.value) as 16 | 24)}
                    className="bg-[#15171A] border border-[#353941] rounded px-2 py-1.5 text-xs text-[#E7E9ED]"
                  >
                    <option value={16}>16-bit PCM</option>
                    <option value={24}>24-bit PCM (студійний)</option>
                  </select>
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-[#9EA5B0]">Частота дискретизації</span>
                  <select
                    value={sampleRate}
                    onChange={(e) => setSampleRate(Number(e.target.value))}
                    className="bg-[#15171A] border border-[#353941] rounded px-2 py-1.5 text-xs font-mono text-[#E7E9ED]"
                  >
                    <option value={44100}>44 100 Hz</option>
                    <option value={48000}>48 000 Hz</option>
                  </select>
                </label>
              </div>
              <label className="flex items-center gap-2 text-[#C8CDD6] cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeOriginal}
                  onChange={(e) => setIncludeOriginal(e.target.checked)}
                  className="accent-[#E26D28]"
                />
                <span>Експортувати без правок (оригінал A/B)</span>
              </label>
            </div>
          )}

          {format === 'midi' && (
            <p className="text-xs text-[#B4BAC4] leading-relaxed">
              Збереже <span className="font-mono text-white">{activeCount}</span> активних нот у стандартний MIDI-файл (480 PPQ) з темпом{' '}
              <span className="font-mono text-white">{project.bpm} BPM</span> та розміром{' '}
              <span className="font-mono text-white">
                {project.timeSigNum}/{project.timeSigDen}
              </span>
              , готовий для імпорту в будь-яку DAW.
            </p>
          )}

          {format === 'project' && (
            <p className="text-xs text-[#B4BAC4] leading-relaxed">
              Збереже повний стан сесії з усіма нотами DNA, кривими висоти, сибілянтами, акордовим треком та налаштуваннями обертонів у файл{' '}
              <span className="font-mono text-white">.melodyne.json</span>.
            </p>
          )}

          {format === 'vst3' && (
            <div className="flex flex-col gap-2 text-xs text-[#B4BAC4] leading-relaxed">
              <p>
                Завантажує повний C++-проєкт <span className="text-white font-medium">JUCE 8 + ARA2 + WebView2</span> для збірки нативного плагіна{' '}
                <span className="font-mono text-white">New_Melodyne.vst3</span> (виробник{' '}
                <span className="text-[#F28A46] font-medium">BravoUA</span>) і{' '}
                <span className="font-mono text-white">Standalone (.exe)</span> під Windows (REAPER), включно з{' '}
                <span className="font-mono text-white">build-windows.bat</span>, GitHub Actions workflow та інструкцією.
              </p>
              <p className="text-[11px] text-[#9EA5B0]">
                Готовий <span className="font-mono">.vst3</span> компілюється на Windows через Visual Studio 2022 + CMake або автоматично через GitHub Actions після експорту повного проєкту (папка{' '}
                <span className="font-mono">plugin-vst3-ara/</span> вже додана в корінь репозиторію).
              </p>
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#14161A]">
            <button
              type="button"
              disabled={busy}
              onClick={onClose}
              className="px-3.5 py-1.5 text-xs font-medium text-[#B4BAC4] hover:text-white rounded"
            >
              Скасувати
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={handleConfirm}
              className="px-4 py-1.5 text-xs font-medium bg-[#E26D28] hover:bg-[#EB7B36] disabled:opacity-60 text-white rounded flex items-center gap-1.5 transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{busy ? 'Рендеринг…' : format === 'vst3' ? 'Завантажити ZIP' : 'Завантажити'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
