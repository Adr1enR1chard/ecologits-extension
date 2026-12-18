/**
 * Google's chunked JSON responses (Gemini's `StreamGenerate`, `rt=c`): `)]}'`, a blank line, then
 * chunks `<length>\n<line>\n`, the length counting the UTF-16 units of the line and of the line
 * feeds around it. Each line is a JSON array of envelopes, `["wrb.fr", null, "<message>"]` carrying
 * a JSPB message as a JSON string. See `src/providers/gemini/capture.ts`.
 */

/** Whether a stream is a chunked JSON response: it starts with the anti-XSSI prefix. */
export function isChunkedJson(text: string): boolean {
    return text.startsWith(")]}'");
}

/**
 * `text` with the line of each chunk replaced by `rewrite(line, closed)` and each chunk's length
 * recomputed. `closed` is false for the line a truncated stream ends in, whose chunk keeps its
 * cut length, shifted by what the line gained or lost. The prefix and anything that is not a
 * chunk are kept.
 */
export function rewriteChunkedJson(
    text: string,
    rewrite: (line: string, closed: boolean) => string,
): string {
    const header = /(\d+)(?=\n)/y;
    let output = "";
    let cursor = 0;
    while (cursor < text.length) {
        header.lastIndex = cursor;
        const match = header.exec(text);
        if (match === null) {
            const lineEnd = text.indexOf("\n", cursor);
            const end = lineEnd === -1 ? text.length : lineEnd + 1;
            output += text.slice(cursor, end);
            cursor = end;
            continue;
        }
        const start = cursor + match[0].length;
        const length = Number(match[1]);
        const chunk = text.slice(start, start + length);
        const closed = chunk.length === length && chunk.length >= 2 && chunk.endsWith("\n");
        const line = closed ? chunk.slice(1, -1) : chunk.slice(1);
        const rewritten = `\n${rewrite(line, closed)}${closed ? "\n" : ""}`;
        output += `${length + rewritten.length - chunk.length}${rewritten}`;
        cursor = start + chunk.length;
    }
    return output;
}

/**
 * `text` with each chunk's line replaced by the strings it holds, one per line, the JSON strings
 * among them (the messages) read in turn, so that they can be searched for personal data
 * without their escapes.
 */
export function readableChunkedJson(text: string): string {
    return rewriteChunkedJson(text, (line) => {
        try {
            return leaves(JSON.parse(line)).join("\n");
        } catch {
            return line;
        }
    });
}

function leaves(value: unknown): string[] {
    if (Array.isArray(value)) return value.flatMap(leaves);
    if (typeof value === "object" && value !== null) return Object.values(value).flatMap(leaves);
    if (typeof value !== "string") return [];
    try {
        const parsed: unknown = JSON.parse(value);
        if (typeof parsed === "object" && parsed !== null) return leaves(parsed);
    } catch {
        // Not JSON: the string itself.
    }
    return [value];
}
