/** Finds the `data` chunk of a PCM16 WAV file, or null for any other format. */
function pcm16Data(wav: Buffer): { offset: number; length: number; byteRate: number } | null {
  if (wav.length < 44 || wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") return null;
  let byteRate = 0;
  let bits = 0;
  for (let pos = 12; pos + 8 <= wav.length; ) {
    const id = wav.toString("ascii", pos, pos + 4);
    const size = wav.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === "fmt " && body + 16 <= wav.length) {
      byteRate = wav.readUInt32LE(body + 8);
      bits = wav.readUInt16LE(body + 14);
    } else if (id === "data") {
      if (bits !== 16 || byteRate === 0) return null;
      return { offset: body, length: Math.min(size, wav.length - body), byteRate };
    }
    pos = body + size + (size % 2);
  }
  return null;
}

/** Length of a PCM16 WAV in seconds, or null when it cannot be read. */
export function wavDuration(wav: Buffer): number | null {
  const data = pcm16Data(wav);
  return data ? data.length / data.byteRate : null;
}

/** Scales the samples of a PCM16 WAV in place. SoundPlayer has no volume control. */
export function scaleWavVolume(wav: Buffer, volume: number): boolean {
  const data = pcm16Data(wav);
  if (!data || volume >= 1) return false;
  const gain = Math.max(0, volume);
  for (let i = data.offset; i + 1 < data.offset + data.length; i += 2) {
    wav.writeInt16LE(Math.round(wav.readInt16LE(i) * gain), i);
  }
  return true;
}
