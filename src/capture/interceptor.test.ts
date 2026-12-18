import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { chatgptConversationEndpoint } from "../providers/chatgpt/conversation";
import { claudeCompletionEndpoint } from "../providers/claude/completion";
import { claudeTimelineEndpoint } from "../providers/claude/timeline";
import { parseText } from "./adapter-contract";
import type { CaptureMessage } from "./channel";
import {
    findEndpoint,
    installFetchInterceptor,
    installXhrInterceptor,
    type Captures,
    type RecordedStream,
} from "./interceptor";
import type { ParsedReply, ReplyEndpoint, StreamEnd } from "./types";

const URL_CONVERSATION = "https://chatgpt.com/backend-api/f/conversation";
const fixture = (name: string) =>
    readFileSync(new URL(`../../test/fixtures/chatgpt/${name}.sse`, import.meta.url), "utf8");

const abortError = (): Error => new DOMException("The user aborted a request.", "AbortError");

/** A response streaming `text` in small chunks, optionally erroring after `failAfter` chunks. */
function streamResponse(
    text: string,
    { status = 200, failAfter = Infinity, error = abortError } = {},
): Response {
    return bytesResponse(new TextEncoder().encode(text), { status, failAfter, error });
}

/**
 * A response streaming `bytes` in small chunks, optionally erroring after `failAfter` chunks, or
 * staying open once they are sent (`open`).
 */
function bytesResponse(
    bytes: Uint8Array,
    {
        status = 200,
        failAfter = Infinity,
        error = abortError as () => unknown,
        open = false,
        contentType = "text/event-stream",
    } = {},
): Response {
    let offset = 0;
    let chunks = 0;
    const body = new ReadableStream<Uint8Array>({
        pull(controller) {
            if (chunks++ >= failAfter) {
                controller.error(error());
            } else if (offset >= bytes.length) {
                // An open stream sends nothing more: its pull never resolves.
                if (open) return new Promise<void>(() => undefined);
                controller.close();
            } else {
                // Split inside multi-byte characters too.
                controller.enqueue(bytes.slice(offset, offset + 50));
                offset += 50;
            }
        },
    });
    return new Response(body, { status, headers: { "content-type": contentType } });
}

const chatgpt = (endpoint: ReplyEndpoint = chatgptConversationEndpoint): Captures => ({
    chatgpt: { endpoints: [endpoint] },
});

function setup(response: () => Response, captures: Captures = chatgpt()) {
    const original = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => response());
    const win = { fetch: original as typeof fetch, location: { href: "https://chatgpt.com/c/1" } };
    const messages: CaptureMessage[] = [];
    let clock = 1000;
    installFetchInterceptor(win, {
        captures,
        emit: (m) => messages.push(m),
        now: () => (clock += 500),
    });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
    return { win, original, messages, settle };
}

const post = { method: "POST", body: JSON.stringify({ action: "next", model: "auto" }) };

/** The reply `endpoint`'s parser reads from `text`: what the interceptor must pass on. */
function parsedReply(
    text: string,
    end: StreamEnd = "done",
    endpoint: ReplyEndpoint = chatgptConversationEndpoint,
    url = URL_CONVERSATION,
    body: string | null = post.body,
): ParsedReply {
    const outcome = parseText(
        endpoint,
        { url: new URL(url), method: "POST", body },
        text,
        Infinity,
        end,
    );
    if (outcome.kind !== "reply") throw new Error(`not a reply: ${outcome.reason}`);
    return outcome.reply;
}

/**
 * `parsedReply` of a stream the page stopped, but its output: the chunks the interceptor's branch
 * of the body had not read yet when the stream errored are lost.
 */
function stoppedReply(...args: Parameters<typeof parsedReply>): ParsedReply {
    return { ...parsedReply(...args), outputText: expect.any(String) };
}

