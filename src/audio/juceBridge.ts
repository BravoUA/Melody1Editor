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
  timeSigNum?: number;
  timeSigDen?: number;
  hasHostTempo?: boolean;
  hasHostTimeSig?: boolean;
  activeOffsetSec: number;
  commitSeq: string;
  commitPingSeq?: string;
  commitOk: boolean;
  commitError?: string;
  bypassed?: boolean;
  hasPlaybackRenderer?: boolean;
  editedSamples?: number;
  editedOffsetSec?: number;
}

export interface CommitAudioResult {
  ok: boolean;
  error?: string;
  transport?: 'postMessage' | 'fetch';
  bytes?: number;
  mode?: string;
  samples?: number;
}

export type HostCommand =
  | 'startTransfer'
  | 'stopTransfer'
  | 'cancelTransfer'
  | 'refreshAra'
  | 'resetAlignment'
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
  try {
    if (window.__JUCE__?.backend?.emitEvent) {
      window.__JUCE__.backend.emitEvent(eventId, payload);
      return true;
    }
  } catch {
    /* fall through to raw postMessage */
  }
  const serialized = JSON.stringify({ eventId, payload });
  try {
    if (typeof window.__JUCE__?.postMessage === 'function') {
      window.__JUCE__.postMessage(serialized);
      return true;
    }
  } catch {
    /* fall through */
  }
  try {
    if (typeof window.chrome?.webview?.postMessage === 'function') {
      window.chrome.webview.postMessage(serialized);
      return true;
    }
  } catch {
    /* fall through */
  }
  try {
    if (typeof window.webkit?.messageHandlers?.juce?.postMessage === 'function') {
      window.webkit.messageHandlers.juce.postMessage(serialized);
      return true;
    }
  } catch {
    /* ignore */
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
let lastPostMessageProbeMs = 0;
let preferredFetchRawChunk = 3072; // 4096 base64url chars; automatically shrinks if host rejects long URLs

async function probePostMessage(before: HostStateSnapshot | null, forceRetry = false): Promise<boolean> {
  if (postMessageSupported === true) return true;
  if (postMessageSupported === false && !forceRetry && Date.now() - lastPostMessageProbeMs < 15000) {
    return false;
  }
  lastPostMessageProbeMs = Date.now();
  const beforePing = before?.commitPingSeq ?? '0';
  if (!emitToJuce('commitPing', {})) {
    postMessageSupported = false;
    return false;
  }
  const deadline = Date.now() + 450;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 40));
    const cur = await fetchHostState(false);
    if (cur && (cur.commitPingSeq ?? '0') !== beforePing) {
      postMessageSupported = true;
      return true;
    }
  }
  postMessageSupported = false;
  return false;
}

interface FetchJsonResult {
  ok: boolean;
  err?: string;
  mode?: string;
  samples?: number;
}

async function fetchJsonOk(url: string): Promise<FetchJsonResult> {
  try {
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) return { ok: false, err: `http_${res.status}` };
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('application/json')) return { ok: false, err: 'non_json' };
    const data = (await res.json()) as {
      ok?: boolean;
      err?: string;
      mode?: string;
      samples?: number;
    };
    return {
      ok: Boolean(data.ok),
      err: data.err || undefined,
      mode: data.mode,
      samples: typeof data.samples === 'number' ? data.samples : undefined,
    };
  } catch (err) {
    return { ok: false, err: err instanceof Error ? err.message : 'fetch_failed' };
  }
}

