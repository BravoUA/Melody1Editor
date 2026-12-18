/**
 * Bi-directional bridge between the React Melodyne editor and the native
 * JUCE 8 WebView2/WKWebView VST3/ARA2/AUv3 plugin.
 *
 * Uses path-encoded `withResourceProvider` endpoints for state polling,
 * commands, and raw binary WAV streaming, plus either fast chunked
 * `postMessage` events or a guaranteed URL-safe base64 `fetch` upload
 * fallback for returning rendered full/partial WAV + project JSON to the DAW.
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
  hasEditedAudio?: boolean;
  savedProjectJson?: string;
  playing: boolean;
  timeSec: number;
  bpm: number;
  activeOffsetSec: number;
  commitSeq: string;
  commitPingSeq?: string;
  commitOk: boolean;
  commitError?: string;
  bypassed?: boolean;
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
    webkit?: {
      messageHandlers?: {
        juce?: {
          postMessage?: (message: string) => void;
        };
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
  return (
    isJuceHost() ||
    typeof window.chrome?.webview?.postMessage === 'function' ||
    typeof window.webkit?.messageHandlers?.juce?.postMessage === 'function'
  );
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
  if (typeof window.webkit?.messageHandlers?.juce?.postMessage === 'function') {
    window.webkit.messageHandlers.juce.postMessage(serialized);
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

export function toBase64Url(bytes: Uint8Array): string {
  return uint8ToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function yieldTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

let postMessageSupported: boolean | null = null;

async function probePostMessage(before: HostStateSnapshot | null): Promise<boolean> {
  if (postMessageSupported !== null) return postMessageSupported;
  const beforePing = before?.commitPingSeq ?? '0';
  if (!emitToJuce('commitPing', {})) {
    postMessageSupported = false;
    return false;
  }
  const deadline = Date.now() + 220;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 35));
    const cur = await fetchHostState(false);
    if (cur && (cur.commitPingSeq ?? '0') !== beforePing) {
      postMessageSupported = true;
      return true;
    }
  }
  postMessageSupported = false;
  return false;
}

async function fetchJsonOk(url: string): Promise<{ ok: boolean; err?: string }> {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) return { ok: false, err: `http_${res.status}` };
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('application/json')) return { ok: false, err: 'non_json' };
  const data = (await res.json()) as { ok?: boolean; err?: string };
  return { ok: Boolean(data.ok), err: data.err || undefined };
}

async function sendViaFetchFallback(
  wavBytes: Uint8Array,
  projectJson: string,
  mode: 'full' | 'patch',
  patchStartSec: number,
  onProgress?: (progress: number) => void
): Promise<{ ok: boolean; error?: string }> {
  const offsetMs = Math.max(0, patchStartSec * 1000).toFixed(4);
  const beginRes = await fetchJsonOk(`/__melodyne/up/begin/${mode}/${offsetMs}/${nextNonce()}`);
  if (!beginRes.ok) {
    return { ok: false, error: beginRes.err || 'begin_failed' };
  }

  onProgress?.(0.05);
  // 6144 raw bytes (divisible by 3) -> 8192 URL-safe base64 chars, safe under WebView2/WKWebView URL limits
  const RAW_CHUNK = 6144;
  const totalWavChunks = Math.max(1, Math.ceil(wavBytes.length / RAW_CHUNK));

  for (let i = 0, offset = 0; offset < wavBytes.length; i += 1, offset += RAW_CHUNK) {
    const chunk = wavBytes.subarray(offset, Math.min(wavBytes.length, offset + RAW_CHUNK));
    const r = await fetchJsonOk(`/__melodyne/up/wav/${toBase64Url(chunk)}/${nextNonce()}`);
    if (!r.ok) {
      return { ok: false, error: r.err || 'wav_chunk_failed' };
    }
    if ((i & 15) === 15) {
      onProgress?.(0.05 + 0.77 * ((i + 1) / totalWavChunks));
      await yieldTick();
    }
  }
  onProgress?.(0.82);

  if (projectJson.length > 0) {
    const jsonBytes = new TextEncoder().encode(projectJson);
    const totalJsonChunks = Math.max(1, Math.ceil(jsonBytes.length / RAW_CHUNK));
    for (let i = 0, offset = 0; offset < jsonBytes.length; i += 1, offset += RAW_CHUNK) {
      const chunk = jsonBytes.subarray(offset, Math.min(jsonBytes.length, offset + RAW_CHUNK));
      const r = await fetchJsonOk(`/__melodyne/up/json/${toBase64Url(chunk)}/${nextNonce()}`);
      if (!r.ok) {
        return { ok: false, error: r.err || 'json_chunk_failed' };
      }
      if ((i & 15) === 15) {
        onProgress?.(0.82 + 0.1 * ((i + 1) / totalJsonChunks));
        await yieldTick();
      }
    }
  }
  onProgress?.(0.94);

  const endRes = await fetchJsonOk(`/__melodyne/up/end/${nextNonce()}`);
  onProgress?.(1);
  return { ok: endRes.ok, error: endRes.err };
}

/**
 * Streams a rendered WAV Blob (full track or partial range patch) and Melodyne project JSON
 * back to JUCE using fast `postMessage` when verified or URL-safe base64 `fetch` fallback.
 */
