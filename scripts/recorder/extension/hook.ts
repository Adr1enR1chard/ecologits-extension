import { HELLO_EVENT, NET_EVENT, READY_EVENT, type End, type NetEvent } from "./protocol";

/**
 * Runs in the page's main world from `document_start`, only on the site being recorded and only
 * while a recording runs: wraps `fetch`, `XMLHttpRequest`, `WebSocket` and `EventSource` to
 * report every request, its response's chunks as they arrive, and how it ends, to the agent by
 * DOM events. The wrappers are plain functions, visible to the page as such.
 */
export function installHook(window: Window & typeof globalThis): void {
    const { document } = window;
    const encoder = new TextEncoder();
    const buffered: string[] = [];
    let ready = false;

    const dispatch = (detail: string) =>
        document.dispatchEvent(new window.CustomEvent(NET_EVENT, { detail }));
    const emit = (event: NetEvent) => {
        const detail = JSON.stringify(event);
        if (ready) dispatch(detail);
        else buffered.push(detail);
    };
    document.addEventListener(READY_EVENT, () => {
        if (ready) return;
        ready = true;
        for (const detail of buffered.splice(0)) dispatch(detail);
    });
    document.dispatchEvent(new window.CustomEvent(HELLO_EVENT));

    const base64 = (bytes: Uint8Array) => {
        let text = "";
        for (let i = 0; i < bytes.length; i += 0x8000) {
            text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        }
        return window.btoa(text);
    };
    const errorText = (error: unknown) =>
        error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    const isAbort = (error: unknown) => error instanceof Error && error.name === "AbortError";

    let next = 0;
    const open = new Set<string>();
    const start = (transport: string, method: string, url: string, body: Uint8Array | null) => {
        const id = String(++next);
        open.add(id);
        emit({
            kind: "request",
            id,
            at: Date.now(),
            transport,
            method: method.toUpperCase(),
            url: new URL(url, window.location.href).href,
            body: body && base64(body),
        });
        return id;
    };
    const chunk = (id: string, data: Uint8Array, kind: "chunk" | "sent" = "chunk") => {
        if (data.length > 0) emit({ kind, id, at: Date.now(), data: base64(data) });
    };
    const finish = (id: string, end: End) => {
        if (open.delete(id)) emit({ kind: "end", id, at: Date.now(), end });
    };
    const respond = (id: string, status: number, contentType: string | null) =>
        emit({
            kind: "response",
            id,
            at: Date.now(),
            status,
            mimeType: contentType?.split(";")[0]!.trim() || null,
        });
    // Leaving the page cancels what is still open.
    window.addEventListener("pagehide", () => {
        for (const id of [...open]) finish(id, "abort");
    });

    /** The bytes of a body: now, later (a `Blob`), or `null` when not recorded (`FormData`). */
    const bytesOf = (body: unknown): Uint8Array | Promise<Uint8Array> | null => {
        if (body === null || body === undefined) return null;
        if (typeof body === "string") return encoder.encode(body);
        if (body instanceof window.URLSearchParams) return encoder.encode(body.toString());
        if (body instanceof ArrayBuffer) return new Uint8Array(body.slice(0));
        if (ArrayBuffer.isView(body)) {
            return new Uint8Array(body.buffer, body.byteOffset, body.byteLength).slice();
        }
        if (body instanceof window.Blob) return body.arrayBuffer().then((b) => new Uint8Array(b));
        return null;
    };
    const recordBody = (id: string, body: Uint8Array | Promise<Uint8Array> | null) => {
        if (body instanceof Promise) {
            body.then(
                (data) => emit({ kind: "body", id, data: base64(data) }),
                () => undefined,
            );
        }
    };
    const requestBody = (transport: string, method: string, url: string, body: unknown) => {
        const bytes = bytesOf(body);
        const id = start(transport, method, url, bytes instanceof Promise ? null : bytes);
        recordBody(id, bytes);
        return id;
    };

    // fetch: the response is cloned before the page reads it, and the clone read as it streams.
    const nativeFetch = window.fetch;
    window.fetch = function fetch(
        this: unknown,
        input: RequestInfo | URL,
        init?: RequestInit,
    ): Promise<Response> {
        let id: string | null = null;
        // A page may cancel with a reason of its own, which is then the error: the signal tells.
        let signal: AbortSignal | null = null;
        try {
            const request = input instanceof window.Request ? input : null;
            signal = init?.signal ?? request?.signal ?? null;
            const method = init?.method ?? request?.method ?? "GET";
            const url = request ? request.url : String(input);
            const body =
                init?.body !== undefined
                    ? init.body
                    : request?.body
                      ? request.clone().arrayBuffer()
                      : null;
            if (body instanceof Promise) {
                id = start("fetch", method, url, null);
                recordBody(
                    id,
                    body.then((b) => new Uint8Array(b)),
                );
            } else {
                id = requestBody("fetch", method, url, body);
            }
        } catch {
            id = null;
        }
        const response = nativeFetch.call(this, input, init);
        if (id === null) return response;
        const recorded = id;
        response.then(
            (res) => {
                respond(recorded, res.status, res.headers.get("content-type"));
                const body = res.clone().body;
                if (body === null) return finish(recorded, "load");
                const reader = body.getReader();
                const read = (): Promise<void> =>
                    reader.read().then(({ done, value }) => {
                        if (done) return finish(recorded, "load");
                        chunk(recorded, value);
                        return read();
                    });
                read().catch((error: unknown) =>
                    finish(
                        recorded,
                        isAbort(error) || signal?.aborted ? "abort" : `failed: ${errorText(error)}`,
                    ),
                );
            },
            (error: unknown) =>
                finish(
                    recorded,
                    isAbort(error) || signal?.aborted ? "abort" : `failed: ${errorText(error)}`,
                ),
        );
        return response;
    };

    // XMLHttpRequest: text responses are read as they grow, others once loaded.
    interface XhrState {
        method: string;
        url: string;
        id: string | null;
        read: number;
        headers: boolean;
    }
    const xhrs = new WeakMap<XMLHttpRequest, XhrState>();
    const xhr = window.XMLHttpRequest.prototype;
    const nativeOpen = xhr.open;
    const nativeSend = xhr.send;
    xhr.open = function open(this: XMLHttpRequest, method: string, url: string | URL) {
        const state = xhrs.get(this);
        if (state) Object.assign(state, { method, url: String(url), id: null });
        else xhrs.set(this, watch(this, method, String(url)));
        // eslint-disable-next-line prefer-rest-params
        return nativeOpen.apply(this, arguments as unknown as Parameters<typeof nativeOpen>);
    } as typeof xhr.open;
    xhr.send = function send(this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit) {
        const state = xhrs.get(this);
        if (state) {
            state.read = 0;
            state.headers = false;
            state.id = requestBody(
                "XHR",
                state.method,
                state.url,
                body instanceof window.Document ? null : body,
            );
        }
        return nativeSend.call(this, body);
    };
    function watch(request: XMLHttpRequest, method: string, url: string): XhrState {
        const state: XhrState = { method, url, id: null, read: 0, headers: false };
        const isText = () => request.responseType === "" || request.responseType === "text";
        const progress = () => {
            if (state.id === null) return;
            if (request.readyState >= 2 && !state.headers) {
                state.headers = true;
                respond(state.id, request.status, request.getResponseHeader("content-type"));
            }
            if (request.readyState < 3 || !isText()) return;
            const text = request.responseText;
            let end = text.length;
            // Keep a lone high surrogate for the next read: its pair has not arrived.
            if (end > state.read && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
            if (end > state.read) {
                chunk(state.id, encoder.encode(text.slice(state.read, end)));
                state.read = end;
            }
        };
        request.addEventListener("readystatechange", progress);
        request.addEventListener("progress", progress);
        request.addEventListener("load", () => {
            const id = state.id;
            if (id === null) return;
            progress();
            if (isText()) {
                if (state.read < request.responseText.length) {
                    chunk(id, encoder.encode(request.responseText.slice(state.read)));
                }
                return finish(id, "load");
            }
            const response: unknown = request.response;
            const bytes =
                request.responseType === "json"
                    ? encoder.encode(JSON.stringify(response))
                    : bytesOf(response);
            if (bytes instanceof Promise) {
                bytes.then(
                    (data) => (chunk(id, data), finish(id, "load")),
                    () => finish(id, "load"),
                );
            } else {
                if (bytes) chunk(id, bytes);
                finish(id, "load");
            }
        });
        const fail = (end: End) => () => {
            if (state.id !== null) finish(state.id, end);
        };
        request.addEventListener("abort", fail("abort"));
        request.addEventListener("error", fail("failed: error"));
        request.addEventListener("timeout", fail("failed: timeout"));
        return state;
    }

    const frame = (id: string, data: unknown, kind: "chunk" | "sent") => {
        const bytes = bytesOf(data);
        if (bytes instanceof Promise) {
            bytes.then(
                (b) => chunk(id, b, kind),
                () => undefined,
            );
        } else if (bytes) {
            chunk(id, bytes, kind);
        }
    };

    const NativeWebSocket = window.WebSocket;
    const sockets = new WeakMap<WebSocket, string>();
    window.WebSocket = class WebSocket extends NativeWebSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
            super(url, protocols);
            const id = start("WebSocket", "GET", this.url, null);
            sockets.set(this, id);
            this.addEventListener("open", () => respond(id, 101, null));
            this.addEventListener("message", (event) => frame(id, event.data, "chunk"));
            this.addEventListener("close", () => finish(id, "closed"));
        }
        override send(data: string | ArrayBufferLike | Blob | ArrayBufferView) {
            const id = sockets.get(this);
            if (id !== undefined) frame(id, data, "sent");
            super.send(data);
        }
    };

    // EventSource: only `message` events are seen; the stream is written back as SSE.
    const NativeEventSource = window.EventSource;
    if (NativeEventSource) {
        const sources = new WeakMap<EventSource, string>();
        window.EventSource = class EventSource extends NativeEventSource {
            constructor(url: string | URL, init?: EventSourceInit) {
                super(url, init);
                const id = start("EventSource", "GET", this.url, null);
                sources.set(this, id);
                this.addEventListener("open", () => respond(id, 200, "text/event-stream"));
                this.addEventListener("message", (event) =>
                    chunk(
                        id,
                        encoder.encode(
                            `data: ${String(event.data).split("\n").join("\ndata: ")}\n\n`,
                        ),
                    ),
                );
                this.addEventListener("error", () => {
                    if (this.readyState === NativeEventSource.CLOSED) finish(id, "failed: error");
                });
            }
            override close() {
                const id = sources.get(this);
                if (id !== undefined) finish(id, "abort");
                super.close();
            }
        };
    }
}
