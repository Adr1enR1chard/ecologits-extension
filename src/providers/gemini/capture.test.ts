import { describe, expect, it } from "vitest";
import { findEndpoint } from "../../capture/interceptor";
import type { CapturedRequest, ParseOutcome, StreamEnd } from "../../capture/types";
import { geminiStreamEndpoint } from "./capture";

const STREAM_URL =
    "https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate?bl=boq_gemini-web-uiserver_20261217.12_p0&f.sid=-1&hl=en&_reqid=1&rt=c";

const matches = (url: string, method: "GET" | "POST" = "POST") =>
    findEndpoint(
        { gemini: { endpoints: [geminiStreamEndpoint] } },
        { url: new URL(url), method, body: null },
    )?.endpoint === geminiStreamEndpoint;

const request: CapturedRequest = { url: new URL(STREAM_URL), method: "POST", body: null };

function parse(text: string, chunkSize = Infinity, end: StreamEnd = "done"): ParseOutcome {
    const parser = geminiStreamEndpoint.createParser(request);
    for (let i = 0; i < text.length; i += chunkSize) parser.push(text.slice(i, i + chunkSize));
    return parser.finish(end);
}

/** Google's chunked JSON: `)]}'`, then each line of envelopes behind its length. */
function chunked(...lines: unknown[][]): string {
    return (
        ")]}'\n\n" +
        lines
            .map((line) => `\n${JSON.stringify(line)}\n`)
            .map((chunk) => `${chunk.length}${chunk}`)
            .join("")
    );
}

/** A turn update, as JSPB: `fields[n - 1]` holds field `n`. */
function turn(fields: Record<number, unknown>): unknown[] {
    const array: unknown[] = [];
    for (const [index, value] of Object.entries(fields)) array[Number(index)] = value;
    return Array.from(array, (value) => value ?? null);
}

const envelope = (fields: Record<number, unknown>) => [
    "wrb.fr",
    null,
    JSON.stringify(turn(fields)),
];

interface Update {
    text?: string;
    final?: boolean;
    response?: string | null;
    model?: string;
    answerNow?: boolean;
}

/** One line holding a turn update. */
function update({ text, final = false, response = "r_1", model, answerNow }: Update): unknown[] {
    const fields: Record<number, unknown> = {};
    if (response !== null) fields[1] = ["c_1", response];
    if (text !== undefined) {
        const candidate = turn({ 0: "rc_1", 1: [text], 8: [final ? 2 : 1], 9: "en" });
        fields[4] = [candidate];
    }
    if (model !== undefined) fields[42] = model;
    const actions = [[[1001, "Try again", 1]]];
    fields[44] = answerNow ? [...actions, [[2, "Answer now"]]] : actions;
    return [envelope(fields)];
}

/** The first update: the ids and a token, in a trailing object. */
const opening = [
    ["wrb.fr", null, JSON.stringify([null, ["c_1", "r_1"], { 18: "r_1", 21: ["t"] }])],
];
const ending = [
    ["di", 42],
    ["af.httprm", 41, "-1", 5],
];

const reply = chunked(
    opening,
    update({ text: "Hel", model: "4 Hydrogen" }),
    update({ text: "Hello" }),
    update({ text: "Hello!", model: "4 Hydrogen" }),
    update({ text: "Hello!", model: "4 Hydrogen", final: true }),
    [["wrb.fr", null, JSON.stringify([null, ["c_1", "r_1"], { 11: ["Greetings"] }])]],
    ending,
    [["e", 4, null, null, 1234]],
);

describe("geminiStreamEndpoint matching", () => {
    it("matches the StreamGenerate POST on gemini.google.com", () => {
        expect(matches(STREAM_URL)).toBe(true);
    });

    it.each([
        STREAM_URL.replace("gemini.google.com", "evil.example"),
        STREAM_URL.replace("StreamGenerate", "StreamGenerates"),
        STREAM_URL.replace("assistant.lamda", "assistantXlamda"),
        "https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=NkpXw",
        "https://geminiweb-pa.clients6.google.com/v1/processSession?VER=8&RID=rpc&TYPE=xmlhttp",
    ])("ignores %s", (url) => {
        expect(matches(url)).toBe(false);
    });

    it("ignores a GET", () => {
        expect(matches(STREAM_URL, "GET")).toBe(false);
    });
});

