import type { ProviderCapture, StreamEnd } from "../../src/capture/types";
import type { ReplyMarkup } from "../../src/providers/types";
import { locateCanary, type Location } from "./locate";
import { bodiesOf, type End, type Exchange } from "./network";

/** A response that carries a scenario's canary. */
export interface Carrier {
    exchange: Exchange;
    location: Location;
    /** When the chunk completing the canary arrived. */
    canaryAt: number;
    /** How it had ended shortly after the reply was complete. */
    endAtReply: End;
}

/** The responses carrying the canary, the one that carried it first first. */
export function findCarriers(exchanges: Iterable<Exchange>, canary: string): Carrier[] {
    const carriers: Carrier[] = [];
    for (const exchange of exchanges) {
        if (exchange.chunks.length === 0) continue;
        const location = locateCanary(bodiesOf(exchange), canary);
        if (location === null) continue;
        // The fewest chunks that carry it: a binary search, the locator being monotonic enough.
        let low = 1;
        let high = exchange.chunks.length;
        while (low < high) {
            const mid = Math.floor((low + high) / 2);
            if (locateCanary(bodiesOf(exchange, mid), canary) === null) low = mid + 1;
            else high = mid;
        }
        carriers.push({
            exchange,
            location,
            canaryAt: exchange.chunks[low - 1]!.at,
            endAtReply: exchange.end,
        });
    }
    return carriers.sort((a, b) => a.canaryAt - b.canaryAt);
}

export interface CaptureCheck {
    /** Index of the endpoint of `capture.ts` that matches the request, `null` when none. */
    endpoint: number | null;
    /** Why each endpoint does not match. */
    problems: string[][];
    /** What the matching endpoint's parser makes of the recorded stream. */
    parser: string | null;
}

const PARSER_ENDS: Partial<Record<End, StreamEnd>> = {
    load: "done",
    abort: "aborted",
};

/** Whether a declared endpoint matches the request carrying the canary, and parses it. */
export function checkCapture(
    capture: ProviderCapture,
    hosts: readonly string[],
    carrier: Carrier,
    canary: string,
): CaptureCheck {
    const { exchange } = carrier;
    const problems = capture.endpoints.map((endpoint) => {
        const found: string[] = [];
        const method = endpoint.method ?? "POST";
        if (method !== exchange.method) found.push(`method ${exchange.method}, not ${method}`);
        const hostOk = endpoint.host
            ? exchange.url.hostname === endpoint.host
            : hosts.includes(exchange.url.hostname);
        if (!hostOk) {
            found.push(`host ${exchange.url.hostname}, not ${endpoint.host ?? hosts.join(" or ")}`);
        }
        if (!endpoint.path.test(exchange.url.pathname)) {
            found.push(`path ${exchange.url.pathname} does not match ${endpoint.path}`);
        }
        if (exchange.transport !== "fetch" && exchange.transport !== "XHR") {
            found.push(
                `transport ${exchange.transport}: the interceptor patches fetch and XHR only`,
            );
        }
        return found;
    });
    const index = problems.findIndex((p) => p.length === 0);
    if (index === -1) return { endpoint: null, problems, parser: null };

    const endpoint = capture.endpoints[index]!;
    let parser: string;
    try {
        const body = exchange.requestBody && new TextDecoder().decode(exchange.requestBody);
        const stream = endpoint.createParser({ url: exchange.url, method: exchange.method, body });
        const decoder = new TextDecoder();
        for (const chunk of exchange.chunks)
            stream.push(decoder.decode(chunk.data, { stream: true }));
        // A stream never closed is parsed as the interceptor would once the page drops it.
        const outcome = stream.finish(PARSER_ENDS[exchange.end] ?? "aborted");
        parser =
            outcome.kind === "skip"
                ? `skip: ${outcome.reason}`
                : `reply${outcome.reply.partial ? " (partial)" : ""}, whose output ${
                      outcome.reply.outputText.includes(canary) ? "holds" : "lacks"
                  } the canary`;
    } catch (error) {
        parser = `throws: ${error instanceof Error ? error.message : String(error)}`;
    }
    return { endpoint: index, problems, parser };
}

/** `CSS.escape`, for the ids `page.ts` anchors are built with. */
export function cssEscape(value: string): string {
    return value.replace(/[^\w-]/g, (c) => `\\${c}`).replace(/^\d/, (d) => `\\3${d} `);
}

export interface MarkupCheck {
    index: number;
    replies: number;
    lastId: string | null;
    anchor: string | null;
    anchors: number | null;
}

/** The anchor selector of a markup for a reply id. */
export function anchorSelector(markup: ReplyMarkup, id: string | null): string | null {
    return id === null ? null : markup.anchor(cssEscape(id)).selector;
}
