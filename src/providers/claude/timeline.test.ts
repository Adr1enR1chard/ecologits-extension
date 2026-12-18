import { gzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { binaryString } from "../../capture/decoders/connect";
import { findEndpoint } from "../../capture/interceptor";
import type { CapturedRequest, ParseOutcome, StreamEnd } from "../../capture/types";
import { claudeTimelineEndpoint } from "./timeline";

const TIMELINE_URL =
    "https://claude.ai/claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/StreamTimeline";

const request = (overrides: Partial<CapturedRequest> = {}): CapturedRequest => ({
    url: new URL(TIMELINE_URL),
    method: "POST",
    body: null,
    ...overrides,
});

const matches = (req: CapturedRequest) =>
    findEndpoint({ claude: { endpoints: [claudeTimelineEndpoint] } }, req)?.endpoint ===
    claudeTimelineEndpoint;

type Value = number | string | Uint8Array;

function varint(value: number): number[] {
    const bytes: number[] = [];
    while (value >= 0x80) {
        bytes.push((value % 0x80) | 0x80);
        value = Math.floor(value / 0x80);
    }
    return [...bytes, value];
}

/** A protobuf message of `[field, value]` pairs: numbers as varints, the rest length-delimited. */
function proto(...fields: [number, Value][]): Uint8Array {
    const bytes = fields.flatMap(([number, value]) => {
        if (typeof value === "number") return [...varint(number * 8), ...varint(value)];
        const data = typeof value === "string" ? new TextEncoder().encode(value) : value;
        return [...varint(number * 8 + 2), ...varint(data.length), ...data];
    });
    return Uint8Array.from(bytes);
}

/** A Connect envelope of `payload`, gzipped under `compressed`. */
function envelope(payload: Uint8Array, { compressed = false, trailer = false } = {}): string {
    const data = compressed ? gzipSync(payload) : payload;
    const header = new Uint8Array(5);
    header[0] = (compressed ? 1 : 0) | (trailer ? 2 : 0);
    new DataView(header.buffer).setUint32(1, data.length);
    return binaryString(header) + binaryString(data);
}

/** A stream event `{ 1: event }`, as an envelope. */
const event = (fields: [number, Value][], options?: { compressed?: boolean }) =>
    envelope(proto([1, proto(...fields)]), options);

/** An update of the conversation, its messages, groups and blocks: event field 1. */
const update = (...fields: [number, Value][]) => event([[1, proto(...fields)]]);

const conversation = (model = "claude-opus-5-5") =>
    [2, proto([6, proto([2, model])], [7, "prompt-1"])] as [number, Value];
const message = (id: string, role: number, done?: { reason: number }) =>
    [
        3,
        proto(
            [1, id],
            [3, role],
            [11, "prompt-1"],
            ...(done
                ? ([
                      [6, 1],
                      [7, done.reason],
                  ] as [number, Value][])
                : []),
        ),
    ] as [number, Value];
const group = (id: string, messageId: string) =>
    [4, proto([1, id], [2, messageId])] as [number, Value];
const block = (id: string, groupId: string, kind: number, text?: string) =>
    [
        5,
        proto(
            [1, id],
            [2, groupId],
            ...(text === undefined ? [] : ([[9, text]] as [number, Value][])),
            [10, proto([1, kind])],
        ),
    ] as [number, Value];
const delta = (blockId: string, text: string) => event([[2, proto([1, blockId], [2, text])]]);

const keepAlive = event([[6, proto([1, 3])]]);
const trailer = envelope(new TextEncoder().encode('{"metadata":{}}'), { trailer: true });

const START =
    keepAlive +
    update(conversation(), message("prompt-1", 1, { reason: 1 })) +
    event([[1, proto(conversation(), message("reply-1", 2), group("g-think", "reply-1"))]], {
        compressed: true,
    }) +
    update(block("b-think", "g-think", 1)) +
    update(group("g-text", "reply-1"), block("b-text", "g-text", 2, "Hel")) +
    delta("b-text", "lo") +
    update(block("b-text", "g-text", 2, "Hello, wor")) +
    delta("b-text", "ld");
const COMPLETE = update(message("reply-1", 2, { reason: 1 }));
const STOPPED = update(message("reply-1", 2, { reason: 10 }));

function parse(text: string, end: StreamEnd = "done", chunkSize = Infinity): ParseOutcome {
    const parser = claudeTimelineEndpoint.createParser(request());
    for (let i = 0; i < text.length; i += chunkSize) parser.push(text.slice(i, i + chunkSize));
    return parser.finish(end);
}

const reply = {
    rawModel: "claude-opus-5-5",
    outputText: "Hello, world",
    reasoningText: null,
    hiddenReasoning: true,
    messageId: "prompt-1-hub-reply",
    partial: false,
};

describe("claudeTimelineEndpoint matching", () => {
    it("matches POST StreamTimeline", () => {
        expect(matches(request())).toBe(true);
    });

    it.each([
        TIMELINE_URL.replace("StreamTimeline", "GetTimeline"),
        TIMELINE_URL.replace("claude.ai", "evil.example"),
    ])("ignores %s", (url) => {
        expect(matches(request({ url: new URL(url) }))).toBe(false);
    });

    it("ignores non-POST requests", () => {
        expect(matches(request({ method: "GET" }))).toBe(false);
    });

    it("is read as bytes", () => {
        expect(claudeTimelineEndpoint.binary).toBe(true);
    });
});

describe("claudeTimelineEndpoint parsing", () => {
    it("reads the reply once its message is complete, however the stream ended", () => {
        const text = START + COMPLETE + trailer;
        for (const end of ["done", "aborted", "failed"] as const) {
            expect(parse(text, end)).toEqual({ kind: "reply", reply });
        }
    });

    it("decodes envelopes split anywhere", () => {
        expect(parse(START + COMPLETE, "done", 1)).toEqual({ kind: "reply", reply });
    });

    it("keys the reply by its prompt, as the page's turn key, else by its own id", () => {
        const orphan =
            update(conversation(), [3, proto([1, "reply-2"], [3, 2])]) +
            update(group("g", "reply-2"), block("b", "g", 2, "Hi")) +
            update([3, proto([1, "reply-2"], [3, 2], [6, 1], [7, 1])]);
        expect(parse(orphan)).toMatchObject({ reply: { messageId: "reply-2-hub-reply" } });
    });

    it("reads a reply stopped by the user as partial, however the stream ended", () => {
        for (const end of ["done", "aborted", "failed"] as const) {
            expect(parse(START + STOPPED + trailer, end)).toEqual({
                kind: "reply",
                reply: { ...reply, partial: true },
            });
        }
    });

    it("reads an unfinished reply as partial only when the page aborted the stream", () => {
        expect(parse(START, "aborted")).toEqual({
            kind: "reply",
            reply: { ...reply, partial: true },
        });
        expect(parse(START, "done")).toMatchObject({ kind: "skip" });
        expect(parse(START, "failed")).toMatchObject({ kind: "skip" });
    });

    it("hands each complete reply over once with take, while the stream stays open", () => {
        const parser = claudeTimelineEndpoint.createParser(request());
        parser.push(START);
        expect(parser.take!()).toEqual([]);
        parser.push(COMPLETE);
        expect(parser.take!()).toEqual([reply]);
        parser.push(COMPLETE + keepAlive);
        expect(parser.take!()).toEqual([]);
        expect(parser.finish("aborted")).toMatchObject({ kind: "skip" });
    });

    it("ignores the conversation's history: messages complete when first seen", () => {
        const history =
            update(conversation(), message("reply-0", 2, { reason: 1 })) +
            update(group("g-0", "reply-0"), block("b-0", "g-0", 2, "Earlier reply"));
        expect(parse(history + trailer, "aborted")).toMatchObject({ kind: "skip" });
        expect(parse(history + START + COMPLETE)).toEqual({ kind: "reply", reply });
    });

    it("skips a reply stopped before any text", () => {
        const text = update(conversation(), message("reply-1", 2)) + STOPPED;
        expect(parse(text)).toMatchObject({ kind: "skip" });
    });

    it("returns the thinking when a thinking block streams text", () => {
        const text = START + update(block("b-think", "g-think", 1, "Let me think")) + COMPLETE;
        expect(parse(text)).toEqual({
            kind: "reply",
            reply: { ...reply, reasoningText: "Let me think", hiddenReasoning: false },
        });
    });

    it("skips bytes that are no envelope before the stream", () => {
        expect(parse("not a stream\n" + START + COMPLETE)).toEqual({ kind: "reply", reply });
    });
});
