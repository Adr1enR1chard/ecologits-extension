import { gunzipSync } from "node:zlib";
import { SseDecoder } from "../../src/capture/decoders/sse";
import { WebChannelDecoder } from "../../src/capture/decoders/webchannel";
import { asMessage, asString, decodeMessage, type ProtoField } from "../fixtures/protobuf-tree";

/**
 * Finds where a canary sits in a recorded response body, without knowing its format: each
 * format the body may be in (Connect envelopes, WebChannel, SSE, JSON, NDJSON, protobuf, base64,
 * raw text) decodes it into leaves, the strings it holds with the path that leads to each. A
 * string is decoded further when it is JSON or base64 (of protobuf or text), and a
 * length-delimited protobuf field is read both as a string and as a sub-message, since there is
 * no schema. Protobuf paths are field numbers (`2.7.1`), as in `test/fixtures/README.md`; JSON
 * paths are keys and indices (`.delta.text`, `[0][2]`). The index of the message within the
 * stream (event, line, envelope, batch, WebSocket frame) is not part of a path, so that the
 * deltas of a stream share one.
 */

/** One decoding step: a decoder, and the path within what it decoded. */
export interface Step {
    decoder: string;
    path: string;
}

/** A string found in a body, in stream order. */
export interface Leaf {
    steps: readonly Step[];
    value: string;
}

export interface Hit {
    steps: readonly Step[];
    /**
     * The canary appears only once the values at that path are concatenated in stream order:
     * the stream sends deltas, which may split the canary.
     */
    concatenated: boolean;
}

export interface Location {
    /** The outermost decoder: the format of the body. */
    format: string;
    /** In stream order, innermost values only. */
    hits: Hit[];
}

/** `connect › protobuf 2.7.1`. */
export function formatSteps(steps: readonly Step[]): string {
    return steps.map((s) => (s.path === "" ? s.decoder : `${s.decoder} ${s.path}`)).join(" › ");
}

/** Strings nested deeper than this are not decoded further. */
const MAX_DEPTH = 8;
const XSSI_PREFIX = /^\)\]\}'\s*/;
const BASE64 = /^(?:[A-Za-z0-9+/_-]{4})*(?:[A-Za-z0-9+/_-]{2}(?:==)?|[A-Za-z0-9+/_-]{3}=?)?$/;
// Text: no control character but line breaks and tabs, no replacement character.
// eslint-disable-next-line no-control-regex
const PRINTABLE = /^[^\x00-\x08\x0e-\x1f�]*$/;
const utf8 = new TextDecoder();

type Emit = (leaf: Leaf) => void;

function walkJson(value: unknown, outer: readonly Step[], step: Step, emit: Emit, depth: number) {
    if (typeof value === "string") {
        expandString(value, outer, step, emit, depth);
    } else if (Array.isArray(value)) {
        value.forEach((item, i) =>
            walkJson(item, outer, { ...step, path: `${step.path}[${i}]` }, emit, depth),
        );
    } else if (typeof value === "object" && value !== null) {
        for (const [key, item] of Object.entries(value)) {
            walkJson(item, outer, { ...step, path: `${step.path}.${key}` }, emit, depth);
        }
    }
}

