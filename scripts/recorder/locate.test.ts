import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { encodeVarint } from "../fixtures/protobuf-tree";
import { acceptedFormats, formatSteps, idCandidates, locateCanary, type Location } from "./locate";
import { generalisePaths } from "./paths";

const CANARY = "ECOLOGITS-7Q4KZ2";
const bytes = (text: string) => new TextEncoder().encode(text);

function concat(...parts: Uint8Array[]): Uint8Array {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let pos = 0;
    for (const part of parts) {
        out.set(part, pos);
        pos += part.length;
    }
    return out;
}

/** A length-delimited protobuf field. */
function field(number: number, value: string | Uint8Array): Uint8Array {
    const data = typeof value === "string" ? bytes(value) : value;
    return concat(encodeVarint(number * 8 + 2), encodeVarint(data.length), data);
}

function varintField(number: number, value: number): Uint8Array {
    return concat(encodeVarint(number * 8), encodeVarint(value));
}

/** A Connect envelope. */
function envelope(payload: Uint8Array, flags = 0): Uint8Array {
    const header = new Uint8Array(5);
    header[0] = flags;
    new DataView(header.buffer).setUint32(1, payload.length);
    return concat(header, payload);
}

const base64 = (data: Uint8Array) => Buffer.from(data).toString("base64");

/** `connect › protobuf 1.2` and whether concatenated, for each hit. */
function summary(location: Location | null) {
    return (
        location && {
            format: location.format,
            hits: location.hits.map((h) => [formatSteps(h.steps), h.concatenated]),
        }
    );
}