describe("gemini parser", () => {
    it("reads the whole text, model and response id (without `r_`) of the final update", () => {
        expect(parse(reply)).toEqual({
            kind: "reply",
            reply: {
                rawModel: "4 Hydrogen",
                outputText: "Hello!",
                reasoningText: null,
                hiddenReasoning: false,
                messageId: "1",
                partial: false,
            },
        });
    });

    it("decodes lines split at any point", () => {
        expect(parse(reply, 7)).toEqual(parse(reply));
        expect(parse(reply, 1)).toEqual(parse(reply));
    });

    it("reads a last line the stream does not end with a line feed", () => {
        const stream = chunked(update({ text: "Hi", final: true })).trimEnd();
        expect(parse(stream)).toMatchObject({ kind: "reply", reply: { outputText: "Hi" } });
    });

    it("ignores the updates after the final one", () => {
        const next = update({ text: "Greetings", response: "r_2", model: "4 Neon" });
        expect(parse(reply + chunked(next).slice(")]}'\n\n".length))).toMatchObject({
            reply: { outputText: "Hello!", rawModel: "4 Hydrogen", messageId: "1" },
        });
    });

    it("keeps the model and id when later updates omit them", () => {
        const stream = chunked(
            update({ text: "Hi", model: "4 Hydrogen" }),
            update({ text: "Hi!", response: null, final: true }),
        );
        expect(parse(stream)).toMatchObject({
            reply: { outputText: "Hi!", rawModel: "4 Hydrogen", messageId: "1" },
        });
    });

    it("leaves the model null when no update carries it", () => {
        expect(parse(chunked(update({ text: "Hi", final: true })))).toMatchObject({
            reply: { rawModel: null },
        });
    });

    it("flags hidden reasoning when the turn offers to skip the thinking", () => {
        const stream = chunked(
            update({ text: "Hel", model: "4 Neon", answerNow: true }),
            update({ text: "Hello!", final: true }),
        );
        expect(parse(stream)).toMatchObject({
            reply: { outputText: "Hello!", reasoningText: null, hiddenReasoning: true },
        });
    });

    it("captures a stream aborted before the final update as partial", () => {
        const aborted = chunked(opening, update({ text: "Hel", model: "4 Hydrogen" }));
        expect(parse(aborted, Infinity, "aborted")).toMatchObject({
            kind: "reply",
            reply: { outputText: "Hel", partial: true, messageId: "1" },
        });
    });

    it.each<StreamEnd>(["done", "failed"])(
        "skips a stream that ended (%s) before the final update",
        (end) => {
            const cut = chunked(update({ text: "Hel" }));
            expect(parse(cut, Infinity, end)).toEqual({
                kind: "skip",
                reason: "stream ended before the final update",
            });
        },
    );

    it("does not close the reply on a final update without text", () => {
        const empty = chunked(
            update({ text: "", final: true }),
            update({ text: "Hi", final: true }),
        );
        expect(parse(empty)).toMatchObject({ reply: { outputText: "Hi" } });
    });

    it("skips an aborted stream without text", () => {
        expect(parse(chunked(opening), Infinity, "aborted")).toEqual({
            kind: "skip",
            reason: "no assistant reply",
        });
    });

    it("ignores other envelopes, malformed turns and malformed lines", () => {
        const noise =
            "garbage\n" +
            chunked(
                ending,
                [["wrb.fr", null, "not json"]],
                [["wrb.fr", null, null]],
                [["wrb.fr", null, '{"4":[["rc_1",["x"],null,null,null,null,null,null,[2]]]}']],
                [
                    [
                        "wrb.fr",
                        null,
                        "[null,null,null,null,[[1,[42],null,null,null,null,null,null,[2]]]]",
                    ],
                ],
                [42, "wrb.fr"],
            ).slice(")]}'\n\n".length);
        expect(parse(noise + reply + noise)).toEqual(parse(reply));
    });
});
