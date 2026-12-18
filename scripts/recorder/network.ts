import type { End, RecordedChunk, RecordedExchange } from "./extension/protocol";

export type { End };

/** The requests and responses the recorder extension recorded, bytes decoded. */

export interface Chunk {
    /** `Date.now()` when it arrived. */
    at: number;
    data: Uint8Array;
}

export interface Exchange {
    id: string;
    url: URL;
    method: string;
    /** `fetch`, `XHR`, `EventSource` or `WebSocket`. */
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

const fromBase64 = (text: string) => new Uint8Array(Buffer.from(text, "base64"));
const chunk = ({ at, data }: RecordedChunk): Chunk => ({ at, data: fromBase64(data) });

export function decodeExchange(recorded: RecordedExchange): Exchange {
    return {
        ...recorded,
        url: new URL(recorded.url),
        requestBody: recorded.requestBody === null ? null : fromBase64(recorded.requestBody),
        chunks: recorded.chunks.map(chunk),
        sent: recorded.sent.map(chunk),
    };
}

/** The messages of an exchange: its whole body, or one per WebSocket frame. */
export function bodiesOf(exchange: Exchange, chunks = exchange.chunks.length): Uint8Array[] {
    const received = exchange.chunks.slice(0, chunks).map((c) => c.data);
    return exchange.transport === "WebSocket"
        ? received
        : [new Uint8Array(Buffer.concat(received))];
}
