/**
 * Audio checks for generated speech / voiceovers (no dependencies):
 * duration, sample rate, loudness, peaks, clipping and silence.
 */
export interface AudioReport {
  format: 'wav' | 'mp3' | 'unknown';
  durationSec?: number;
  sampleRate?: number;
  channels?: number;
  bitsPerSample?: number;
  bitrateKbps?: number;
  peakDbfs?: number;
  rmsDbfs?: number;
  clippedRatio?: number;
  silenceRatio?: number;
  issues: string[];
}

export function analyzeAudio(buf: Buffer): AudioReport {
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') return analyzeWav(buf);
  if (isMp3(buf)) return analyzeMp3(buf);
  return { format: 'unknown', issues: ['Not a WAV or MP3 file (cannot check it).'] };
}

function analyzeWav(buf: Buffer): AudioReport {
  let off = 12;
  let fmt: { format: number; channels: number; rate: number; bits: number } | undefined;
  let data: Buffer | undefined;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    let size = buf.readUInt32LE(off + 4);
    const start = off + 8;
    if (size === 0xffffffff || start + size > buf.length) size = buf.length - start; // streamed WAVs
    if (id === 'fmt ') {
      if (size < 16 || start + 16 > buf.length) break; // truncated header
      fmt = { format: buf.readUInt16LE(start), channels: buf.readUInt16LE(start + 2), rate: buf.readUInt32LE(start + 4), bits: buf.readUInt16LE(start + 14) };
      if (fmt.format === 0xfffe && size >= 26 && start + 26 <= buf.length) fmt.format = buf.readUInt16LE(start + 24); // WAVE_FORMAT_EXTENSIBLE
      if (!fmt.channels || !fmt.rate || !fmt.bits) { fmt = undefined; break; }
    } else if (id === 'data') {
      data = buf.subarray(start, start + size);
    }
    off = start + size + (size % 2);
  }
  const report: AudioReport = { format: 'wav', issues: [] };
  if (!fmt || !data) {
    report.issues.push('WAV file is missing its fmt or data chunk.');
    return report;
  }
  Object.assign(report, { sampleRate: fmt.rate, channels: fmt.channels, bitsPerSample: fmt.bits });
  const bytes = fmt.bits / 8;
  const frames = Math.floor(data.length / (bytes * fmt.channels));
  report.durationSec = round(frames / fmt.rate, 3);

  const read = sampleReader(data, fmt.format, fmt.bits);
  if (!read) {
    report.issues.push(`Unsupported WAV encoding (format ${fmt.format}, ${fmt.bits}-bit); only duration checked.`);
    return report;
  }
  const total = frames * fmt.channels;
  let peak = 0;
  let sumSq = 0;
  let clipped = 0;
  // Silence: 20 ms windows below -45 dBFS RMS.
  const win = Math.max(1, Math.round(fmt.rate * 0.02)) * fmt.channels;
  let winSq = 0;
  let winN = 0;
  let windows = 0;
  let silent = 0;
  for (let i = 0; i < total; i++) {
    const v = read(i);
    const a = Math.abs(v);
    if (a > peak) peak = a;
    if (a >= 0.999) clipped++;
    sumSq += v * v;
    winSq += v * v;
    if (++winN === win) {
      windows++;
      if (Math.sqrt(winSq / winN) < 0.0056) silent++;
      winSq = 0;
      winN = 0;
    }
  }
  report.peakDbfs = db(peak);
  report.rmsDbfs = db(Math.sqrt(sumSq / Math.max(1, total)));
  report.clippedRatio = round(clipped / Math.max(1, total), 5);
  report.silenceRatio = windows ? round(silent / windows, 3) : 1;
  issuesFor(report);
  return report;
}

function sampleReader(data: Buffer, format: number, bits: number): ((i: number) => number) | undefined {
  if (format === 1 && bits === 16) return (i) => data.readInt16LE(i * 2) / 32768;
  if (format === 1 && bits === 8) return (i) => (data[i] - 128) / 128;
  if (format === 1 && bits === 24) return (i) => data.readIntLE(i * 3, 3) / 8388608;
  if (format === 1 && bits === 32) return (i) => data.readInt32LE(i * 4) / 2147483648;
  if (format === 3 && bits === 32) return (i) => data.readFloatLE(i * 4);
  return undefined;
}

function issuesFor(r: AudioReport) {
  if ((r.durationSec ?? 0) < 0.3) r.issues.push('Audio is shorter than 0.3 s — generation probably failed.');
  if (r.peakDbfs !== undefined && r.peakDbfs < -40) r.issues.push(`Audio is almost silent (peak ${r.peakDbfs} dBFS).`);
  if ((r.clippedRatio ?? 0) > 0.001) r.issues.push(`Clipping: ${(r.clippedRatio! * 100).toFixed(2)}% of samples at full scale (distortion).`);
  if ((r.silenceRatio ?? 0) > 0.6) r.issues.push(`${Math.round(r.silenceRatio! * 100)}% of the audio is silence.`);
  if (r.rmsDbfs !== undefined && r.rmsDbfs < -35 && (r.peakDbfs ?? -99) >= -40) r.issues.push(`Very quiet overall (RMS ${r.rmsDbfs} dBFS); normalise before publishing.`);
}

