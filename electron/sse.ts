// Server-sent events, fed as the network delivers them: a chunk can end anywhere, even inside a character.
const MAX_SSE_BUFFER_CHARS = 16 * 1024 * 1024;

export class SseReader {
  private readonly decoder = new TextDecoder();
  private rest = '';
  private data: string[] = [];
  private dataChars = 0;
  private _sawDataLine = false;
  private _nonDataSample = '';

  get sawDataLine(): boolean {
    return this._sawDataLine;
  }

  get nonDataSample(): string {
    return this._nonDataSample;
  }

  push(chunk: Uint8Array): string[] {
    const decoded = this.decoder.decode(chunk, { stream: true });
    return this.ingestText(decoded, false);
  }

  // The stream ended, perhaps without the blank line that closes its last event.
  end(): string[] {
    const trailing = this.decoder.decode();
    const events = this.ingestText(trailing, true);
    this.flush(events);
    return events;
  }

  private ingestText(text: string, isFinal: boolean): string[] {
    const combined = this.rest + text;
    if (combined.length > MAX_SSE_BUFFER_CHARS) {
      this.rest = '';
      this.data = [];
      this.dataChars = 0;
      throw new Error('SSE stream buffer exceeded limit');
    }

    const events: string[] = [];
    // If the chunk ends with a bare `\r` and this isn't EOF, hold it in `rest` so `\r\n` split across chunks isn't double-counted.
    let work = combined;
    let pendingCr = '';
    if (!isFinal && work.endsWith('\r')) {
      work = work.slice(0, -1);
      pendingCr = '\r';
    }

    const lines = work.split(/\r\n|\r|\n/);
    if (isFinal) {
      this.rest = '';
    } else {
      this.rest = (lines.pop() ?? '') + pendingCr;
    }

    for (const line of lines) {
      if (line.startsWith('data:')) {
        this._sawDataLine = true;
        const value = line.charCodeAt(5) === 32 ? line.slice(6) : line.slice(5);
        this.dataChars += value.length;
        if (this.dataChars > MAX_SSE_BUFFER_CHARS) {
          this.data = [];
          this.dataChars = 0;
          throw new Error('SSE event payload exceeded limit');
        }
        this.data.push(value);
      } else if (!line) {
        this.flush(events);
      } else if (
        this._nonDataSample.length < 512 &&
        !line.startsWith(':') &&
        !/^(?:event|id|retry):/i.test(line)
      ) {
        const piece = line.trim();
        if (piece) {
          this._nonDataSample = (this._nonDataSample ? `${this._nonDataSample}\n${piece}` : piece).slice(0, 512);
        }
      }
    }
    return events;
  }

  private flush(events: string[]) {
    if (this.data.length) events.push(this.data.join('\n'));
    this.data = [];
    this.dataChars = 0;
  }
}