describe("installFetchInterceptor", () => {
    it("emits one captured response per reply, with the latency", async () => {
        const { win, messages, settle } = setup(() => streamResponse(fixture("normal-reply")));
        const response = await win.fetch(URL_CONVERSATION, post);
        await response.text();
        await settle();

        expect(messages).toEqual([
            {
                type: "captured-response",
                payload: {
                    provider: "chatgpt",
                    ...parsedReply(fixture("normal-reply")),
                    latencyMs: 500,
                },
            },
        ]);
    });

    it("returns the original response and body to the page", async () => {
        const text = fixture("normal-reply");
        const { win, original, settle } = setup(() => streamResponse(text));
        const response = await win.fetch("/backend-api/conversation", post);

        expect(await response.text()).toBe(text);
        expect(response.headers.get("content-type")).toBe("text/event-stream");
        expect(original).toHaveBeenCalledWith("/backend-api/conversation", post);
        await settle();
    });

    it("captures replies the page never reads", async () => {
        const { win, messages, settle } = setup(() => streamResponse(fixture("normal-reply")));
        await win.fetch(URL_CONVERSATION, post);
        await settle();
        expect(messages).toHaveLength(1);
    });

    it("accepts Request objects", async () => {
        const { win, messages, settle } = setup(() => streamResponse(fixture("normal-reply")));
        await win.fetch(new Request(URL_CONVERSATION, post));
        await settle();
        expect(messages).toHaveLength(1);
    });

    it("reads the requested model from a Request body", async () => {
        const stream =
            'data: {"p": "", "o": "add", "v": {"message": {"id": "a", "author": {"role": "assistant"}, ' +
            '"content": {"content_type": "text", "parts": ["Hi"]}, "status": "finished_successfully", ' +
            '"metadata": {}, "recipient": "all"}}}\n\ndata: [DONE]\n\n';
        const { win, original, messages, settle } = setup(() => streamResponse(stream));
        const req = new Request(URL_CONVERSATION, {
            method: "POST",
            body: JSON.stringify({ model: "gpt-5-2-thinking" }),
        });
        await win.fetch(req);
        await settle();

        expect(original).toHaveBeenCalledWith(req);
        expect(messages[0]).toMatchObject({ payload: { rawModel: "gpt-5-2-thinking" } });
    });

    it("records the raw text of matched streams and how they ended", async () => {
        const text = fixture("normal-reply");
        const records: unknown[] = [];
        const original = async () => streamResponse(text);
        const win = { fetch: original as typeof fetch, location: { href: "https://chatgpt.com/" } };
        installFetchInterceptor(win, {
            captures: chatgpt(),
            emit: () => undefined,
            record: (stream) => records.push(stream),
        });
        await (await win.fetch(URL_CONVERSATION, post)).text();
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(records).toEqual([{ url: URL_CONVERSATION, end: "done", text, encoding: "text" }]);
    });

    it("leaves unmatched requests alone", async () => {
        const { win, original, messages, settle } = setup(() => new Response("{}"));
        const response = await win.fetch("https://chatgpt.com/backend-api/me");
        expect(await response.text()).toBe("{}");
        expect(original).toHaveBeenCalledTimes(1);
        await settle();
        expect(messages).toEqual([]);
    });

    it("captures replies the page aborts once complete, before [DONE]", async () => {
        // ChatGPT aborts its request as soon as `message_stream_complete` arrives.
        const text = fixture("normal-reply").split("data: [DONE]")[0]!;
        const chunks = Math.ceil(new TextEncoder().encode(text).length / 50);
        const { win, messages, settle } = setup(() => streamResponse(text, { failAfter: chunks }));
        const response = await win.fetch(URL_CONVERSATION, post);
        await response.text().catch(() => undefined);
        await settle();

        expect(messages).toHaveLength(1);
        expect(messages[0]).toMatchObject({
            type: "captured-response",
            payload: parsedReply(fixture("normal-reply")),
        });
    });

    it("captures replies stopped by the user as partial, timed until the stop", async () => {
        const text = fixture("aborted");
        const chunks = Math.ceil(new TextEncoder().encode(text).length / 50);
        const { win, messages, settle } = setup(() => streamResponse(text, { failAfter: chunks }));
        const response = await win.fetch(URL_CONVERSATION, post);
        await response.text().catch(() => undefined);
        await settle();

        expect(messages).toHaveLength(1);
        expect(messages[0]).toMatchObject({
            type: "captured-response",
            payload: { ...stoppedReply(text, "aborted"), partial: true, latencyMs: 500 },
        });
    });

    it("emits nothing for unfinished, failed or empty replies", async () => {
        const text = fixture("aborted");
        const chunks = Math.ceil(new TextEncoder().encode(text).length / 50);
        const networkError = () => new TypeError("network error");
        for (const make of [
            // Aborted before the assistant message.
            () => streamResponse(fixture("normal-reply"), { failAfter: 3 }),
            // Closed before the end, without abort.
            () => streamResponse(text),
            // Cut by the network.
            () => streamResponse(text, { failAfter: chunks, error: networkError }),
            () => streamResponse("Too many requests", { status: 429 }),
        ]) {
            const { win, messages, settle } = setup(make);
            const response = await win.fetch(URL_CONVERSATION, post);
            await response.text().catch(() => undefined);
            await settle();
            expect(messages).toEqual([]);
        }
    });

    it("propagates network errors to the page unchanged", async () => {
        const error = new TypeError("Failed to fetch");
        const { win } = setup(() => {
            throw error;
        });
        await expect(win.fetch(URL_CONVERSATION, post)).rejects.toBe(error);
    });

    it("reports parser exceptions as adapter failures without affecting the page", async () => {
        const broken: ReplyEndpoint = {
            ...chatgptConversationEndpoint,
            createParser: () => ({
                push: () => {
                    throw new Error("unexpected format");
                },
                finish: () => ({ kind: "skip", reason: "" }),
            }),
        };
        const text = fixture("normal-reply");
        const { win, messages, settle } = setup(() => streamResponse(text), chatgpt(broken));
        const response = await win.fetch(URL_CONVERSATION, post);

        expect(await response.text()).toBe(text);
        await settle();
        expect(messages).toEqual([
            { type: "adapter-failure", provider: "chatgpt", error: "unexpected format" },
        ]);
    });

    it("ignores endpoints that throw while matching", async () => {
        const throwing: ReplyEndpoint = {
            ...chatgptConversationEndpoint,
            path: {
                test: () => {
                    throw new Error("boom");
                },
            } as unknown as RegExp,
        };
        const { win, messages, settle } = setup(() => new Response("ok"), chatgpt(throwing));
        expect(await (await win.fetch(URL_CONVERSATION, post)).text()).toBe("ok");
        await settle();
        expect(messages).toEqual([]);
    });
});

