import { NdjsonDecoder } from "../../src/capture/decoders/ndjson";
import { SseDecoder } from "../../src/capture/decoders/sse";
import { isChunkedJson, rewriteChunkedJson } from "./chunked-json";
import { parseJsonTree, type JsonNode, type ObjectNode, type StringNode } from "./json-tree";
import { looksLikeToken, maskAround, maskText, ZeroedIds } from "./personal-data";
import { asMessage, asString, decodeMessage, encodeMessage } from "./protobuf-tree";
import { isConnect, rewriteConnect } from "./connect";
import type { FixtureRules } from "./rules";

/**
 * Turns a raw recorded stream into a fixture safe to commit (see `test/fixtures/README.md`):
 * structural values are kept, ids become zeroed UUIDs (the same id always the same one, so
 * references between events still hold), tokens and account details become `REDACTED`, and
 * every other string is masked. Only values and the UUIDs of keys are rewritten: event lines,
 * line endings, padding and key order are kept. A chunked JSON stream (Gemini) has its JSPB
 * messages anonymised by path instead (`anonymiseChunkedJson`), and a Connect stream (Claude, a
 * binary string) its protobuf messages field by field (`anonymiseConnect`). Pass the `ids` of
 * the case's DOM snapshot (`sanitiseSnapshot`) to map the ids of both alike.
 */
export function anonymiseStream(rules: FixtureRules, text: string, ids = new ZeroedIds()): string {
    if (isChunkedJson(text)) return anonymiseChunkedJson(rules, text, ids);
    if (isConnect(text)) return anonymiseConnect(rules, text, ids);
    const anonymiser = new Anonymiser(rules, ids);
    const sse = /^(?:data|event):/m.test(text);
    let output = "";
    let cursor = 0;
    for (const { key, lines } of sse ? ssePayloads(text) : ndjsonPayloads(text)) {
        const anonymised = anonymiser.anonymiseLines(lines, key);
        lines.forEach((line, i) => {
            const at = sse ? findDataLine(text, line, cursor) : text.indexOf(line, cursor);
            if (line === "" || at === -1) return;
            output += text.slice(cursor, at) + anonymised[i];
            cursor = at + line.length;
        });
    }
    return output + text.slice(cursor);
}

/** One SSE event's data, or one NDJSON line: a single JSON value, possibly over several lines. */
interface Payload {
    /** The key of the root value: the SSE event name, `""` in NDJSON. */
    key: string;
    /** Its `data:` lines in SSE, the line itself in NDJSON. */
    lines: string[];
}

function ssePayloads(text: string): Payload[] {
    const decoder = new SseDecoder();
    return [...decoder.push(text), ...decoder.flush()].map(({ event, data }) => ({
        key: event,
        lines: data.split("\n"),
    }));
}

function ndjsonPayloads(text: string): Payload[] {
    const decoder = new NdjsonDecoder();
    return [...decoder.push(text), ...decoder.flush()].map((line) => ({ key: "", lines: [line] }));
}

/** Where `line` starts in `text` from `from` on, as the value of a `data:` field. */
function findDataLine(text: string, line: string, from: number): number {
    for (let at = text.indexOf(line, from); at !== -1; at = text.indexOf(line, at + 1)) {
        if (/(?:^|[\r\n])data: ?$/.test(text.slice(Math.max(0, at - 7), at))) return at;
    }
    return -1;
}

interface Replacement {
    start: number;
    end: number;
    text: string;
}

/**
 * Applies to each line the replacements made in the lines joined with `\n`. A JSON string or
 * number never holds a raw line break, so a replacement spanning lines only comes from invalid
 * JSON: each line's part of it is masked instead.
 */
function applyByLine(lines: string[], replacements: Replacement[]): string[] {
    let lineStart = 0;
    return lines.map((line) => {
        const lineEnd = lineStart + line.length;
        const own = replacements
            .filter((r) => r.start < lineEnd && r.end > lineStart)
            .map((r) => {
                const start = Math.max(r.start, lineStart) - lineStart;
                const end = Math.min(r.end, lineEnd) - lineStart;
                const contained = r.start >= lineStart && r.end <= lineEnd;
                return { start, end, text: contained ? r.text : maskText(line.slice(start, end)) };
            });
        lineStart = lineEnd + 1;
        let output = line;
        for (const { start, end, text } of own.sort((a, b) => b.start - a.start)) {
            output = output.slice(0, start) + text + output.slice(end);
        }
        return output;
    });
}

