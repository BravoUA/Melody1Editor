/**
 * Bi-directional bridge between the React Melodyne editor and the native
 * JUCE 8 WebView2 VST3/ARA2 plugin.
 *
 * Uses path-encoded `withResourceProvider` endpoints for state polling,
 * commands, and raw binary WAV streaming (avoiding oversized base64 IPC
 * payloads and query-string stripping), plus chunked `postMessage` events
 * for returning rendered WAV + project JSON back to the DAW.
 */

export interface HostStateSnapshot {
  isAraBound: boolean;
  araSignature: string;
  araName: string;
  araSampleRate: number;
  araDurationSec: number;
  transferArmed: boolean;
  transferRecording: boolean;
  transferSec: number;
  transferRevision: string;
  hasTransfer: boolean;
  hasSavedProject: boolean;
  savedProjectJson?: string;
  playing: boolean;
  timeSec: number;
  bpm: number;
  activeOffsetSec: number;
  commitSeq: string;
  commitOk: boolean;
}

export type HostCommand =
  | 'startTransfer'
  | 'stopTransfer'
  | 'cancelTransfer'
  | 'refreshAra'
  | 'setBypass/1'
  | 'setBypass/0';

interface JuceBackend {
  addEventListener: (eventId: string, fn: (payload: unknown) => void) => [string, number];
  removeEventListener: (token: [string, number]) => void;
  emitEvent: (eventId: string, payload: unknown) => void;
}

declare global {
  interface Window {
    __MELODYNE_JUCE_HOST__?: boolean;
    __JUCE__?: {
      backend?: JuceBackend;
      postMessage?: (message: string) => void;
    };
    chrome?: {
      webview?: {
        postMessage?: (message: string) => void;
      };
    };
  }
}

let requestCounter = 0;
function nextNonce(): string {
  requestCounter += 1;
  return `${requestCounter}_${Date.now()}`;
}

export function isJuceHost(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(
    window.__MELODYNE_JUCE_HOST__ ||
      window.__JUCE__?.backend ||
      typeof window.__JUCE__?.postMessage === 'function'
  );
}

export function hasPotentialWebViewHost(): boolean {
  if (typeof window === 'undefined') return false;
  return isJuceHost() || typeof window.chrome?.webview?.postMessage === 'function';
}

export function emitToJuce(eventId: string, payload: unknown): boolean {
  if (window.__JUCE__?.backend?.emitEvent) {
    window.__JUCE__.backend.emitEvent(eventId, payload);
    return true;
  }
  const serialized = JSON.stringify({ eventId, payload });
  if (typeof window.__JUCE__?.postMessage === 'function') {
    window.__JUCE__.postMessage(serialized);
    return true;
  }
  if (typeof window.chrome?.webview?.postMessage === 'function') {
    window.chrome.webview.postMessage(serialized);
    return true;
  }
  return false;
}

export async function fetchHostState(includeProject = false): Promise<HostStateSnapshot | null> {
  try {
    const endpoint = includeProject ? 'state-full' : 'state';
    const res = await fetch(`/__melodyne/${endpoint}/${nextNonce()}`, { cache: 'no-store' });
    if (!res.ok) return null;
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('application/json')) return null;
    return (await res.json()) as HostStateSnapshot;
  } catch {
    return null;
  }
}

export async function fetchHostAudio(kind: 'ara' | 'transfer', rev: string): Promise<ArrayBuffer> {
  const safeRev = encodeURIComponent(rev || '0');
  const res = await fetch(`/__melodyne/audio/${kind}/${safeRev}_${nextNonce()}`, { cache: 'no-store' });
  if (!res.ok) {
    throw new Error(`Host audio unavailable (${res.status})`);
  }
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('text/html')) {
    throw new Error('Host returned HTML fallback instead of WAV');
  }
  return await res.arrayBuffer();
}