describe("findEndpoint", () => {
    const loggedOut: ReplyEndpoint = { ...chatgptConversationEndpoint, path: /^\/unauth$/ };
    const listing: ReplyEndpoint = { ...loggedOut, method: "GET", path: /^\/list$/ };
    const captures: Captures = {
        chatgpt: { endpoints: [chatgptConversationEndpoint, loggedOut, listing] },
    };
    const find = (url: string, method = "POST") =>
        findEndpoint(captures, { url: new URL(url), method, body: null });

    it("matches the endpoints of the provider of the request host", () => {
        expect(find("https://chatgpt.com/unauth")).toEqual({
            provider: "chatgpt",
            endpoint: loggedOut,
        });
        expect(find("https://chat.openai.com/unauth")).toEqual({
            provider: "chatgpt",
            endpoint: loggedOut,
        });
    });

    it("defaults to POST and honours the endpoint method", () => {
        expect(find("https://chatgpt.com/unauth", "GET")).toBeNull();
        expect(find("https://chatgpt.com/list", "GET")).toEqual({
            provider: "chatgpt",
            endpoint: listing,
        });
        expect(find("https://chatgpt.com/list")).toBeNull();
    });

    it("ignores other hosts and providers without capture", () => {
        expect(find("https://evil.example/unauth")).toBeNull();
        expect(find("https://claude.ai/unauth")).toBeNull();
    });

    it("matches endpoints declaring their API host on that host only", () => {
        const api: ReplyEndpoint = { ...loggedOut, host: "api.example", path: /^\/stream$/ };
        const withApi: Captures = { chatgpt: { endpoints: [api] } };
        const at = (url: string) =>
            findEndpoint(withApi, { url: new URL(url), method: "POST", body: null });

        expect(at("https://api.example/stream")).toEqual({ provider: "chatgpt", endpoint: api });
        expect(at("https://chatgpt.com/stream")).toBeNull();
    });
});

describe("installFetchInterceptor on claude.ai", () => {
    const COMPLETION =
        "https://claude.ai/api/organizations/00000000-0000-4000-8000-0000000000aa/chat_conversations/00000000-0000-4000-8000-0000000000bb/completion";
    const claudeFixture = (name: string) =>
        readFileSync(new URL(`../../test/fixtures/claude/${name}.sse`, import.meta.url), "utf8");

    it("captures a recorded reply and one stopped by the user, flagged as partial", async () => {
        const stopped = claudeFixture("aborted");
        const chunks = Math.ceil(new TextEncoder().encode(stopped).length / 50);
        const responses = [
            () => streamResponse(claudeFixture("normal-reply")),
            () => streamResponse(stopped, { failAfter: chunks }),
        ];
        const { win, messages, settle } = setup(() => responses.shift()!(), {
            ...chatgpt(),
            claude: { endpoints: [claudeCompletionEndpoint] },
        });
        for (let i = 0; i < 2; i++) {
            const response = await win.fetch(COMPLETION, { method: "POST", body: "{}" });
            await response.text().catch(() => undefined);
        }
        await settle();

        const claude = [claudeCompletionEndpoint, COMPLETION, "{}"] as const;
        expect(messages).toEqual([
            {
                type: "captured-response",
                payload: {
                    provider: "claude",
                    ...parsedReply(claudeFixture("normal-reply"), "done", ...claude),
                    latencyMs: 500,
                },
            },
            {
                type: "captured-response",
                payload: expect.objectContaining({
                    provider: "claude",
                    ...stoppedReply(stopped, "aborted", ...claude),
                    partial: true,
                }),
            },
        ]);
    });
});

