import { NdjsonDecoder } from "../../capture/decoders/ndjson";
import { stringOrNull } from "../../capture/decoders/json";
import type {
    ParseOutcome,
    ProviderCapture,
    ReplyEndpoint,
    StreamEnd,
    StreamParser,
} from "../../capture/types";

/**
 * Gemini web app (gemini.google.com).
 *
 * A turn is a `POST /_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate`
 * (`?bl=…&f.sid=…&hl=…&_reqid=…&rt=c`) over fetch, whose response streams Google's chunked JSON:
 * `)]}'`, a blank line, then chunks `<length>\n<line>\n`, the length counting the UTF-16 units of
 * the line and of the line feeds around it. Each line is a JSON array of envelopes:
 * - `["wrb.fr", null, "<turn>"]`: an update of the turn, as a JSON string;
 * - `["di", …]`, `["af.httprm", …]`, `["e", …]`: timings and the end of the response.
 *
 * The turn is a JSPB message, an array whose index `n - 1` holds field `n`; a trailing object
 * holds fields by number. Its schema is not public; the fields read here were found in recorded
 * streams:
 * - `[1]`: `[conversation id (c_…), response id (r_…)]`; the page keys the turn by the response
 *   id without its `r_` prefix, which the message id drops too;
 * - `[4][0]`: the candidate, `[id (rc_…), [whole text so far], …]`, whose `[8]` is `[1]` while it
 *   streams and `[2]` on the final update;
 * - `[42]`: the model's label (`4 Hydrogen`), as the model picker names it;
 * - `[44][1]`: the "Answer now" action that skips the thinking, offered by a reasoning model
 *   whose thoughts are not streamed, nor any summary (`[44][0]` holds the other actions:
 *   Longer, Shorter, Try again…);
 * - updates holding only `[1]` and a trailing object: the response id and a token (`18`, `21`)
 *   first, then the conversation title (`11`) and more tokens once the reply is complete.
 * Each update repeats the whole text so far; the final one closes the reply. A reply stopped by
 * the user ends with a final update too, holding the text generated so far: the page stops it
 * with a separate request, so the stream is not aborted.
 */

const STREAM_PATH =
    /^\/_\/BardChatUi\/data\/assistant\.lamda\.BardFrontendService\/StreamGenerate$/;

/** The candidate's state on its final update. */
const FINAL = 2;

/** The value at a path of array indices, `undefined` when any step is not an array. */
function at(value: unknown, ...path: number[]): unknown {
    return path.reduce<unknown>(
        (node, index) => (Array.isArray(node) ? (node as unknown[])[index] : undefined),
        value,
    );
}

function parseArray(text: string): unknown[] | null {
    try {
        const parsed: unknown = JSON.parse(text);
        return Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

class GeminiParser implements StreamParser {
    // Chunk lengths and the `)]}'` prefix are lines that do not parse as arrays.
    private readonly decoder = new NdjsonDecoder();
    private text = "";
    private model: string | null = null;
    private messageId: string | null = null;
    private hiddenReasoning = false;
    private done = false;

    push(text: string): void {
        for (const line of this.decoder.push(text)) this.handleLine(line);
    }

    finish(end: StreamEnd): ParseOutcome {
        for (const line of this.decoder.flush()) this.handleLine(line);
        const partial = !this.done && end === "aborted";
        if (!this.done && !partial)
            return { kind: "skip", reason: "stream ended before the final update" };
        if (this.text === "") return { kind: "skip", reason: "no assistant reply" };
        return {
            kind: "reply",
            reply: {
                rawModel: this.model,
                outputText: this.text,
                reasoningText: null,
                hiddenReasoning: this.hiddenReasoning,
                messageId: this.messageId,
                partial,
            },
        };
    }

    private handleLine(line: string): void {
        for (const envelope of parseArray(line) ?? []) {
            if (!Array.isArray(envelope) || envelope[0] !== "wrb.fr") continue;
            const turn = typeof envelope[2] === "string" ? parseArray(envelope[2]) : null;
            if (turn !== null) this.handleTurn(turn);
        }
    }

    private handleTurn(turn: unknown[]): void {
        if (this.done) return;
        const candidate = at(turn, 4, 0);
        const text = stringOrNull(at(candidate, 1, 0));
        if (text !== null) this.text = text;
        this.model = stringOrNull(turn[42]) ?? this.model;
        this.messageId = stringOrNull(at(turn, 1, 1))?.replace(/^r_/, "") ?? this.messageId;
        if (at(turn, 44, 1) != null) this.hiddenReasoning = true;
        if (at(candidate, 8, 0) === FINAL && this.text !== "") this.done = true;
    }
}

export const geminiStreamEndpoint: ReplyEndpoint = {
    method: "POST",
    path: STREAM_PATH,
    createParser: () => new GeminiParser(),
};

export const geminiCapture: ProviderCapture = { endpoints: [geminiStreamEndpoint] };

export default geminiCapture;