class Anonymiser {
    private readonly keyOf: (object: ObjectNode, key: string) => string;

    constructor(
        private readonly rules: FixtureRules,
        private readonly ids: ZeroedIds,
    ) {
        this.keyOf = rules.keyResolver?.() ?? ((_, key) => key);
    }

    /**
     * Anonymises the lines of one payload, parsed as a single value. Text that is not JSON
     * (`[DONE]`…) only has its ids mapped.
     */
    anonymiseLines(lines: string[], key: string): string[] {
        const root = parseJsonTree(lines.join("\n"));
        if (root === null) return lines.map((line) => this.ids.mapUuids(line));
        const replacements: Replacement[] = [];
        this.visit(root, key, false, replacements);
        return applyByLine(lines, replacements);
    }

    private visit(node: JsonNode, key: string, account: boolean, out: Replacement[]): void {
        const inAccount = account || this.rules.account.has(key);
        switch (node.kind) {
            case "object":
                for (const entry of node.entries) {
                    // Keys are structural, but some are ids (`componentResults` by component).
                    const key = this.ids.mapUuids(entry.key);
                    if (key !== entry.key) {
                        const { start, end } = entry.keyNode;
                        out.push({ start, end, text: JSON.stringify(key) });
                    }
                    this.visit(entry.value, this.keyOf(node, entry.key), inAccount, out);
                }
                break;
            case "array":
                for (const item of node.items) this.visit(item, key, inAccount, out);
                break;
            case "number":
                if (inAccount) out.push({ start: node.start, end: node.end, text: "0" });
                break;
            case "string": {
                const value = anonymiseString(this.rules, this.ids, node.value, key, inAccount);
                if (value !== node.value) out.push(stringReplacement(node, value));
                break;
            }
        }
    }
}

/** A string under `key` anonymised: kept, mapped, redacted or masked. */
function anonymiseString(
    rules: FixtureRules,
    ids: ZeroedIds,
    value: string,
    key: string,
    account: boolean,
): string {
    if (value === "") return value;
    if (account || rules.tokens.has(key)) return "REDACTED";
    if (rules.ids.has(key)) return ids.map(value);
    if (rules.structural.has(key)) return ids.mapUuids(value);
    if (looksLikeToken(value)) return "REDACTED";
    return maskAround(value, ids);
}

/**
 * Anonymises the lines of a chunked JSON stream (Gemini), recomputing the chunks' lengths. The tag
 * of each envelope (`wrb.fr`, `di`…) and its numbers are kept, its other strings masked, but the
 * JSPB message of a `wrb.fr` envelope, whose values are classified by their path of array indices
 * and object keys from the message root (`4.0.1.0`), as JSON values by their key: the nearest
 * path listed in the rules, else the path itself.
 */
function anonymiseChunkedJson(rules: FixtureRules, text: string, ids: ZeroedIds): string {
    return rewriteChunkedJson(text, (line) => {
        const root = parseJsonTree(line);
        if (root?.kind !== "array") return maskText(line);
        const replacements: Replacement[] = [];
        for (const envelope of root.items) {
            if (envelope.kind !== "array") continue;
            const [tag] = envelope.items;
            const message = tag?.kind === "string" && tag.value === "wrb.fr";
            envelope.items.forEach((item, i) => {
                if (item.kind !== "string" || i === 0 || item.value === "") return;
                const value =
                    message && i === 2
                        ? anonymiseJspb(rules, ids, item.value)
                        : looksLikeToken(item.value)
                          ? "REDACTED"
                          : maskText(item.value);
                replacements.push(stringReplacement(item, value));
            });
        }
        return applyByLine([line], replacements)[0]!;
    });
}

