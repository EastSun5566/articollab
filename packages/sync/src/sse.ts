/** One dispatched server-sent event. */
export interface ServerSentEvent {
  readonly type: string;
  readonly data: string;
  readonly id: string | undefined;
}

const MAX_PENDING_BYTES = 4 * 1024 * 1024;

/**
 * Reads a `text/event-stream` body as the HTML standard defines: lines end in CRLF, LF or CR,
 * comments start with a colon, and an event is dispatched at a blank line. A trailing event
 * without its blank line is discarded. `onActivity` runs for every complete line, comments included.
 */
export async function readServerSentEvents(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: ServerSentEvent) => void,
  onActivity: () => void = () => {}
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let lineBytes = 0;
  let eventBytes = 0;
  let commentLine = false;
  let type = "";
  let data: string[] = [];
  let id: string | undefined;
  let seenCarriageReturn = false;

  function line(text: string): void {
    onActivity();
    if (text === "") {
      if (data.length > 0) onEvent({ type: type === "" ? "message" : type, data: data.join("\n"), id });
      type = ""; data = [];
      eventBytes = 0;
      return;
    }
    if (text.startsWith(":")) return;
    const colon = text.indexOf(":");
    const field = colon === -1 ? text : text.slice(0, colon);
    let value = colon === -1 ? "" : text.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") type = value;
    else if (field === "data") data.push(value);
    else if (field === "id" && !value.includes("\0")) id = value;
  }

  function append(bytes: Uint8Array, endOfLine: boolean): void {
    lineBytes += bytes.byteLength - (endOfLine ? 1 : 0);
    if (lineBytes > MAX_PENDING_BYTES) throw new RangeError("SSE line exceeds 4 MiB");
    // Include the terminator in decoding so an incomplete character cannot carry into the next line.
    const part = decoder.decode(bytes, { stream: true });
    if (buffer.length === 0 && part.length > 0) commentLine = part.startsWith(":");
    if (!commentLine && eventBytes + lineBytes > MAX_PENDING_BYTES) throw new RangeError("SSE event exceeds 4 MiB");
    if (!endOfLine) { buffer += part; return; }

    if (!commentLine) eventBytes += lineBytes;
    line(buffer + part.slice(0, -1));
    buffer = "";
    lineBytes = 0;
    commentLine = false;
  }

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      let start = 0;
      for (let index = 0; index < value.length; index++) {
        const byte = value[index];
        if (seenCarriageReturn) {
          seenCarriageReturn = false;
          if (byte === 0x0a) { start = index + 1; continue; }
        }
        if (byte !== 0x0a && byte !== 0x0d) continue;
        append(value.subarray(start, index + 1), true);
        start = index + 1;
        seenCarriageReturn = byte === 0x0d;
      }
      if (start < value.length) append(value.subarray(start), false);
    }
  } catch (cause) {
    // Report the original failure even if cancellation fails or has not finished.
    void reader.cancel(cause).catch(() => {});
    throw cause;
  } finally {
    reader.releaseLock();
  }
}