export async function sendHostCommand(command: HostCommand): Promise<boolean> {
  try {
    const res = await fetch(`/__melodyne/cmd/${command}/${nextNonce()}`, { cache: 'no-store' });
    if (res.ok) {
      const ct = res.headers.get('content-type') || '';
      if (ct.includes('application/json')) return true;
    }
  } catch {
    /* fall through to event emit */
  }
  if (command === 'setBypass/1') return emitToJuce('setBypass', { bypass: true });
  if (command === 'setBypass/0') return emitToJuce('setBypass', { bypass: false });
  if (command === 'startTransfer' || command === 'stopTransfer' || command === 'cancelTransfer') {
    return emitToJuce(command, {});
  }
  return false;
}

export function sendJuceBypass(bypass: boolean): void {
  if (!isJuceHost()) return;
  void sendHostCommand(bypass ? 'setBypass/1' : 'setBypass/0');
}

function uint8ToBase64(bytes: Uint8Array): string {
  const sliceSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += sliceSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + sliceSize));
  }
  return btoa(binary);
}

function yieldTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Streams a rendered WAV Blob and Melodyne project JSON back to JUCE in
 * padding-free base64 chunks (240 KiB raw, divisible by 3) so 5–10 minute
 * stereo tracks transfer reliably without hitting WebView2 IPC limits.
 */
export async function sendJuceRenderedAudioChunked(
  wavBlob: Blob,
  projectJson: string,
  onProgress?: (progress: number) => void
): Promise<boolean> {
  const before = await fetchHostState(false);
  const startSeq = before?.commitSeq ?? '0';

  if (!emitToJuce('commitBegin', {})) {
    return false;
  }

  onProgress?.(0.05);
  const wavBytes = new Uint8Array(await wavBlob.arrayBuffer());
  const WAV_CHUNK = 240 * 1024; // multiple of 3 -> no '=' padding between chunks
  const totalWavChunks = Math.max(1, Math.ceil(wavBytes.length / WAV_CHUNK));

  for (let i = 0, offset = 0; offset < wavBytes.length; i += 1, offset += WAV_CHUNK) {
    const chunk = wavBytes.subarray(offset, Math.min(wavBytes.length, offset + WAV_CHUNK));
    emitToJuce('commitChunk', { wav: uint8ToBase64(chunk) });
    if ((i & 3) === 3) {
      onProgress?.(0.05 + 0.77 * ((i + 1) / totalWavChunks));
      await yieldTick();
    }
  }
  onProgress?.(0.82);

  const JSON_CHUNK = 128 * 1024;
  const totalJsonChunks = Math.max(1, Math.ceil(projectJson.length / JSON_CHUNK));
  for (let i = 0, offset = 0; offset < projectJson.length; i += 1, offset += JSON_CHUNK) {
    emitToJuce('commitChunk', { json: projectJson.slice(offset, offset + JSON_CHUNK) });
    if ((i & 3) === 3) {
      onProgress?.(0.82 + 0.08 * ((i + 1) / totalJsonChunks));
      await yieldTick();
    }
  }
  onProgress?.(0.92);

  // Listen for immediate commitAck if backend helper is present, while polling commitSeq as primary
  let ackResolved: boolean | null = null;
  let token: [string, number] | null = null;
  const backend = window.__JUCE__?.backend;
  if (backend?.addEventListener) {
    token = backend.addEventListener('commitAck', (p) => {
      ackResolved = Boolean((p as { ok?: boolean })?.ok);
    });
  }

  emitToJuce('commitEnd', {});

  try {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (ackResolved !== null) {
        onProgress?.(1);
        return ackResolved;
      }
      await new Promise((r) => setTimeout(r, 150));
      const cur = await fetchHostState(false);
      if (cur && cur.commitSeq !== startSeq) {
        onProgress?.(1);
        return cur.commitOk;
      }
    }
    return false;
  } finally {
    if (token && backend?.removeEventListener) {
      backend.removeEventListener(token);
    }
  }
}
