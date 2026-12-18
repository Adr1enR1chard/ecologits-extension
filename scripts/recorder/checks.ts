import type { ProviderCapture, StreamEnd } from "../../src/capture/types";
import type { ReplyMarkup } from "../../src/providers/types";
import type { ElementInfo, MessageElement } from "./dom";
import { locateCanary, type Location } from "./locate";
import { bodiesOf, type End, type Exchange } from "./network";

/** A response that carries a scenario's canary. */
export interface Carrier {
    exchange: Exchange;
    location: Location;
    /** When the chunk completing the canary arrived. */
    canaryAt: number;
    /** How it had ended when the scenario ended, shortly after the reply was complete. */
    endAtReply: End;
}

/** The responses carrying the canary, the one that carried it first first. */
export function findCarriers(
    exchanges: Iterable<Exchange>,
    canary: string,
    /** When the scenario ended. */
    settledAt: number,
): Carrier[] {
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
            endAtReply:
                exchange.endedAt !== null && exchange.endedAt <= settledAt ? exchange.end : "open",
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

/**
 * The ancestors of the canary's element with an attribute value the stream holds, as is or
 * within an id: the message element, nearest first.
 */
export function matchMessages(
    ancestors: readonly ElementInfo[],
    /** Id-like values of the stream, with where each sits. */
    ids: ReadonlyMap<string, string>,
): MessageElement[] {
    const matchId = (value: string): [string, string] | null => {
        if (value.length < 6 || /\s/.test(value)) return null;
        for (const [id, path] of ids) {
            if (
                id === value ||
                id.replace(/^[a-z]{1,3}_/, "") === value ||
                (value.length >= 8 && id.includes(value)) ||
                (id.length >= 8 && value.includes(id))
            ) {
                return [id, path];
            }
        }
        return null;
    };
    const messages: MessageElement[] = [];
    for (const [depth, element] of ancestors.entries()) {
        for (const [name, value] of Object.entries(element.attributes)) {
            if (name === "class" || name === "style") continue;
            const match = matchId(value);
            if (match) {
                messages.push({
                    ...element,
                    depth,
                    attribute: name,
                    value,
                    streamValue: match[0],
                    streamPath: match[1],
                });
                break;
            }
        }
    }
    return messages;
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

/** How a `page.ts` markup reads the page as it was at the end of a scenario. */
export function checkMarkup(markup: ReplyMarkup, index: number, page: ParentNode): MarkupCheck {
    const replies = page.querySelectorAll(markup.reply);
    const lastId = replies[replies.length - 1]?.getAttribute(markup.idAttribute) ?? null;
    const anchor = lastId === null ? null : markup.anchor(cssEscape(lastId)).selector;
    return {
        index,
        replies: replies.length,
        lastId,
        anchor,
        anchors: anchor === null ? null : page.querySelectorAll(anchor).length,
    };
}