// ------------------------------------------------------------------ MP3

const BITRATES: Record<string, number[]> = {
  '1-3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  '2-3': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const RATES: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

function isMp3(buf: Buffer): boolean {
  if (buf.length < 4) return false;
  if (buf.toString('ascii', 0, 3) === 'ID3') return true;
  return buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0;
}

function analyzeMp3(buf: Buffer): AudioReport {
  let off = 0;
  if (buf.toString('ascii', 0, 3) === 'ID3') {
    const size = ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
    off = 10 + size;
  }
  let frames = 0;
  let duration = 0;
  let sampleRate: number | undefined;
  let channels: number | undefined;
  let bitSum = 0;
  while (off + 4 <= buf.length) {
    if (buf[off] !== 0xff || (buf[off + 1] & 0xe0) !== 0xe0) {
      off++;
      continue;
    }
    const version = (buf[off + 1] >> 3) & 3; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
    const layer = (buf[off + 1] >> 1) & 3; // 1 = Layer III
    const brIdx = buf[off + 2] >> 4;
    const srIdx = (buf[off + 2] >> 2) & 3;
    const pad = (buf[off + 2] >> 1) & 1;
    if (version === 1 || layer !== 1 || brIdx === 0 || brIdx === 15 || srIdx === 3) {
      off++;
      continue;
    }
    const br = BITRATES[version === 3 ? '1-3' : '2-3'][brIdx] * 1000;
    const sr = RATES[version][srIdx];
    const samples = version === 3 ? 1152 : 576;
    const len = Math.floor(((samples / 8) * br) / sr) + pad;
    if (len < 4) break;
    frames++;
    duration += samples / sr;
    bitSum += br;
    sampleRate = sr;
    channels = ((buf[off + 3] >> 6) & 3) === 3 ? 1 : 2;
    off += len;
  }
  const report: AudioReport = { format: 'mp3', issues: [] };
  if (!frames) {
    report.issues.push('No MP3 audio frames found.');
    return report;
  }
  Object.assign(report, { durationSec: round(duration, 3), sampleRate, channels, bitrateKbps: Math.round(bitSum / frames / 1000) });
  if (duration < 0.3) report.issues.push('Audio is shorter than 0.3 s — generation probably failed.');
  return report;
}

export function formatAudioReport(r: AudioReport): string {
  const parts = [
    `format ${r.format}`,
    r.durationSec !== undefined ? `duration ${r.durationSec}s` : '',
    r.sampleRate ? `${r.sampleRate} Hz` : '',
    r.channels ? `${r.channels === 1 ? 'mono' : `${r.channels} ch`}` : '',
    r.bitsPerSample ? `${r.bitsPerSample}-bit` : '',
    r.bitrateKbps ? `${r.bitrateKbps} kbps` : '',
    r.peakDbfs !== undefined ? `peak ${r.peakDbfs} dBFS` : '',
    r.rmsDbfs !== undefined ? `RMS ${r.rmsDbfs} dBFS` : '',
    r.silenceRatio !== undefined ? `silence ${Math.round(r.silenceRatio * 100)}%` : '',
  ].filter(Boolean);
  return `${parts.join(', ')}\n${r.issues.length ? 'Issues:\n- ' + r.issues.join('\n- ') : 'Quality checks passed.'}`;
}

/** Build a 16-bit PCM WAV (used by tests and the built-in tone/silence helpers). */
export function encodeWav(samples: Float32Array, sampleRate: number): Buffer {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32767))), i * 2));
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** Split a PCM WAV at a fraction of its length (used to hold out part of a voice sample as a baseline). */
export function splitWav(buf: Buffer, fraction: number): [Buffer, Buffer] {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Voice sample must be a WAV file.');
  let off = 12;
  let fmt: Buffer | undefined;
  let data: Buffer | undefined;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = Math.min(buf.readUInt32LE(off + 4), buf.length - off - 8);
    if (id === 'fmt ') fmt = buf.subarray(off + 8, off + 8 + size);
    else if (id === 'data') data = buf.subarray(off + 8, off + 8 + size);
    off += 8 + size + (size % 2);
  }
  if (!fmt || !data || fmt.length < 16) throw new Error('WAV file is missing its fmt or data chunk.');
  const block = fmt.readUInt16LE(12) || 1;
  const cut = Math.floor((data.length * Math.min(0.95, Math.max(0.05, fraction))) / block) * block;
  const wrap = (pcm: Buffer) => {
    const h = Buffer.alloc(20);
    h.write('RIFF', 0);
    h.writeUInt32LE(4 + 8 + fmt!.length + 8 + pcm.length, 4);
    h.write('WAVE', 8);
    h.write('fmt ', 12);
    h.writeUInt32LE(fmt!.length, 16);
    const dh = Buffer.alloc(8);
    dh.write('data', 0);
    dh.writeUInt32LE(pcm.length, 4);
    return Buffer.concat([h, fmt!, dh, pcm]);
  };
  return [wrap(data.subarray(0, cut)), wrap(data.subarray(cut))];
}

function db(v: number): number {
  return v <= 0 ? -120 : round(20 * Math.log10(v), 1);
}

function round(n: number, d: number): number {
  const f = 10 ** d;
  return Math.round(n * f) / f;
}
