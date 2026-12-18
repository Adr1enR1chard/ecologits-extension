import type { CDPSession } from "@playwright/test";

/**
 * Records the page's requests and responses over the DevTools protocol (`Network` domain):
 * fetch, XHR and EventSource bodies as they stream (`Network.streamResourceContent`, then the
 * `data` of each `Network.dataReceived`), and WebSocket frames. Requests of workers and of
 * other frames are not seen.
 */

export interface Chunk {
    /** `Date.now()` when it arrived. */
    at: number;
    data: Uint8Array;
}

/**
 * How an exchange ended: `load` (the body was read to its end), `abort` (the page cancelled
 * it), `failed: <error>`, `closed` (a WebSocket), or `open` while it goes on.
 */
export type End = "load" | "abort" | `failed: ${string}` | "closed" | "open";

export interface Exchange {
    id: string;
    url: URL;
    method: string;
    /** `fetch`, `XHR`, `EventSource`, `WebSocket`, or the DevTools resource type. */
    transport: string;
    startedAt: number;
    requestBody: Uint8Array | null;
    status: number | null;
    mimeType: string | null;
    /** Response body chunks, or received WebSocket frames. */
    chunks: Chunk[];
    /** Sent WebSocket frames. */
    sent: Chunk[];
    end: End;
    endedAt: number | null;
}

/** Resource types whose bodies are recorded: what a page script may stream. */
const RECORDED = new Set(["XHR", "Fetch", "EventSource", "Other"]);
const TRANSPORTS: Record<string, string> = { Fetch: "fetch", XHR: "XHR" };

interface RequestWillBeSent {
    requestId: string;
    type?: string;
    request: {
        url: string;
        method: string;
        postData?: string;
        hasPostData?: boolean;
        postDataEntries?: { bytes?: string }[];
    };
}

interface WebSocketFrame {
    requestId: string;
    response: { opcode: number; payloadData: string };
}

const fromBase64 = (text: string) => new Uint8Array(Buffer.from(text, "base64"));

export class NetworkRecorder {
    readonly exchanges = new Map<string, Exchange>();
    /** Pending protocol calls, awaited by `settle`. */
    private readonly pending = new Set<Promise<unknown>>();
    /** Requests whose body streams: their chunks come from `dataReceived`. */
    private readonly streaming = new Set<string>();
    /** Requests whose body was read whole once they ended: chunks arriving late are dropped. */
    private readonly readWhole = new Set<string>();

    private stopped = false;

    constructor(private readonly cdp: CDPSession) {}

    /** Records nothing more: the exchanges keep their state. */
    stop(): void {
        this.stopped = true;
    }

    async start(): Promise<void> {
        const cdp = this.cdp;
        cdp.on("Network.requestWillBeSent", (event: RequestWillBeSent) => this.onRequest(event));
        cdp.on("Network.responseReceived", (event) => {
            const exchange = this.exchanges.get(event.requestId);
            if (!exchange) return;
            exchange.status = event.response.status;
            exchange.mimeType = event.response.mimeType;
            this.track(
                cdp
                    .send("Network.streamResourceContent", { requestId: event.requestId })
                    .then(({ bufferedData }) => {
                        this.streaming.add(event.requestId);
                        if (bufferedData) this.push(exchange, fromBase64(bufferedData));
                    }),
            );
        });
        cdp.on("Network.dataReceived", (event) => {
            const exchange = this.exchanges.get(event.requestId);
            if (exchange && event.data) this.push(exchange, fromBase64(event.data));
        });
        cdp.on("Network.loadingFinished", (event) => {
            const exchange = this.exchanges.get(event.requestId);
            if (!exchange) return;
            this.finish(exchange, "load");
            // Not streamed (it ended before `streamResourceContent` was answered): read it whole.
            if (!this.streaming.has(event.requestId) || exchange.chunks.length === 0) {
                this.readWhole.add(event.requestId);
                this.track(
                    cdp
                        .send("Network.getResponseBody", { requestId: event.requestId })
                        .then(({ body, base64Encoded }) => {
                            const data = base64Encoded ? fromBase64(body) : Buffer.from(body);
                            exchange.chunks = [
                                { at: exchange.endedAt!, data: new Uint8Array(data) },
                            ];
                        }),
                );
            }
        });
        cdp.on("Network.loadingFailed", (event) => {
            const exchange = this.exchanges.get(event.requestId);
            if (exchange)
                this.finish(exchange, event.canceled ? "abort" : `failed: ${event.errorText}`);
        });
        cdp.on("Network.webSocketCreated", (event) => {
            this.exchanges.set(
                event.requestId,
                this.exchange(event.requestId, event.url, "GET", "WebSocket"),
            );
        });
        cdp.on("Network.webSocketFrameReceived", (event: WebSocketFrame) =>
            this.onFrame(event, "chunks"),
        );
        cdp.on("Network.webSocketFrameSent", (event: WebSocketFrame) =>
            this.onFrame(event, "sent"),
        );
        cdp.on("Network.webSocketClosed", (event) => {
            const exchange = this.exchanges.get(event.requestId);
            if (exchange) this.finish(exchange, "closed");
        });
        await cdp.send("Network.enable", {
            maxTotalBufferSize: 512 * 1024 * 1024,
            maxResourceBufferSize: 128 * 1024 * 1024,
        });
    }

