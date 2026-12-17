/**
 * Bi-directional bridge between the React Melodyne editor and JUCE 8's WebView2
 * native integration (`window.__JUCE__.backend`) when hosted inside the VST3/ARA2 plugin.
 * No-ops gracefully when opened in a regular web browser.
 */

export interface AraAudioPayload {
  name: string;
  sampleRate: number;
  durationSec: number;
  bpm: number;
  wavBase64: string;
}

export interface HostTransportPayload {
  playing: boolean;
  timeSec: number;
  bpm: number;
}

export interface RestoreProjectPayload {
  projectJson: string;
}

interface JuceBackend {
  addEventListener: (eventId: string, fn: (payload: unknown) => void) => [string, number];
  removeEventListener: (token: [string, number]) => void;
  emitEvent: (eventId: string, payload: unknown) => void;
}

declare global {
  interface Window {
    __JUCE__?: {
      backend?: JuceBackend;
    };
  }
}

function getBackend(): JuceBackend | null {
  return window.__JUCE__?.backend ?? null;
}

export function isJuceHost(): boolean {
  return getBackend() !== null;
}

export function notifyJuceUiReady(): void {
  getBackend()?.emitEvent('uiReady', {});
}

export function sendJuceBypass(bypass: boolean): void {
  getBackend()?.emitEvent('setBypass', { bypass });
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function base64ToBlob(base64: string, mimeType = 'audio/wav'): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

export function sendJuceRenderedAudio(wavBase64: string, projectJson: string): void {
  getBackend()?.emitEvent('commitRenderedAudio', { wavBase64, projectJson });
}

export function subscribeJuceEvents(handlers: {
  onAraAudioLoaded?: (payload: AraAudioPayload) => void;
  onHostTransport?: (payload: HostTransportPayload) => void;
  onRestoreProject?: (payload: RestoreProjectPayload) => void;
  onCommitAck?: (ok: boolean) => void;
}): () => void {
  const backend = getBackend();
  if (!backend) return () => {};

  const tokens: [string, number][] = [];
  if (handlers.onAraAudioLoaded) {
    tokens.push(backend.addEventListener('araAudioLoaded', (p) => handlers.onAraAudioLoaded?.(p as AraAudioPayload)));
  }
  if (handlers.onHostTransport) {
    tokens.push(backend.addEventListener('hostTransport', (p) => handlers.onHostTransport?.(p as HostTransportPayload)));
  }
  if (handlers.onRestoreProject) {
    tokens.push(backend.addEventListener('restoreProject', (p) => handlers.onRestoreProject?.(p as RestoreProjectPayload)));
  }
  if (handlers.onCommitAck) {
    tokens.push(
      backend.addEventListener('commitAck', (p) => handlers.onCommitAck?.(Boolean((p as { ok?: boolean })?.ok)))
    );
  }

  return () => {
    for (const token of tokens) {
      backend.removeEventListener(token);
    }
  };
}
