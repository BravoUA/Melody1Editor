import type { AlgorithmType, InstrumentProfile, ProjectState } from '../types/melodyne';
import { type AnalysisResult, analyzeAudioBuffer, MAX_ANALYSIS_SEC } from './analyzer';
import { renderMixRangeRaw } from './dspPitchShift';
import type { DspWorkerRequest, DspWorkerResponse } from './dspWorker';
import { encodePcmChannelsToWavBuffer } from './exporters';

interface PendingJob {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  onProgress?: (value: number) => void;
}

function extractMonoCopy(buffer: AudioBuffer): Float32Array {
  const maxSamples = Math.min(buffer.length, Math.floor(buffer.sampleRate * MAX_ANALYSIS_SEC));
  const out = new Float32Array(maxSamples);
  const chCount = buffer.numberOfChannels;
  if (chCount === 1) {
    out.set(buffer.getChannelData(0).subarray(0, maxSamples));
    return out;
  }
  const inv = 1 / chCount;
  for (let c = 0; c < chCount; c++) {
    const src = buffer.getChannelData(c);
    for (let i = 0; i < maxSamples; i++) {
      out[i] += src[i] * inv;
    }
  }
  return out;
}

function extractSideCopy(buffer: AudioBuffer): Float32Array | undefined {
  if (buffer.numberOfChannels < 2) return undefined;
  const maxSamples = Math.min(buffer.length, Math.floor(buffer.sampleRate * MAX_ANALYSIS_SEC));
  const L = buffer.getChannelData(0);
  const R = buffer.getChannelData(1);
  const side = new Float32Array(maxSamples);
  let energy = 0;
  const step = Math.max(1, Math.floor(maxSamples / 8192));
  for (let i = 0; i < maxSamples; i++) {
    const s = (L[i] - R[i]) * 0.5;
    side[i] = s;
    if (i % step === 0) energy += s * s;
  }
  return energy > 1e-4 ? side : undefined;
}

/**
 * Lazy Web Worker wrapper for heavy DSP analysis and WAV rendering,
 * with transparent main-thread fallback if a host WebView restricts module workers.
 */
class DspWorkerClient {
  private worker: Worker | null = null;
  private workerDisabled = false;
  private nextId = 1;
  private jobs = new Map<number, PendingJob>();

  private currentBuffer: AudioBuffer | null = null;
  private sourceId = 0;
  private syncedSourceId = 0;

  private activeRenderToken = 0;

  private ensureWorker(): Worker | null {
    if (this.workerDisabled || typeof Worker === 'undefined') return null;
    if (this.worker) return this.worker;
    try {
      const w = new Worker(new URL('./dspWorker.ts', import.meta.url), { type: 'module' });
      w.onmessage = (ev: MessageEvent<DspWorkerResponse>) => {
        const msg = ev.data;
        const job = this.jobs.get(msg.id);
        if (!job) return;
        if (msg.type === 'progress') {
          job.onProgress?.(msg.value);
          return;
        }
        this.jobs.delete(msg.id);
        if (msg.type === 'analyzeDone') {
          job.resolve(msg.result);
        } else if (msg.type === 'renderDone') {
          job.resolve({ wavBuffer: msg.wavBuffer, startSec: msg.startSec });
        } else if (msg.type === 'renderPcmDone') {
          job.resolve({ channels: msg.channels, sampleRate: msg.sampleRate, startSec: msg.startSec });
        } else {
          job.reject(new Error(msg.message));
        }
      };
      w.onerror = () => {
        this.disableWorker('Worker runtime error');
      };
      w.onmessageerror = () => {
        this.disableWorker('Worker serialization error');
      };
      this.worker = w;
      this.syncedSourceId = 0;
      return w;
    } catch {
      this.workerDisabled = true;
      return null;
    }
  }