export async function sendJuceRenderedAudioChunked(
  wavBlob: Blob,
  projectJson: string,
  onProgress?: (progress: number) => void,
  opts?: { mode?: 'full' | 'patch'; patchStartSec?: number }
): Promise<{ ok: boolean; error?: string }> {
  const mode: 'full' | 'patch' = opts?.mode === 'patch' ? 'patch' : 'full';
  const patchStartSec = Math.max(0, opts?.patchStartSec ?? 0);

  const before = await fetchHostState(false);
  const startSeq = before?.commitSeq ?? '0';
  const wavBytes = new Uint8Array(await wavBlob.arrayBuffer());

  const usePostMessage = await probePostMessage(before);
  if (!usePostMessage) {
    return await sendViaFetchFallback(wavBytes, projectJson, mode, patchStartSec, onProgress);
  }

  emitToJuce('commitBegin', { mode, patchStartSec });
  onProgress?.(0.05);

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

  if (projectJson.length > 0) {
    const JSON_CHUNK = 128 * 1024;
    const totalJsonChunks = Math.max(1, Math.ceil(projectJson.length / JSON_CHUNK));
    for (let i = 0, offset = 0; offset < projectJson.length; i += 1, offset += JSON_CHUNK) {
      emitToJuce('commitChunk', { json: projectJson.slice(offset, offset + JSON_CHUNK) });
      if ((i & 3) === 3) {
        onProgress?.(0.82 + 0.08 * ((i + 1) / totalJsonChunks));
        await yieldTick();
      }
    }
  }
  onProgress?.(0.92);

  let ackResult: { ok: boolean; error?: string } | null = null;
  let token: [string, number] | null = null;
  const backend = window.__JUCE__?.backend;
  if (backend?.addEventListener) {
    token = backend.addEventListener('commitAck', (p) => {
      const obj = p as { ok?: boolean; err?: string } | undefined;
      ackResult = { ok: Boolean(obj?.ok), error: obj?.err || undefined };
    });
  }

  emitToJuce('commitEnd', {});

  try {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (ackResult !== null) {
        onProgress?.(1);
        return ackResult;
      }
      await new Promise((r) => setTimeout(r, 120));
      const cur = await fetchHostState(false);
      if (cur && cur.commitSeq !== startSeq) {
        onProgress?.(1);
        return { ok: cur.commitOk, error: cur.commitError || undefined };
      }
    }
    return { ok: false, error: 'timeout' };
  } finally {
    if (token && backend?.removeEventListener) {
      backend.removeEventListener(token);
    }
  }
}