describe("installFetchInterceptor on claude.ai's timeline", () => {
    const TIMELINE =
        "https://claude.ai/claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/StreamTimeline";
    const timelineFixture = (name: string) =>
        new Uint8Array(
            readFileSync(new URL(`../../test/fixtures/claude/${name}.connect`, import.meta.url)),
        );
    const binary = (bytes: Uint8Array) => String.fromCharCode(...bytes);
    const timeline = [claudeTimelineEndpoint, TIMELINE, null] as const;
    const connect = { contentType: "application/connect+proto" };

    function setupTimeline(response: () => Response) {
        const records: RecordedStream[] = [];
        const original = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
            response(),
        );
        const win = {
            fetch: original as typeof fetch,
            location: { href: "https://claude.ai/new" },
        };
        const messages: CaptureMessage[] = [];
        installFetchInterceptor(win, {
            captures: { claude: { endpoints: [claudeTimelineEndpoint] } },
            emit: (m) => messages.push(m),
            now: () => 1000,
            record: (stream) => records.push(stream),
        });
        const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
        return { win, messages, records, settle };
    }

    it("captures a reply from the bytes as soon as it is complete, the stream still open", async () => {
        const bytes = timelineFixture("timeline-second-turn");
        const { win, messages, records, settle } = setupTimeline(() =>
            bytesResponse(bytes, { ...connect, open: true }),
        );
        const controller = new AbortController();
        const response = await win.fetch(TIMELINE, { method: "POST", signal: controller.signal });
        void response.body!.getReader().read();
        await settle();

        const reply = parsedReply(binary(bytes), "done", ...timeline);
        expect(messages).toEqual([
            {
                type: "captured-response",
                payload: { provider: "claude", ...reply, latencyMs: 0 },
            },
        ]);
        expect(reply.messageId).toMatch(/-hub-reply$/);
        expect(records).toEqual([]);
    });

    it("captures a stopped reply as partial and records the stream in base64", async () => {
        const bytes = timelineFixture("timeline-stopped");
        const { win, messages, records, settle } = setupTimeline(() =>
            bytesResponse(bytes, connect),
        );
        const response = await win.fetch(TIMELINE, { method: "POST" });
        await response.arrayBuffer();
        await settle();

        expect(messages).toEqual([
            {
                type: "captured-response",
                payload: expect.objectContaining({ provider: "claude", partial: true }),
            },
        ]);
        expect(records).toEqual([
            {
                url: TIMELINE,
                end: "done",
                text: Buffer.from(bytes).toString("base64"),
                encoding: "base64",
            },
        ]);
    });

    it("takes a stream the page aborted with its own reason as aborted: a partial reply", async () => {
        const bytes = timelineFixture("timeline-reply");
        const controller = new AbortController();
        // Cut before the reply is marked complete.
        const failAfter = Math.floor(bytes.length / 50 / 2) + 30;
        const own = () => {
            controller.abort("own");
            return "own";
        };
        const { win, messages, records, settle } = setupTimeline(() =>
            bytesResponse(bytes, { ...connect, failAfter, error: own }),
        );
        const response = await win.fetch(TIMELINE, { method: "POST", signal: controller.signal });
        await response.arrayBuffer().catch(() => undefined);
        await settle();

        expect(records.map((r) => r.end)).toEqual(["own"]);
        expect(messages).toEqual([
            {
                type: "captured-response",
                payload: expect.objectContaining({ provider: "claude", partial: true }),
            },
        ]);
    });
});

/**
 * An `XMLHttpRequest` the test drives: `respond` sets the headers, `load` streams the body in small
 * chunks, firing the events a browser fires. A new class per test, since the interceptor patches
 * its prototype.
 */