  private disableWorker(reason: string): void {
    this.workerDisabled = true;
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        /* ignore */
      }
      this.worker = null;
    }
    this.syncedSourceId = 0;
    for (const [, job] of this.jobs) {
      job.reject(new Error(reason));
    }
    this.jobs.clear();
  }

  private syncSourceToWorker(worker: Worker): void {
    if (this.syncedSourceId === this.sourceId) return;
    if (!this.currentBuffer) {
      worker.postMessage({ type: 'clearSource' } satisfies DspWorkerRequest);
      this.syncedSourceId = this.sourceId;
      return;
    }
    const buf = this.currentBuffer;
    const numCh = Math.min(2, buf.numberOfChannels);
    const channels: Float32Array[] = [];
    const transfer: Transferable[] = [];
    for (let c = 0; c < numCh; c++) {
      const copy = buf.getChannelData(c).slice();
      channels.push(copy);
      transfer.push(copy.buffer);
    }
    const msg: DspWorkerRequest = {
      type: 'setSource',
      sourceId: this.sourceId,
      sampleRate: buf.sampleRate,
      length: buf.length,
      channels,
    };
    worker.postMessage(msg, transfer);
    this.syncedSourceId = this.sourceId;
  }

  public setSource(buffer: AudioBuffer | null): void {
    if (this.currentBuffer === buffer) return;
    this.currentBuffer = buffer;
    this.sourceId += 1;
    if (this.worker && !buffer) {
      this.worker.postMessage({ type: 'clearSource' } satisfies DspWorkerRequest);
      this.syncedSourceId = this.sourceId;
    }
  }

  public async analyze(
    buffer: AudioBuffer,
    algorithm: AlgorithmType | 'auto',
    referenceHz = 440,
    onProgress?: (progress: number) => void,
    instrumentProfile: InstrumentProfile = 'auto'
  ): Promise<AnalysisResult> {
    const worker = this.ensureWorker();
    if (worker) {
      try {
        const mono = extractMonoCopy(buffer);
        const side = extractSideCopy(buffer);
        const id = this.nextId++;
        return await new Promise<AnalysisResult>((resolve, reject) => {
          this.jobs.set(id, {
            resolve: resolve as (v: unknown) => void,
            reject,
            onProgress,
          });
          const msg: DspWorkerRequest = {
            type: 'analyze',
            id,
            mono,
            side,
            sampleRate: buffer.sampleRate,
            algorithm,
            referenceHz,
            instrumentProfile,
          };
          const transfer: Transferable[] = [mono.buffer];
          if (side) transfer.push(side.buffer);
          worker.postMessage(msg, transfer);
        });
      } catch {
        // Fall through to safe main-thread analysis
      }
    }
    return await analyzeAudioBuffer(buffer, algorithm, referenceHz, onProgress, instrumentProfile);
  }

  public async renderRange(
    original: AudioBuffer,
    project: ProjectState,
    bitDepth: 16 | 24,
    bypass: boolean,
    rangeStartSec?: number,
    rangeEndSec?: number,
    onProgress?: (progress: number) => void
  ): Promise<{ wavBuffer: ArrayBuffer; startSec: number }> {
    const token = ++this.activeRenderToken;
    this.setSource(original);
    const worker = this.ensureWorker();
    if (worker) {
      try {
        this.syncSourceToWorker(worker);
        const id = this.nextId++;
        const sourceId = this.sourceId;
        return await new Promise<{ wavBuffer: ArrayBuffer; startSec: number }>((resolve, reject) => {
          let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
          const resetWatchdog = () => {
            if (timer !== undefined) globalThis.clearTimeout(timer);
            timer = globalThis.setTimeout(() => {
              if (this.jobs.delete(id)) {
                this.disableWorker('Worker render timeout');
                reject(new Error('Worker render timeout'));
              }
            }, 15000);
          };
          resetWatchdog();
          this.jobs.set(id, {
            onProgress: (value: number) => {
              resetWatchdog();
              if (token === this.activeRenderToken) {
                onProgress?.(value);
              }
            },
            resolve: (v: unknown) => {
              if (timer !== undefined) globalThis.clearTimeout(timer);
              resolve(v as { wavBuffer: ArrayBuffer; startSec: number });
            },
            reject: (err: Error) => {
              if (timer !== undefined) globalThis.clearTimeout(timer);
              reject(err);
            },
          });
          const msg: DspWorkerRequest = {
            type: 'renderRange',
            id,
            sourceId,
            project,
            bitDepth,
            bypass,
            rangeStartSec,
            rangeEndSec,
            rawPcm: false,
          };
          worker.postMessage(msg);
        });
      } catch {
        // Fall through to safe main-thread render
      }
    }
    const rendered = renderMixRangeRaw(original, project, bypass, rangeStartSec, rangeEndSec, (value) => {
      if (token === this.activeRenderToken) onProgress?.(value);
    });
    const wavBuffer = encodePcmChannelsToWavBuffer(rendered.channels, rendered.sampleRate, bitDepth);
    return { wavBuffer, startSec: rendered.startSec };
  }

  public async renderRangePcm(
    original: AudioBuffer,
    project: ProjectState,
    bypass: boolean,
    rangeStartSec?: number,
    rangeEndSec?: number,
    onProgress?: (progress: number) => void
  ): Promise<{ channels: Float32Array[]; sampleRate: number; startSec: number }> {
    const token = ++this.activeRenderToken;
    this.setSource(original);
    const worker = this.ensureWorker();
    if (worker) {
      try {
        this.syncSourceToWorker(worker);
        const id = this.nextId++;
        const sourceId = this.sourceId;
        return await new Promise<{ channels: Float32Array[]; sampleRate: number; startSec: number }>((resolve, reject) => {
          let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
          const resetWatchdog = () => {
            if (timer !== undefined) globalThis.clearTimeout(timer);
            timer = globalThis.setTimeout(() => {
              if (this.jobs.delete(id)) {
                this.disableWorker('Worker render timeout');
                reject(new Error('Worker render timeout'));
              }
            }, 15000);
          };
          resetWatchdog();
          this.jobs.set(id, {
            onProgress: (value: number) => {
              resetWatchdog();
              if (token === this.activeRenderToken) {
                onProgress?.(value);
              }
            },
            resolve: (v: unknown) => {
              if (timer !== undefined) globalThis.clearTimeout(timer);
              resolve(v as { channels: Float32Array[]; sampleRate: number; startSec: number });
            },
            reject: (err: Error) => {
              if (timer !== undefined) globalThis.clearTimeout(timer);
              reject(err);
            },
          });
          const msg: DspWorkerRequest = {
            type: 'renderRange',
            id,
            sourceId,
            project,
            bitDepth: 24,
            bypass,
            rangeStartSec,
            rangeEndSec,
            rawPcm: true,
          };
          worker.postMessage(msg);
        });
      } catch {
        // Fall through to safe main-thread render
      }
    }
    return renderMixRangeRaw(original, project, bypass, rangeStartSec, rangeEndSec, (value) => {
      if (token === this.activeRenderToken) onProgress?.(value);
    });
  }
}