    /** Waits for the protocol calls in flight: bodies read after their end. */
    async settle(): Promise<void> {
        while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
    }

    private exchange(id: string, url: string, method: string, transport: string): Exchange {
        return {
            id,
            url: new URL(url),
            method,
            transport,
            startedAt: Date.now(),
            requestBody: null,
            status: null,
            mimeType: null,
            chunks: [],
            sent: [],
            end: "open",
            endedAt: null,
        };
    }

    private onRequest({ requestId, type, request }: RequestWillBeSent): void {
        if (type === undefined || !RECORDED.has(type) || !/^https?:/.test(request.url)) return;
        // A redirect sends the request again under the same id: keep the last one.
        const exchange = this.exchange(
            requestId,
            request.url,
            request.method,
            TRANSPORTS[type] ?? type,
        );
        this.exchanges.set(requestId, exchange);
        const entries = request.postDataEntries?.map((e) => fromBase64(e.bytes ?? "")) ?? [];
        if (entries.length > 0) {
            exchange.requestBody = new Uint8Array(Buffer.concat(entries));
        } else if (request.postData !== undefined) {
            exchange.requestBody = new Uint8Array(Buffer.from(request.postData));
        } else if (request.hasPostData) {
            this.track(
                this.cdp.send("Network.getRequestPostData", { requestId }).then(({ postData }) => {
                    exchange.requestBody = new Uint8Array(Buffer.from(postData));
                }),
            );
        }
    }

    private onFrame({ requestId, response }: WebSocketFrame, list: "chunks" | "sent"): void {
        const exchange = this.exchanges.get(requestId);
        if (!exchange) return;
        // Opcode 2: a binary frame, base64-encoded.
        const data =
            response.opcode === 2
                ? fromBase64(response.payloadData)
                : Buffer.from(response.payloadData);
        exchange[list].push({ at: Date.now(), data: new Uint8Array(data) });
    }

    private push(exchange: Exchange, data: Uint8Array): void {
        if (data.length > 0 && !this.readWhole.has(exchange.id) && !this.stopped)
            exchange.chunks.push({ at: Date.now(), data });
    }

    private finish(exchange: Exchange, end: End): void {
        if (exchange.end !== "open" || this.stopped) return;
        exchange.end = end;
        exchange.endedAt = Date.now();
    }

    private track(call: Promise<unknown>): void {
        // Failures are expected: a body evicted, a request gone before its body was read.
        const settled = call.catch(() => undefined).finally(() => this.pending.delete(settled));
        this.pending.add(settled);
    }
}

/** The messages of an exchange: its whole body, or one per WebSocket frame. */
export function bodiesOf(exchange: Exchange, chunks = exchange.chunks.length): Uint8Array[] {
    const received = exchange.chunks.slice(0, chunks).map((c) => c.data);
    return exchange.transport === "WebSocket"
        ? received
        : [new Uint8Array(Buffer.concat(received))];
}
