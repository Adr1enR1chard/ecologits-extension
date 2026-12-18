import { readFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "fflate";
import { binaryString } from "../../src/capture/decoders/connect";
import { messageStrings } from "./protobuf-tree";

/**
 * Connect server streams (claude.ai's `StreamTimeline`): envelopes of one flag byte, a 4-byte
 * big-endian length and a payload, gzip-compressed under flag `0x01`, the JSON trailer under
 * flag `0x02`. Parsers are fed them as binary strings, one character per byte, and fixtures
 * hold the raw bytes. See `src/capture/decoders/connect.ts`.
 */

const COMPRESSED = 0x01;
const END_STREAM = 0x02;

interface Envelope {
    flags: number;
    /** The payload as sent: compressed under `COMPRESSED`. */
    raw: Uint8Array;
}

function toBytes(binary: string): Uint8Array {
    return Uint8Array.from(binary, (char) => char.charCodeAt(0) & 0xff);
}

/** The envelopes of a whole stream, `null` unless they tile it exactly. */
function envelopes(text: string): Envelope[] | null {
    const bytes = toBytes(text);
    const view = new DataView(bytes.buffer);
    const found: Envelope[] = [];
    let pos = 0;
    while (pos < bytes.length) {
        if (bytes.length - pos < 5) return null;
        const flags = bytes[pos]!;
        const length = view.getUint32(pos + 1);
        if ((flags & ~(COMPRESSED | END_STREAM)) !== 0 || pos + 5 + length > bytes.length) {
            return null;
        }
        found.push({ flags, raw: bytes.subarray(pos + 5, pos + 5 + length) });
        pos += 5 + length;
    }
    return found.length === 0 ? null : found;
}

/** Whether a binary string is a whole Connect stream. */
export function isConnect(text: string): boolean {
    return envelopes(text) !== null;
}

/**
 * `text` with each payload replaced by `rewrite(payload, trailer)`, compressed again when it was,
 * and each length recomputed.
 */
export function rewriteConnect(
    text: string,
    rewrite: (payload: Uint8Array, trailer: boolean) => Uint8Array,
): string {
    const parts = (envelopes(text) ?? []).map(({ flags, raw }) => {
        const compressed = (flags & COMPRESSED) !== 0;
        const payload = rewrite(compressed ? gunzipSync(raw) : raw, (flags & END_STREAM) !== 0);
        const sent = compressed ? gzipSync(payload, { mtime: 0 }) : payload;
        const header = new Uint8Array(5);
        header[0] = flags;
        new DataView(header.buffer).setUint32(1, sent.length);
        return binaryString(header) + binaryString(sent);
    });
    return parts.join("");
}

const utf8 = new TextDecoder();

/**
 * `text` with each message replaced by the strings it holds, one per line, and the trailer by
 * its JSON, so they can be searched for personal data.
 */
export function readableConnect(text: string): string {
    const lines: string[] = [];
    rewriteConnect(text, (payload, trailer) => {
        lines.push(...(trailer ? [utf8.decode(payload)] : messageStrings(payload)));
        return payload;
    });
    return lines.join("\n");
}

/**
 * A recorded stream file: a Connect stream as a binary string, or base64 of one (as copied from
 * `__ecologitsStreams`, whose `encoding` is then `base64`), else UTF-8 text.
 */
export function readStream(path: string | URL): string {
    const bytes = readFileSync(path);
    const binary = bytes.toString("latin1");
    if (isConnect(binary)) return binary;
    const text = bytes.toString("utf8");
    const trimmed = text.trim();
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
        const decoded = Buffer.from(trimmed, "base64").toString("latin1");
        if (isConnect(decoded)) return decoded;
    }
    return text;
}

/** How to write a stream read by `readStream` back: bytes for a Connect stream. */
export function streamEncoding(text: string): BufferEncoding {
    return isConnect(text) ? "latin1" : "utf8";
}
