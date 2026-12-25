import type { AlgorithmType, InstrumentProfile, ProjectState } from '../types/melodyne';
import { type AnalysisResult, analyzeMonoPcm } from './analyzer';
import { type PcmAudioLike, renderMixRangeRaw } from './dspPitchShift';
import { encodePcmChannelsToWavBuffer } from './exporters';

export type DspWorkerRequest =
  | {
      type: 'setSource';
      sourceId: number;
      sampleRate: number;
      length: number;
      channels: Float32Array[];
    }
  | {
      type: 'clearSource';
    }
  | {
      type: 'analyze';
      id: number;
      mono: Float32Array;
      side?: Float32Array;
      sampleRate: number;
      algorithm: AlgorithmType | 'auto';
      referenceHz: number;
      instrumentProfile?: InstrumentProfile;
    }
  | {
      type: 'renderRange';
      id: number;
      sourceId: number;
      project: ProjectState;
      bitDepth: 16 | 24;
      bypass: boolean;
      rangeStartSec?: number;
      rangeEndSec?: number;
      rawPcm?: boolean;
    };

export type DspWorkerResponse =
  | {
      type: 'progress';
      id: number;
      value: number;
    }
  | {
      type: 'analyzeDone';
      id: number;
      result: AnalysisResult;
    }
  | {
      type: 'renderDone';
      id: number;
      wavBuffer: ArrayBuffer;
      startSec: number;
    }
  | {
      type: 'renderPcmDone';
      id: number;
      channels: Float32Array[];
      sampleRate: number;
      startSec: number;
    }
  | {
      type: 'error';
      id: number;
      message: string;
    };

interface WorkerScope {
  onmessage: ((ev: MessageEvent<DspWorkerRequest>) => void) | null;
  postMessage: (msg: DspWorkerResponse, transfer?: Transferable[]) => void;
}

const workerSelf = globalThis as unknown as WorkerScope;

let storedSourceId = 0;
let storedSource: PcmAudioLike | null = null;

workerSelf.onmessage = async (ev: MessageEvent<DspWorkerRequest>) => {
  const msg = ev.data;
  if (msg.type === 'setSource') {
    storedSourceId = msg.sourceId;
    const chs = msg.channels;
    storedSource = {
      sampleRate: msg.sampleRate,
      length: msg.length,
      numberOfChannels: chs.length,
      getChannelData: (c: number) => chs[c] ?? chs[0],
    };
    return;
  }

  if (msg.type === 'clearSource') {
    storedSourceId = 0;
    storedSource = null;
    return;
  }

  if (msg.type === 'analyze') {
    try {
      let lastReported = -1;
      const result = await analyzeMonoPcm(
        msg.mono,
        msg.sampleRate,
        msg.algorithm,
        msg.referenceHz,
        (value) => {
          if (value - lastReported >= 0.02 || value >= 0.99) {
            lastReported = value;
            workerSelf.postMessage({ type: 'progress', id: msg.id, value });
          }
        },
        msg.instrumentProfile ?? 'auto',
        msg.side
      );
      workerSelf.postMessage({ type: 'analyzeDone', id: msg.id, result });
    } catch (err) {
      workerSelf.postMessage({
        type: 'error',
        id: msg.id,
        message: err instanceof Error ? err.message : 'Analysis failed in worker',
      });
    }
    return;
  }

  if (msg.type === 'renderRange') {
    try {
      if (!storedSource || storedSourceId !== msg.sourceId) {
        throw new Error('Source PCM unavailable in worker');
      }
      let lastReported = -1;
      const rendered = renderMixRangeRaw(
        storedSource,
        msg.project,
        msg.bypass,
        msg.rangeStartSec,
        msg.rangeEndSec,
        (value) => {
          if (value - lastReported >= 0.02 || value >= 0.99) {
            lastReported = value;
            workerSelf.postMessage({ type: 'progress', id: msg.id, value });
          }
        }
      );
      if (msg.rawPcm) {
        const transfer: Transferable[] = rendered.channels.map((ch) => ch.buffer);
        workerSelf.postMessage(
          {
            type: 'renderPcmDone',
            id: msg.id,
            channels: rendered.channels,
            sampleRate: rendered.sampleRate,
            startSec: rendered.startSec,
          },
          transfer
        );
      } else {
        const wavBuffer = encodePcmChannelsToWavBuffer(rendered.channels, rendered.sampleRate, msg.bitDepth);
        workerSelf.postMessage({ type: 'renderDone', id: msg.id, wavBuffer, startSec: rendered.startSec }, [wavBuffer]);
      }
    } catch (err) {
      workerSelf.postMessage({
        type: 'error',
        id: msg.id,
        message: err instanceof Error ? err.message : 'Render failed in worker',
      });
    }
  }
};