describe("locateCanary", () => {
    it("finds a delta field across Connect envelopes", () => {
        const delta = (text: string) =>
            envelope(concat(varintField(3, 1), field(1, field(2, text))));
        const body = concat(
            delta("ECOLO"),
            delta("GITS-7Q"),
            delta("4KZ2 and more"),
            envelope(bytes("{}"), 2),
        );
        expect(summary(locateCanary([body], CANARY))).toEqual({
            format: "connect",
            hits: [["connect › protobuf 1.2", true]],
        });
    });

    it("reads gzipped Connect envelopes and a last one cut short", () => {
        const message = field(4, `reply ${CANARY}`);
        const body = concat(
            envelope(new Uint8Array(gzipSync(message)), 1),
            envelope(message).subarray(0, 7),
        );
        expect(summary(locateCanary([body], CANARY))).toEqual({
            format: "connect",
            hits: [["connect › protobuf 4", false]],
        });
    });

    it("finds a field of the base64 protobuf messages of a WebChannel back channel", () => {
        const update = (text: string) =>
            base64(field(2, field(7, concat(varintField(1, 1), field(1, field(5, text))))));
        const batch = JSON.stringify([
            [1, ["noop"]],
            [2, [update(`Sure: ${CANARY}`)]],
        ]);
        const body = bytes(`${batch.length}\n${batch}`);
        expect(summary(locateCanary([body], CANARY))).toEqual({
            format: "webchannel",
            hits: [["webchannel [0] › base64 › protobuf 2.7.1.5", false]],
        });
    });

    it("finds deltas of SSE events, keyed by event name", () => {
        const event = (text: string) =>
            `event: content_block_delta\ndata: ${JSON.stringify({ delta: { text } })}\n\n`;
        const body = bytes(
            "event: ping\ndata: {}\n\n" + event("ECOLOGITS") + event("-7Q4KZ2") + event("!"),
        );
        expect(summary(locateCanary([body], CANARY))).toEqual({
            format: "sse",
            hits: [["sse content_block_delta › json .delta.text", true]],
        });
    });

    it("finds a value in NDJSON lines", () => {
        const body = bytes(`{"type":"start"}\n{"type":"text","v":["x","${CANARY}"]}\n`);
        expect(summary(locateCanary([body], CANARY))).toEqual({
            format: "ndjson",
            hits: [["ndjson .v[1]", false]],
        });
    });

    it("finds JSON nested in a JSON string, behind an XSSI prefix and length lines", () => {
        const inner = JSON.stringify([null, [[`Answer: ${CANARY}`]]]);
        const chunk = JSON.stringify([["wrb.fr", null, inner]]);
        const body = bytes(`)]}'\n\n${chunk.length}\n${chunk}\n25\n[["di",42],["af.httprm"]]\n`);
        expect(summary(locateCanary([body], CANARY))).toEqual({
            format: "ndjson",
            hits: [["ndjson [0][2] › json [1][0][0]", false]],
        });
    });

    it("finds a field of a whole JSON body", () => {
        const body = bytes(JSON.stringify({ message: { content: [{ text: CANARY }] } }));
        expect(summary(locateCanary([body], CANARY))).toEqual({
            format: "json",
            hits: [["json .message.content[0].text", false]],
        });
    });

    it("finds a field of a binary protobuf body", () => {
        const body = concat(varintField(1, 150), field(3, field(1, `x ${CANARY}`)));
        expect(summary(locateCanary([body], CANARY))).toEqual({
            format: "protobuf",
            hits: [["protobuf 3.1", false]],
        });
    });

    it("decodes a base64 body", () => {
        const body = bytes(base64(field(2, CANARY)));
        expect(summary(locateCanary([body], CANARY))).toEqual({
            format: "base64",
            hits: [["base64 › protobuf 2", false]],
        });
    });

    it("finds the canary in raw text, then with JSON escapes undone", () => {
        expect(summary(locateCanary([bytes(`<p>${CANARY}</p>`)], CANARY))).toEqual({
            format: "utf8",
            hits: [["utf8", false]],
        });
        const escaped = bytes('<script>x = "ECOLOGITS\\u002d7Q4KZ2"</script>');
        expect(summary(locateCanary([escaped], CANARY))).toEqual({
            format: "utf8 + JSON escapes",
            hits: [["utf8 + JSON escapes", false]],
        });
    });

    it("decodes each WebSocket frame on its own", () => {
        const frames = [bytes('{"delta":"ECOLOGITS-"}'), bytes('{"delta":"7Q4KZ2"}')];
        expect(summary(locateCanary(frames, CANARY))).toEqual({
            format: "json",
            hits: [["json .delta", true]],
        });
    });

    it("returns null without the canary", () => {
        expect(locateCanary([bytes('data: {"text":"ECOLOGITS"}\n\n')], CANARY)).toBeNull();
        expect(locateCanary([], CANARY)).toBeNull();
    });

    it("does not read text as Connect or protobuf", () => {
        expect(acceptedFormats([bytes('{"a":"b"}')])).toEqual(["json", "ndjson", "utf8"]);
    });
});

describe("idCandidates", () => {
    it("lists id-like strings with their path", () => {
        const body = bytes(
            JSON.stringify({ uuid: "0b1c2d3e-0000-4000-8000-000000000001", text: "a b c" }),
        );
        expect([...idCandidates([body], "json")]).toEqual([
            ["0b1c2d3e-0000-4000-8000-000000000001", "json .uuid"],
        ]);
    });
});

describe("generalisePaths", () => {
    it("replaces the segments that differ, and ids", () => {
        expect(
            generalisePaths([
                "/api/organizations/0b1c2d3e-0000-4000-8000-000000000001/chat_conversations/abc/completion",
                "/api/organizations/0b1c2d3e-0000-4000-8000-000000000001/chat_conversations/def/completion",
            ]),
        ).toEqual(["^/api/organizations/[^/]+/chat_conversations/[^/]+/completion$"]);
    });

    it("keeps fixed paths, escaped, and groups paths by depth", () => {
        expect(
            generalisePaths([
                "/v1/processSession",
                "/claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/StreamTimeline",
            ]),
        ).toEqual([
            "^/v1/processSession$",
            "^/claudeai-rpc/anthropic\\.bard\\.api\\.v1alpha\\.ConversationService/StreamTimeline$",
        ]);
    });
});
