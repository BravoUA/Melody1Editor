import type { NoteBlob, ProjectState } from '../types/melodyne';
import { clamp } from './noteUtils';

/**
 * Encodes raw PCM Float32Array channels into a standard stereo/mono WAV ArrayBuffer (16-bit or 24-bit).
 */
export function encodePcmChannelsToWavBuffer(
  channels: Float32Array[],
  sampleRate: number,
  bitDepth: 16 | 24 = 16
): ArrayBuffer {
  const numChannels = Math.max(1, Math.min(2, channels.length));
  const bytesPerSample = bitDepth / 8;
  const numFrames = channels[0]?.length ?? 0;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = numFrames * blockAlign;
  const arrayBuffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(arrayBuffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, Math.round(sampleRate), true);
  view.setUint32(28, Math.round(sampleRate) * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < numFrames; i++) {
    for (let c = 0; c < numChannels; c++) {
      const sample = clamp(channels[c][i] ?? 0, -1, 1);
      if (bitDepth === 16) {
        const s = sample < 0 ? Math.round(sample * 0x8000) : Math.round(sample * 0x7fff);
        view.setInt16(offset, s, true);
        offset += 2;
      } else {
        const s = sample < 0 ? Math.round(sample * 0x800000) : Math.round(sample * 0x7fffff);
        view.setUint8(offset, s & 0xff);
        view.setUint8(offset + 1, (s >> 8) & 0xff);
        view.setUint8(offset + 2, (s >> 16) & 0xff);
        offset += 3;
      }
    }
  }

  return arrayBuffer;
}

/**
 * Encodes an AudioBuffer into a standard stereo/mono PCM WAV Blob (16-bit or 24-bit).
 */
export function encodeAudioBufferToWav(buffer: AudioBuffer, bitDepth: 16 | 24 = 16): Blob {
  const numChannels = Math.min(2, buffer.numberOfChannels);
  const channels: Float32Array[] = [];
  for (let c = 0; c < numChannels; c++) {
    channels.push(buffer.getChannelData(c));
  }
  return new Blob([encodePcmChannelsToWavBuffer(channels, buffer.sampleRate, bitDepth)], { type: 'audio/wav' });
}

function writeVarLen(value: number, out: number[]): void {
  let v = Math.max(0, Math.floor(value));
  const bytes: number[] = [v & 0x7f];
  while ((v >>= 7) > 0) {
    bytes.push((v & 0x7f) | 0x80);
  }
  for (let i = bytes.length - 1; i >= 0; i--) {
    out.push(bytes[i]);
  }
}

function pushUint32BE(val: number, out: number[]): void {
  out.push((val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff);
}

function pushUint16BE(val: number, out: number[]): void {
  out.push((val >>> 8) & 0xff, val & 0xff);
}

/**
 * Encodes edited notes into a Standard MIDI File (SMF Format 0/1, 480 PPQ).
 */
export function encodeNotesToMidi(
  notes: NoteBlob[],
  bpm: number,
  timeSigNum: number,
  timeSigDen: number,
  trackName: string,
  beatPhaseSec = 0
): Blob {
  const ppq = 480;
  const active = notes.filter((n) => !n.isGhost && !n.muted);
  const tempoUs = Math.round(60_000_000 / Math.max(30, bpm));

  interface MidiEvt {
    tick: number;
    order: number;
    data: number[];
  }

  const events: MidiEvt[] = [];

  // Track name meta event
  const asciiName = trackName.replace(/[^\x20-\x7e]/g, '').trim() || 'Melodyne Export';
  const nameBytes = Array.from(asciiName).map((ch) => ch.charCodeAt(0));
  events.push({ tick: 0, order: 0, data: [0xff, 0x03, nameBytes.length, ...nameBytes] });

  // Tempo meta event
  events.push({
    tick: 0,
    order: 1,
    data: [0xff, 0x51, 0x03, (tempoUs >> 16) & 0xff, (tempoUs >> 8) & 0xff, tempoUs & 0xff],
  });

  // Time signature meta event
  const denPow = Math.max(0, Math.round(Math.log2(timeSigDen || 4)));
  events.push({
    tick: 0,
    order: 2,
    data: [0xff, 0x58, 0x04, timeSigNum || 4, denPow, 24, 8],
  });

  const secToTick = (sec: number) => Math.max(0, Math.round((((sec - beatPhaseSec) * bpm) / 60) * ppq));

  for (const note of active) {
    const midi = clamp(Math.round(note.origPitch + note.pitchShift), 0, 127);
    const vel = clamp(Math.round(note.energy * Math.pow(10, note.gainDb / 20) * 110), 12, 127);
    const startTick = secToTick(note.startSec);
    const endTick = Math.max(startTick + 20, secToTick(note.startSec + note.durationSec));
    events.push({ tick: startTick, order: 4, data: [0x90, midi, vel] });
    events.push({ tick: endTick, order: 3, data: [0x80, midi, 0] });
  }

  events.sort((a, b) => a.tick - b.tick || a.order - b.order);

  const trackBytes: number[] = [];
  let lastTick = 0;
  for (const ev of events) {
    const delta = ev.tick - lastTick;
    lastTick = ev.tick;
    writeVarLen(delta, trackBytes);
    trackBytes.push(...ev.data);
  }
  // End of track
  trackBytes.push(0x00, 0xff, 0x2f, 0x00);

  const fileBytes: number[] = [];
  // MThd
  fileBytes.push(0x4d, 0x54, 0x68, 0x64);
  pushUint32BE(6, fileBytes);
  pushUint16BE(0, fileBytes); // format 0 (single multi-note polyphonic track)
  pushUint16BE(1, fileBytes); // 1 track
  pushUint16BE(ppq, fileBytes);

  // MTrk
  fileBytes.push(0x4d, 0x54, 0x72, 0x6b);
  pushUint32BE(trackBytes.length, fileBytes);
  fileBytes.push(...trackBytes);

  return new Blob([new Uint8Array(fileBytes)], { type: 'audio/midi' });
}

export function encodeProjectToJson(project: ProjectState): Blob {
  const payload = {
    format: 'melodyne-web-project',
    version: 1,
    savedAt: new Date().toISOString(),
    project,
  };
  return new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
}

export function encodeProjectToCompactJson(project: ProjectState): string {
  const payload = {
    format: 'melodyne-web-project',
    version: 1,
    savedAt: new Date().toISOString(),
    project,
  };
  return JSON.stringify(payload);
}

export function parseProjectJson(text: string): ProjectState {
  const parsed = JSON.parse(text) as { format?: string; project?: ProjectState };
  if (parsed?.format !== 'melodyne-web-project' || !parsed.project || !Array.isArray(parsed.project.notes)) {
    throw new Error('Некоректний файл проєкту Melodyne.');
  }
  return parsed.project;
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