async function sendViaFetchFallback(
  wavBytes: Uint8Array,
  projectJson: string,
  mode: 'full' | 'patch',
  patchStartSec: number,
  onProgress?: (progress: number) => void
): Promise<CommitAudioResult> {
  const chunkCandidates = [preferredFetchRawChunk, 768, 384].filter(
    (v, idx, arr) => v > 0 && arr.indexOf(v) === idx
  );
  const offsetMs = Math.max(0, patchStartSec * 1000).toFixed(4);
  const jsonBytes = projectJson.length > 0 ? new TextEncoder().encode(projectJson) : new Uint8Array(0);

  let lastError = 'begin_failed';

  for (const rawChunk of chunkCandidates) {
    const beginRes = await fetchJsonOk(`/__melodyne/up/begin/${mode}/${offsetMs}/${nextNonce()}`);
    if (!beginRes.ok) {
      return {
        ok: false,
        error: `begin:${beginRes.err || 'failed'}`,
        transport: 'fetch',
        bytes: wavBytes.length,
      };
    }

    onProgress?.(0.05);
    let lastProgressAt = Date.now();
    let needSmallerChunk = false;

    for (let i = 0, offset = 0; offset < wavBytes.length; i += 1, offset += rawChunk) {
      const chunk = wavBytes.subarray(offset, Math.min(wavBytes.length, offset + rawChunk));
      const r = await fetchJsonOk(`/__melodyne/up/wav/${toBase64Url(chunk)}/${nextNonce()}`);
      if (!r.ok) {
        lastError = `wav_${i}:${r.err || 'failed'}`;
        if (i === 0 && (r.err?.startsWith('http_') || r.err === 'non_json' || r.err === 'fetch_failed')) {
          needSmallerChunk = true;
          break;
        }
        return { ok: false, error: lastError, transport: 'fetch', bytes: wavBytes.length };
      }
      const now = Date.now();
      if (now - lastProgressAt >= 60 || offset + rawChunk >= wavBytes.length) {
        lastProgressAt = now;
        onProgress?.(0.05 + 0.77 * Math.min(1, (offset + chunk.length) / Math.max(1, wavBytes.length)));
        await yieldTick();
      }
    }

    if (needSmallerChunk) {
      preferredFetchRawChunk = Math.min(preferredFetchRawChunk, rawChunk);
      continue;
    }

    preferredFetchRawChunk = rawChunk;
    onProgress?.(0.82);

    if (jsonBytes.length > 0) {
      for (let i = 0, offset = 0; offset < jsonBytes.length; i += 1, offset += rawChunk) {
        const chunk = jsonBytes.subarray(offset, Math.min(jsonBytes.length, offset + rawChunk));
        const r = await fetchJsonOk(`/__melodyne/up/json/${toBase64Url(chunk)}/${nextNonce()}`);
        if (!r.ok) {
          return {
            ok: false,
            error: `json_${i}:${r.err || 'failed'}`,
            transport: 'fetch',
            bytes: wavBytes.length,
          };
        }
        const now = Date.now();
        if (now - lastProgressAt >= 60 || offset + rawChunk >= jsonBytes.length) {
          lastProgressAt = now;
          onProgress?.(0.82 + 0.1 * Math.min(1, (offset + chunk.length) / Math.max(1, jsonBytes.length)));
          await yieldTick();
        }
      }
    }
    onProgress?.(0.94);

    const endRes = await fetchJsonOk(`/__melodyne/up/end/${nextNonce()}`);
    onProgress?.(1);
    return {
      ok: endRes.ok,
      error: endRes.ok ? undefined : `end:${endRes.err || 'failed'}`,
      transport: 'fetch',
      bytes: wavBytes.length,
      mode: endRes.mode,
      samples: endRes.samples,
    };
  }

  return { ok: false, error: lastError, transport: 'fetch', bytes: wavBytes.length };
}

/**
 * Streams a rendered WAV Blob (full track or partial range patch) and Melodyne project JSON
 * back to JUCE using fast `postMessage` when verified or adaptive URL-safe base64 `fetch` fallback.
 */