export const dspWorkerClient = new DspWorkerClient();

/**
 * Computes fast normalized peak envelope bins [0..1] for rendering the minimap background waveform.
 */
export function computeMinimapPeaks(buffer: AudioBuffer, numBins = 960): Float32Array {
  const bins = Math.max(64, Math.floor(numBins));
  const peaks = new Float32Array(bins);
  const len = buffer.length;
  if (len === 0) return peaks;

  const numCh = Math.min(2, buffer.numberOfChannels);
  const channels: Float32Array[] = [];
  for (let c = 0; c < numCh; c++) channels.push(buffer.getChannelData(c));

  const samplesPerBin = len / bins;
  const stride = Math.max(1, Math.floor(samplesPerBin / 64));
  let globalPeak = 0;

  for (let b = 0; b < bins; b++) {
    const start = Math.floor(b * samplesPerBin);
    const end = Math.min(len, Math.max(start + 1, Math.floor((b + 1) * samplesPerBin)));
    let pk = 0;
    for (let i = start; i < end; i += stride) {
      let s = 0;
      for (let c = 0; c < numCh; c++) {
        const a = Math.abs(channels[c][i]);
        if (a > s) s = a;
      }
      if (s > pk) pk = s;
    }
    peaks[b] = pk;
    if (pk > globalPeak) globalPeak = pk;
  }

  const inv = 1 / Math.max(0.05, globalPeak);
  for (let b = 0; b < bins; b++) {
    peaks[b] = Math.min(1, peaks[b] * inv);
  }
  return peaks;
}