/** A JSPB message, as JSON text, anonymised value by value. */
function anonymiseJspb(rules: FixtureRules, ids: ZeroedIds, json: string): string {
    const root = parseJsonTree(json);
    if (root === null) return maskText(json);
    const listed = (key: string) =>
        rules.structural.has(key) ||
        rules.ids.has(key) ||
        rules.tokens.has(key) ||
        rules.account.has(key);
    const replacements: Replacement[] = [];
    const visit = (node: JsonNode, path: string[]): void => {
        const prefixes = path.map((_, i) => path.slice(0, i + 1).join("."));
        const key = prefixes.findLast(listed) ?? path.join(".");
        const account = prefixes.some((prefix) => rules.account.has(prefix));
        switch (node.kind) {
            case "object":
                for (const entry of node.entries) visit(entry.value, [...path, entry.key]);
                break;
            case "array":
                node.items.forEach((item, i) => visit(item, [...path, `${i}`]));
                break;
            case "number":
                if (account) replacements.push({ start: node.start, end: node.end, text: "0" });
                break;
            case "string": {
                const value = anonymiseString(rules, ids, node.value, key, account);
                if (value !== node.value) replacements.push(stringReplacement(node, value));
                break;
            }
        }
    };
    visit(root, []);
    return applyByLine([json], replacements)[0]!;
}

/** Replaces a string node with `value`, leaving it unterminated if it was. */
function stringReplacement(node: StringNode, value: string): Replacement {
    const json = JSON.stringify(value);
    return { start: node.start, end: node.end, text: node.closed ? json : json.slice(0, -1) };
}

/**
 * Anonymises each protobuf message of a Connect stream, classified by their path of field
 * numbers from the message root (`2.7.1`); the trailer, the server's JSON metadata, is kept.
 */
function anonymiseConnect(rules: FixtureRules, text: string, ids: ZeroedIds): string {
    return rewriteConnect(text, (payload, trailer) =>
        trailer ? payload : anonymiseMessage(rules, ids, payload, "", false),
    );
}

const utf8 = new TextEncoder();

function anonymiseMessage(
    rules: FixtureRules,
    ids: ZeroedIds,
    message: Uint8Array,
    path: string,
    account: boolean,
): Uint8Array {
    const fields = (decodeMessage(message) ?? []).map((field) => {
        const fieldPath = path === "" ? `${field.number}` : `${path}.${field.number}`;
        const inAccount = account || rules.account.has(fieldPath);
        const { wire, value } = field;
        if (wire !== 2) {
            // Numbers are kept (flags, sequence numbers, scores), but for account details.
            return inAccount
                ? { ...field, value: new Uint8Array(wire === 0 ? 1 : value.length) }
                : field;
        }
        if (rules.structural.has(fieldPath) && !inAccount) return field;
        const named = rules.ids.has(fieldPath) || rules.tokens.has(fieldPath);
        if (!named && asMessage(value) !== null && !isText(value)) {
            return { ...field, value: anonymiseMessage(rules, ids, value, fieldPath, inAccount) };
        }
        const string = asString(value);
        if (string === null) {
            // Bytes: zeroed, keeping their length.
            const redacted = inAccount || rules.tokens.has(fieldPath);
            return {
                ...field,
                value: redacted ? utf8.encode("REDACTED") : new Uint8Array(value.length),
            };
        }
        return {
            ...field,
            value: utf8.encode(anonymiseString(rules, ids, string, fieldPath, inAccount)),
        };
    });
    return encodeMessage(fields);
}

/** Whether a character is a control character, but for tabs and line breaks. */
const isControl = (char: string) => {
    const code = char.charCodeAt(0);
    return (code < 0x20 && !"\t\n\r".includes(char)) || code === 0x7f;
};

/**
 * Whether a value that reads as a message is text all the same: printable, and holding no
 * length-delimited field. Text cut short in an update (`Il n’existe pas une techno`) can read
 * as fixed64 and varint fields, which would leave it unmasked.
 */
function isText(value: Uint8Array): boolean {
    const string = asString(value);
    if (string === null || [...string].some(isControl)) return false;
    return (decodeMessage(value) ?? []).every((field) => field.wire !== 2);
}