/** Emits a string, then what it holds when it is JSON or base64. */
function expandString(
    value: string,
    outer: readonly Step[],
    step: Step,
    emit: Emit,
    depth: number,
): void {
    const steps = [...outer, step];
    emit({ steps, value });
    if (depth >= MAX_DEPTH) return;
    const trimmed = value.trim();
    if (/^[[{]/.test(trimmed)) {
        const parsed = parseJson(trimmed);
        if (parsed !== undefined)
            walkJson(parsed, steps, { decoder: "json", path: "" }, emit, depth + 1);
    } else if (trimmed.length >= 8 && BASE64.test(trimmed)) {
        const bytes = new Uint8Array(Buffer.from(trimmed, "base64"));
        expandBytes(bytes, [...steps, { decoder: "base64", path: "" }], emit, depth + 1);
    }
}

/** Decoded base64: a protobuf message, or text. */
function expandBytes(bytes: Uint8Array, outer: readonly Step[], emit: Emit, depth: number): void {
    const fields = asMessage(bytes);
    if (fields !== null) {
        walkProto(fields, outer, "", emit, depth);
        return;
    }
    const text = asString(bytes);
    if (text !== null && PRINTABLE.test(text)) {
        // The base64 step names the text: `… › base64`, not `… › base64 › text`.
        expandString(text, outer.slice(0, -1), outer[outer.length - 1]!, emit, depth);
    }
}

function walkProto(
    fields: readonly ProtoField[],
    outer: readonly Step[],
    path: string,
    emit: Emit,
    depth: number,
): void {
    for (const field of fields) {
        if (field.wire !== 2) continue;
        const fieldPath = path === "" ? `${field.number}` : `${path}.${field.number}`;
        const text = asString(field.value);
        if (text !== null && text !== "" && PRINTABLE.test(text)) {
            expandString(text, outer, { decoder: "protobuf", path: fieldPath }, emit, depth);
        }
        const message = depth < MAX_DEPTH ? asMessage(field.value) : null;
        if (message !== null) walkProto(message, outer, fieldPath, emit, depth + 1);
    }
}

function parseJson(text: string): unknown {
    try {
        return JSON.parse(text) as unknown;
    } catch {
        return undefined;
    }
}

/** Leaves of a body in one format, `null` when the body is not in that format. */
type Format = (body: Uint8Array, text: string) => Leaf[] | null;

function collect(run: (emit: Emit) => boolean): Leaf[] | null {
    const leaves: Leaf[] = [];
    return run((leaf) => leaves.push(leaf)) ? leaves : null;
}

/**
 * Connect (and gRPC-web) streams: envelopes of 1 flag byte, a 4-byte big-endian length, then a
 * protobuf (or JSON) message; the end-of-stream envelope (flag 2, or 0x80 in gRPC-web) holds
 * JSON trailers. The last envelope may be cut short by an aborted stream.
 */
const connect: Format = (body) =>
    collect((emit) => {
        const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
        let pos = 0;
        let envelopes = 0;
        while (pos + 5 <= body.length) {
            const flags = body[pos]!;
            if ((flags & ~0x83) !== 0) return false;
            const length = view.getUint32(pos + 1);
            const end = pos + 5 + length;
            if (end > body.length) break;
            envelopes++;
            let payload = body.subarray(pos + 5, end);
            pos = end;
            if (flags & 0x01) {
                try {
                    payload = new Uint8Array(gunzipSync(payload));
                } catch {
                    continue;
                }
            }
            const outer = [{ decoder: "connect", path: "" }];
            if (flags & 0x82) {
                expandString(
                    utf8.decode(payload),
                    [],
                    { decoder: "connect end", path: "" },
                    emit,
                    0,
                );
                continue;
            }
            const fields = decodeMessage(payload);
            if (fields !== null) {
                walkProto(fields, outer, "", emit, 0);
                continue;
            }
            const json = parseJson(utf8.decode(payload));
            if (json === undefined) return false;
            walkJson(json, outer, { decoder: "json", path: "" }, emit, 0);
        }
        // What follows the last envelope can only be one cut short.
        return envelopes > 0;
    });

/** WebChannel back channels (`<length>\n[[id, payload], …]`), behind an optional `)]}'`. */
const webchannel: Format = (_, text) =>
    collect((emit) => {
        const stripped = text.replace(XSSI_PREFIX, "");
        if (!/^\s*\d+\n\[/.test(stripped)) return false;
        const payloads = new WebChannelDecoder().push(stripped.replace(/^\s+/, "") + "\n");
        for (const payload of payloads) {
            walkJson(payload, [], { decoder: "webchannel", path: "" }, emit, 0);
        }
        return payloads.length > 0;
    });

const sse: Format = (_, text) =>
    collect((emit) => {
        if (!/^(?:data|event):/m.test(text)) return false;
        const decoder = new SseDecoder();
        const events = [...decoder.push(text), ...decoder.flush()];
        for (const { event, data } of events) {
            expandString(data, [], { decoder: "sse", path: event }, emit, 0);
        }
        return events.length > 0;
    });

const json: Format = (_, text) =>
    collect((emit) => {
        const parsed = parseJson(text.replace(XSSI_PREFIX, ""));
        if (parsed === undefined || typeof parsed !== "object" || parsed === null) return false;
        walkJson(parsed, [], { decoder: "json", path: "" }, emit, 0);
        return true;
    });

/**
 * One JSON value per line. Lines holding only a number are skipped: Google's `batchexecute`
 * streams (`)]}'` then `<length>\n<JSON>` chunks) read as such.
 */
const ndjson: Format = (_, text) =>
    collect((emit) => {
        const lines = text
            .replace(XSSI_PREFIX, "")
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line !== "" && !/^\d+$/.test(line));
        const parsed = lines.map(parseJson).filter((v) => typeof v === "object" && v !== null);
        if (parsed.length === 0 || parsed.length * 2 < lines.length) return false;
        for (const value of parsed) walkJson(value, [], { decoder: "ndjson", path: "" }, emit, 0);
        return true;
    });

const protobuf: Format = (body, text) =>
    collect((emit) => {
        // Text often decodes as a message, by chance.
        if (body.length === 0 || PRINTABLE.test(text)) return false;
        const fields = decodeMessage(body);
        if (fields === null) return false;
        walkProto(fields, [], "", emit, 0);
        return true;
    });

const base64: Format = (_, text) =>
    collect((emit) => {
        const trimmed = text.trim();
        if (trimmed.length < 8 || !BASE64.test(trimmed)) return false;
        const bytes = new Uint8Array(Buffer.from(trimmed, "base64"));
        const leaves: Leaf[] = [];
        expandBytes(bytes, [{ decoder: "base64", path: "" }], (l) => leaves.push(l), 0);
        leaves.forEach(emit);
        return leaves.length > 0;
    });

/** The body as text, with JSON string escapes (`-`, `\"`), even doubled, undone. */
function unescapeJson(text: string): string {
    let previous = "";
    for (let i = 0; i < 4 && text !== previous; i++) {
        previous = text;
        text = text
            .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) =>
                String.fromCharCode(parseInt(hex, 16)),
            )
            .replace(/\\(["\\/])/g, "$1")
            .replace(/\\n/g, "\n")
            .replace(/\\t/g, "\t");
    }
    return text;
}

const raw: Format = (_, text) => [{ steps: [{ decoder: "utf8", path: "" }], value: text }];

const escaped: Format = (_, text) => {
    const unescaped = unescapeJson(text);
    return unescaped === text
        ? null
        : [{ steps: [{ decoder: "utf8 + JSON escapes", path: "" }], value: unescaped }];
};

/** Most structured first: the first that decodes a body and finds the canary names its format. */
export const FORMATS: ReadonlyArray<readonly [string, Format]> = [
    ["connect", connect],
    ["webchannel", webchannel],
    ["sse", sse],
    ["json", json],
    ["ndjson", ndjson],
    ["protobuf", protobuf],
    ["base64", base64],
    ["utf8", raw],
    ["utf8 + JSON escapes", escaped],
];

/**
 * The leaves of the messages of a stream in one format: one body for an HTTP response, a body
 * per frame for a WebSocket. `null` when no message is in that format.
 */
export function decodeLeaves(bodies: readonly Uint8Array[], format: Format): Leaf[] | null {
    let accepted = false;
    const leaves: Leaf[] = [];
    for (const body of bodies) {
        const decoded = format(body, utf8.decode(body));
        if (decoded === null) continue;
        accepted = true;
        leaves.push(...decoded);
    }
    return accepted ? leaves : null;
}

/** The formats a stream decodes in, most structured first. */
export function acceptedFormats(bodies: readonly Uint8Array[]): string[] {
    return FORMATS.filter(([, format]) => decodeLeaves(bodies, format) !== null).map(([n]) => n);
}

function key(steps: readonly Step[]): string {
    return JSON.stringify(steps);
}

/** Whether `inner` goes deeper than `outer` along the same path. */
function extends_(inner: readonly Step[], outer: readonly Step[]): boolean {
    if (inner.length < outer.length) return false;
    return outer.every((step, i) => {
        const other = inner[i]!;
        if (other.decoder !== step.decoder) return false;
        if (i < outer.length - 1) return other.path === step.path;
        return other.path === step.path
            ? inner.length > outer.length
            : other.path.startsWith(step.path) && /^[.[]/.test(other.path.slice(step.path.length));
    });
}

/** Where the canary sits in the leaves of one format: in single values, else across deltas. */
export function findInLeaves(leaves: readonly Leaf[], canary: string): Hit[] {
    const direct = new Map<string, Hit>();
    const byPath = new Map<string, { steps: readonly Step[]; text: string }>();
    for (const leaf of leaves) {
        const k = key(leaf.steps);
        if (leaf.value.includes(canary)) direct.set(k, { steps: leaf.steps, concatenated: false });
        const group = byPath.get(k) ?? { steps: leaf.steps, text: "" };
        group.text += leaf.value;
        byPath.set(k, group);
    }
    const hits = [...direct.values()];
    if (hits.length === 0) {
        for (const [k, group] of byPath) {
            if (!direct.has(k) && group.text.includes(canary)) {
                hits.push({ steps: group.steps, concatenated: true });
            }
        }
    }
    // A string holding JSON or base64 that holds the canary: keep the innermost value only.
    return hits.filter(
        (hit) => !hits.some((other) => other !== hit && extends_(other.steps, hit.steps)),
    );
}

/**
 * Where the canary sits in a stream: in the first format, most structured first, that decodes
 * it and finds the canary. `null` when no format finds it.
 */
export function locateCanary(bodies: readonly Uint8Array[], canary: string): Location | null {
    for (const [name, format] of FORMATS) {
        const leaves = decodeLeaves(bodies, format);
        if (leaves === null) continue;
        const hits = findInLeaves(leaves, canary);
        if (hits.length > 0) return { format: name, hits };
    }
    return null;
}

/** Id-like strings of a stream (no space, 6 to 120 characters), with where each sits. */
export function idCandidates(bodies: readonly Uint8Array[], format: string): Map<string, string> {
    const entry = FORMATS.find(([name]) => name === format);
    const ids = new Map<string, string>();
    for (const leaf of (entry && decodeLeaves(bodies, entry[1])) ?? []) {
        if (/^[\w.:-]{6,120}$/.test(leaf.value) && !ids.has(leaf.value)) {
            ids.set(leaf.value, formatSteps(leaf.steps));
        }
    }
    return ids;
}