function fakeXhrClass() {
    return class FakeXhr extends EventTarget {
        static sent: FakeXhr[] = [];
        readyState = 0;
        status = 0;
        responseType: XMLHttpRequestResponseType = "";
        responseText = "";
        opened: unknown[] = [];
        body: unknown = undefined;

        open(...args: unknown[]) {
            this.opened = args;
            this.readyState = 1;
        }
        send(body?: unknown) {
            this.body = body;
            FakeXhr.sent.push(this);
        }
        getResponseHeader() {
            return "application/json";
        }
        private set(state: number) {
            this.readyState = state;
            this.dispatchEvent(new Event("readystatechange"));
        }
        respond(status = 200) {
            this.status = status;
            this.set(2);
        }
        load(text: string, { end = "load" as "load" | "abort" | "error" } = {}) {
            for (let i = 0; i < text.length; i += 50) {
                this.responseText += text.slice(i, i + 50);
                this.set(3);
                this.dispatchEvent(new Event("progress"));
            }
            if (end === "abort") this.responseText = "";
            this.set(4);
            this.dispatchEvent(new Event(end));
        }
    };
}

describe("installXhrInterceptor", () => {
    function setupXhr(captures: Captures = chatgpt()) {
        const FakeXhr = fakeXhrClass();
        const win = {
            XMLHttpRequest: FakeXhr as unknown as typeof XMLHttpRequest,
            location: { href: "https://chatgpt.com/c/1" },
        };
        const messages: CaptureMessage[] = [];
        const records: RecordedStream[] = [];
        let clock = 1000;
        installXhrInterceptor(win, {
            captures,
            emit: (m) => messages.push(m),
            now: () => (clock += 500),
            record: (stream) => records.push(stream),
        });
        const request = (url = "/backend-api/f/conversation", body: unknown = post.body) => {
            const xhr = new FakeXhr();
            xhr.open("post", url, true);
            xhr.send(body);
            return xhr;
        };
        return { FakeXhr, messages, records, request };
    }

    it("emits one captured response per reply, with the latency", () => {
        const text = fixture("normal-reply");
        const { messages, records, request } = setupXhr();
        const xhr = request();
        xhr.respond();
        xhr.load(text);

        expect(messages).toEqual([
            {
                type: "captured-response",
                payload: { provider: "chatgpt", ...parsedReply(text), latencyMs: 500 },
            },
        ]);
        expect(records).toEqual([{ url: URL_CONVERSATION, end: "done", text, encoding: "text" }]);
    });

    it("passes the page's calls through unchanged", () => {
        const { FakeXhr, request } = setupXhr();
        const xhr = request();
        expect(xhr.opened).toEqual(["post", "/backend-api/f/conversation", true]);
        expect(xhr.body).toBe(post.body);
        expect(FakeXhr.sent).toEqual([xhr]);
    });

    it("captures replies stopped by the user as partial, with what loaded before", () => {
        const text = fixture("aborted");
        const { messages, request } = setupXhr();
        const xhr = request();
        xhr.respond();
        xhr.load(text, { end: "abort" });

        expect(messages).toEqual([
            {
                type: "captured-response",
                payload: expect.objectContaining({
                    ...parsedReply(text, "aborted"),
                    partial: true,
                }),
            },
        ]);
    });

    it("emits nothing for unmatched, failed or non-text responses", () => {
        const { messages, records, request } = setupXhr();
        const unmatched = request("/backend-api/me");
        unmatched.respond();
        unmatched.load("{}");
        const failed = request();
        failed.respond(429);
        failed.load("Too many requests");
        const cut = request();
        cut.respond();
        cut.load(fixture("aborted"), { end: "error" });
        const blob = request();
        blob.responseType = "blob";
        blob.respond();
        blob.load(fixture("normal-reply"));

        expect(messages).toEqual([]);
        expect(records).toHaveLength(1);
    });

    it("reports parser exceptions as adapter failures", () => {
        const broken: ReplyEndpoint = {
            ...chatgptConversationEndpoint,
            createParser: () => ({
                push: () => {
                    throw new Error("unexpected format");
                },
                finish: () => ({ kind: "skip", reason: "" }),
            }),
        };
        const { messages, request } = setupXhr(chatgpt(broken));
        const xhr = request();
        xhr.respond();
        xhr.load(fixture("normal-reply"));

        expect(messages).toEqual([
            { type: "adapter-failure", provider: "chatgpt", error: "unexpected format" },
        ]);
    });
});
