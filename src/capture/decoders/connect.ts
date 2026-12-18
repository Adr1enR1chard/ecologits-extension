import { gunzipSync } from "fflate";

/**
 * Incremental decoder of a Connect streaming response (`application/connect+proto`), fed as a
 * binary string, one character per byte (`binaryString`). The body is a series of envelopes:
 * one flag byte, a 4-byte big-endian length, then the payload. Flag `0x01` marks a
 * gzip-compressed payload, `0x02` the end-of-stream trailer (JSON). See
 * https://connectrpc.com/docs/protocol/#streaming-response
 *
 * A byte that cannot start an envelope (an unknown flag, an implausible length) is dropped, with
 * decoding resumed at the next byte; a payload that does not unzip is dropped.
 */

export interface ConnectEnvelope {
    /** The end-of-stream trailer: its payload is JSON, not a message. */
    trailer: boolean;
    /** Uncompressed payload. */
    payload: Uint8Array;
}

const COMPRESSED = 0x01;
const END_STREAM = 0x02;
/** Longest payload read as one: a longer length shows the bytes are not an envelope. */
const MAX_LENGTH = 16 * 1024 * 1024;

export class ConnectDecoder {
    private buffer = "";

    push(text: string): ConnectEnvelope[] {
        this.buffer += text;
        const envelopes: ConnectEnvelope[] = [];
        let pos = 0;
        while (this.buffer.length - pos >= 5) {
            const flags = this.buffer.charCodeAt(pos);
            const length =
                this.buffer.charCodeAt(pos + 1) * 0x1000000 +
                ((this.buffer.charCodeAt(pos + 2) << 16) |
                    (this.buffer.charCodeAt(pos + 3) << 8) |
                    this.buffer.charCodeAt(pos + 4));
            if ((flags & ~(COMPRESSED | END_STREAM)) !== 0 || length > MAX_LENGTH) {
                pos += 1;
                continue;
            }
            if (this.buffer.length - pos - 5 < length) break;
            const raw = toBytes(this.buffer.slice(pos + 5, pos + 5 + length));
            pos += 5 + length;
            const payload = flags & COMPRESSED ? gunzip(raw) : raw;
            if (payload !== null) envelopes.push({ trailer: (flags & END_STREAM) !== 0, payload });
        }
        this.buffer = this.buffer.slice(pos);
        return envelopes;
    }
}

function gunzip(bytes: Uint8Array): Uint8Array | null {
    try {
        return gunzipSync(bytes);
    } catch {
        return null;
    }
}

function toBytes(binary: string): Uint8Array {
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i) & 0xff;
    return bytes;
}

/** Bytes as a binary string, one character per byte, as binary streams are fed to parsers. */
export function binaryString(bytes: Uint8Array): string {
    let text = "";
    // `String.fromCharCode` takes its bytes as arguments: a few thousand at a time.
    for (let i = 0; i < bytes.length; i += 0x2000) {
        text += String.fromCharCode(...bytes.subarray(i, i + 0x2000));
    }
    return text;
}
