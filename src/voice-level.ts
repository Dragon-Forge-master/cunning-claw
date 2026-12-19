/**
 * How loud the voice is, moment by moment, so the reactor can move with it.
 *
 * The claw speaks from this machine's sound card, not from the browser, so the
 * HUD never hears its own voice and cannot measure it. But every neural engine
 * here hands us the samples on their way to the speakers; this turns them
 * into a short list of loudness values — twenty-five a second — which the
 * server sends to the glass ahead of the sound.
 *
 * Only loudness leaves this file: a number between 0 and 1 for each 40 ms.
 * Speech cannot be rebuilt from that, so the HUD is sent nothing it could
 * replay. A leaf, and pure: bytes in, numbers out.
 */

/** Values per second. Slow enough to send cheaply, fast enough to follow syllables. */
export const LEVEL_HZ = 25;

/**
 * Full-scale speech sits far below the 16-bit ceiling: Piper's loud vowels
 * measure an RMS near 6000. This is the RMS drawn as "full", so ordinary
 * speech fills the meter rather than flickering at its foot.
 */
const FULL_RMS = 7000;

export interface LevelMeter {
  /** Feed raw s16le mono PCM, in any chunking; returns the values now complete. */
  push(chunk: Buffer): number[];
  /** The unfinished last window, if it held any sound. */
  flush(): number[];
}

export function createMeter(sampleRate: number, hz = LEVEL_HZ): LevelMeter {
  const window = Math.max(1, Math.round(sampleRate / hz));
  let sum = 0;
  let count = 0;
  /** A chunk may end half-way through a sample; the odd byte waits for its pair. */
  let odd: number | null = null;

  const level = (): number => {
    const rms = Math.sqrt(sum / count);
    sum = 0;
    count = 0;
    // The square root lifts quiet consonants into view: the ear hears loudness
    // on something like this curve, and a straight line draws speech as spikes.
    return Math.round(Math.min(1, Math.sqrt(rms / FULL_RMS)) * 100) / 100;
  };

  return {
    push(chunk: Buffer): number[] {
      const out: number[] = [];
      let i = 0;
      if (odd !== null && chunk.length) {
        const s = (((chunk[0] << 8) | odd) << 16) >> 16;
        sum += s * s;
        count++;
        odd = null;
        i = 1;
        if (count === window) out.push(level());
      }
      for (; i + 1 < chunk.length; i += 2) {
        const s = chunk.readInt16LE(i);
        sum += s * s;
        if (++count === window) out.push(level());
      }
      if (i < chunk.length) odd = chunk[i];
      return out;
    },
    flush(): number[] {
      odd = null;
      return count > window / 4 ? [level()] : ((sum = 0), (count = 0), []);
    },
  };
}

/** A whole clip at once: for the engines that finish synthesising before they play. */
export function levelsOf(pcm: Buffer, sampleRate: number, hz = LEVEL_HZ): number[] {
  const meter = createMeter(sampleRate, hz);
  return [...meter.push(pcm), ...meter.flush()];
}