export async function sendJuceRenderedAudioChunked(
  wavBlob: Blob,
  projectJson: string,
  onProgress?: (progress: number) => void,
  opts?: { mode?: 'full' | 'patch'; patchStartSec?: number; forceProbe?: boolean }
): Promise<CommitAudioResult> {
  const mode: 'full' | 'patch' = opts?.mode === 'patch' ? 'patch' : 'full';
  const patchStartSec = Math.max(0, opts?.patchStartSec ?? 0);

  let before = await fetchHostState(false);
  if (!before) {
    await new Promise((r) => setTimeout(r, 150));
    before = await fetchHostState(false);
  }
  if (!before) {
    return { ok: false, error: 'host_unreachable' };
  }
  const startSeq = before.commitSeq ?? '0';
  const wavBytes = new Uint8Array(await wavBlob.arrayBuffer());

  const usePostMessage = await probePostMessage(before, Boolean(opts?.forceProbe));
  if (!usePostMessage) {
    return await sendViaFetchFallback(wavBytes, projectJson, mode, patchStartSec, onProgress);
  }

  emitToJuce('commitBegin', { mode, patchStartSec });
  onProgress?.(0.05);

  const WAV_CHUNK = 96 * 1024; // multiple of 3 -> no '=' padding between chunks, safe under WebView2 IPC limits
  let lastProgressAt = Date.now();

  for (let offset = 0; offset < wavBytes.length; offset += WAV_CHUNK) {
    const chunk = wavBytes.subarray(offset, Math.min(wavBytes.length, offset + WAV_CHUNK));
    if (!emitToJuce('commitChunk', { wav: uint8ToBase64(chunk) })) {
      postMessageSupported = false;
      return await sendViaFetchFallback(wavBytes, projectJson, mode, patchStartSec, onProgress);
    }
    const now = Date.now();
    if (now - lastProgressAt >= 45 || offset + WAV_CHUNK >= wavBytes.length) {
      lastProgressAt = now;
      onProgress?.(0.05 + 0.77 * Math.min(1, (offset + chunk.length) / Math.max(1, wavBytes.length)));
      await yieldTick();
    }
  }
  onProgress?.(0.82);

  if (projectJson.length > 0) {
    const JSON_CHUNK = 96 * 1024;
    for (let offset = 0; offset < projectJson.length; offset += JSON_CHUNK) {
      if (!emitToJuce('commitChunk', { json: projectJson.slice(offset, offset + JSON_CHUNK) })) {
        postMessageSupported = false;
        return await sendViaFetchFallback(wavBytes, projectJson, mode, patchStartSec, onProgress);
      }
      const now = Date.now();
      if (now - lastProgressAt >= 45 || offset + JSON_CHUNK >= projectJson.length) {
        lastProgressAt = now;
        onProgress?.(0.82 + 0.08 * Math.min(1, (offset + JSON_CHUNK) / Math.max(1, projectJson.length)));
        await yieldTick();
      }
    }
  }
  onProgress?.(0.92);

  let ackResult: CommitAudioResult | null = null;
  let token: [string, number] | null = null;
  const backend = window.__JUCE__?.backend;
  if (backend?.addEventListener) {
    token = backend.addEventListener('commitAck', (p) => {
      const obj = p as { ok?: boolean; err?: string; mode?: string; samples?: number } | undefined;
      ackResult = {
        ok: Boolean(obj?.ok),
        error: obj?.err || undefined,
        transport: 'postMessage',
        bytes: wavBytes.length,
        mode: obj?.mode,
        samples: typeof obj?.samples === 'number' ? obj.samples : undefined,
      };
    });
  }

  emitToJuce('commitEnd', {});

  try {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (ackResult !== null) {
        onProgress?.(1);
        return ackResult;
      }
      await new Promise((r) => setTimeout(r, 100));
      const cur = await fetchHostState(false);
      if (cur && cur.commitSeq !== startSeq) {
        onProgress?.(1);
        return {
          ok: cur.commitOk,
          error: cur.commitError || undefined,
          transport: 'postMessage',
          bytes: wavBytes.length,
          mode: cur.hasPlaybackRenderer ? 'ara' : cur.isAraBound ? 'ara-deferred' : 'insert',
          samples: cur.editedSamples,
        };
      }
    }
    // If postMessage transport stalled without updating commitSeq, seamlessly retry via fetch fallback
    postMessageSupported = false;
    return await sendViaFetchFallback(wavBytes, projectJson, mode, patchStartSec, onProgress);
  } finally {
    if (token && backend?.removeEventListener) {
      backend.removeEventListener(token);
    }
  }
}
