import { Window as HappyWindow } from "happy-dom";
import { afterEach, describe, expect, it } from "vitest";
import { matchMessages, findCarriers } from "../analyse";
import { decodeExchange } from "../network";
import { installHook } from "./hook";
import { NET_EVENT, READY_EVENT, type NetEvent, type RecordedExchange } from "./protocol";

const windows: HappyWindow[] = [];
afterEach(async () => {
    for (const window of windows.splice(0)) await window.happyDOM.close();
});

type HookWindow = Window & typeof globalThis;

/** A page with the hook installed over the given fetch, and the events it reports. */
function page(fetch: typeof globalThis.fetch, setup?: (window: HookWindow) => void) {
    const window = new HappyWindow({ url: "https://chat.example/" }) as unknown as HookWindow;
    windows.push(window as unknown as HappyWindow);
    window.fetch = fetch;
    setup?.(window);
    const events: NetEvent[] = [];
    window.document.addEventListener(NET_EVENT, (event) =>
        events.push(JSON.parse((event as CustomEvent<string>).detail) as NetEvent),
    );
    installHook(window);
    window.document.dispatchEvent(new window.CustomEvent(READY_EVENT));
    return { window, events };
}

const text = (data: string) => Buffer.from(data, "base64").toString();
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

function streamed(parts: string[], error?: Error): Response {
    const encoder = new TextEncoder();
    const queue = [...parts];
    return new Response(
        // An error drops the chunks still queued, unread: it comes later, as on the network.
        new ReadableStream({
            async pull(controller) {
                const part = queue.shift();
                if (part !== undefined) return controller.enqueue(encoder.encode(part));
                await new Promise((resolve) => setTimeout(resolve, 5));
                if (error) controller.error(error);
                else controller.close();
            },
        }),
        { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
    );
}

describe("the recorder's hook", () => {
    it("records a fetch, its body chunk by chunk and its end, and leaves the page its body", async () => {
        const { window, events } = page(async () => streamed(["data: a\n\n", "data: b\n\n"]));
        const response = await window.fetch("/api/chat", { method: "post", body: '{"q":1}' });
        expect(await response.text()).toBe("data: a\n\ndata: b\n\n");
        await settle();

        expect(events.map((e) => e.kind)).toEqual(["request", "response", "chunk", "chunk", "end"]);
        const [request, response_, first, , end] = events;
        expect(request).toMatchObject({
            transport: "fetch",
            method: "POST",
            url: "https://chat.example/api/chat",
        });
        expect(text((request as { body: string }).body)).toBe('{"q":1}');
        expect(response_).toMatchObject({ status: 200, mimeType: "text/event-stream" });
        expect(text((first as { data: string }).data)).toBe("data: a\n\n");
        expect(end).toMatchObject({ end: "load" });
    });

    it("ends an aborted stream as abort, after the chunks that arrived", async () => {
        const abort = Object.assign(new Error("The user aborted a request."), {
            name: "AbortError",
        });
        const { window, events } = page(async () => streamed(["partial"], abort));
        const response = await window.fetch("https://chat.example/api/chat");
        await response.text().catch(() => undefined);
        await settle();
        expect(events.filter((e) => e.kind === "chunk")).toHaveLength(1);
        expect(events.at(-1)).toMatchObject({ kind: "end", end: "abort" });
    });

    it("ends a stream the page cancelled with a reason of its own as abort", async () => {
        const controller = new AbortController();
        const reason = new Error("own");
        const { window, events } = page(async () => {
            controller.abort(reason);
            return streamed(["partial"], reason);
        });
        const response = await window.fetch("https://chat.example/api/chat", {
            signal: controller.signal,
        });
        await response.text().catch(() => undefined);
        await settle();
        expect(events.at(-1)).toMatchObject({ kind: "end", end: "abort" });
    });

    it("buffers what happens before the agent is ready", async () => {
        const window = new HappyWindow({ url: "https://chat.example/" }) as unknown as HookWindow;
        windows.push(window as unknown as HappyWindow);
        window.fetch = async () => streamed(["x"]);
        installHook(window);
        await (await window.fetch("/early")).text();
        await settle();
        const events: string[] = [];
        window.document.addEventListener(NET_EVENT, (event) =>
            events.push((event as CustomEvent<string>).detail),
        );
        window.document.dispatchEvent(new window.CustomEvent(READY_EVENT));
        expect(events.map((e) => (JSON.parse(e) as NetEvent).kind)).toEqual([
            "request",
            "response",
            "chunk",
            "end",
        ]);
    });

    it("records WebSocket frames both ways", async () => {
        class FakeSocket extends EventTarget {
            static readonly CLOSED = 3;
            readonly url: string;
            sent: unknown[] = [];
            constructor(url: string | URL) {
                super();
                this.url = String(url);
            }
            send(data: unknown) {
                this.sent.push(data);
            }
        }
        const { window, events } = page(
            async () => new Response(),
            (window) => {
                window.WebSocket = FakeSocket as unknown as typeof WebSocket;
            },
        );
        const socket = new window.WebSocket("wss://chat.example/ws") as unknown as FakeSocket;
        socket.send("hello");
        socket.dispatchEvent(new MessageEvent("message", { data: "reply" }));
        socket.dispatchEvent(new Event("close"));
        expect(socket.sent).toEqual(["hello"]);
        expect(events.map((e) => e.kind)).toEqual(["request", "sent", "chunk", "end"]);
        expect(events[0]).toMatchObject({ transport: "WebSocket", url: "wss://chat.example/ws" });
        expect(text((events[2] as { data: string }).data)).toBe("reply");
        expect(events[3]).toMatchObject({ end: "closed" });
    });
});

describe("the analysis of a recording", () => {
    const exchange = (end: RecordedExchange["end"], endedAt: number | null) =>
        decodeExchange({
            id: "1-1",
            url: "https://chat.example/api/chat",
            method: "POST",
            transport: "fetch",
            startedAt: 0,
            requestBody: null,
            status: 200,
            mimeType: "text/plain",
            chunks: [
                { at: 10, data: Buffer.from("ECOLOGITS-").toString("base64") },
                { at: 20, data: Buffer.from("AB23CD and more").toString("base64") },
            ],
            sent: [],
            end,
            endedAt,
        });

    it("finds when the canary arrived, and how the stream had ended when the scenario did", () => {
        const [carrier] = findCarriers([exchange("abort", 500)], "ECOLOGITS-AB23CD", 100);
        expect(carrier).toMatchObject({ canaryAt: 20, endAtReply: "open" });
        expect(carrier?.exchange.end).toBe("abort");
        expect(findCarriers([exchange("load", 50)], "ECOLOGITS-AB23CD", 100)[0]?.endAtReply).toBe(
            "load",
        );
    });

    it("finds the message element: the nearest ancestor with an attribute the stream holds", () => {
        const messages = matchMessages(
            [
                { selector: "p", attributes: { class: "x" } },
                { selector: "div.turn", attributes: { "data-id": "msg_9f8e7d6c5b" } },
                { selector: "main", attributes: { id: "main-content" } },
            ],
            new Map([["msg_9f8e7d6c5b", "[0].message.id"]]),
        );
        expect(messages).toEqual([
            expect.objectContaining({
                depth: 1,
                attribute: "data-id",
                streamPath: "[0].message.id",
            }),
        ]);
    });
});
