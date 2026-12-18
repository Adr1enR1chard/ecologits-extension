import type { ObjectNode } from "./json-tree";

/**
 * How to anonymise one provider's streams. A value is classified by its key: the nearest object
 * key above it (array indices are skipped), or the SSE event name for the event's root value.
 * In the JSPB messages of a chunked JSON stream (Gemini), a value's key is its path of array
 * indices and object keys from the message root, e.g. `4.0.1.0`, and a listed path classifies
 * everything below it. In the protobuf messages of a Connect stream (Claude), a field's key is
 * its path of field numbers from the message root, e.g. `1.1.3.1`, the same for each item of a
 * repeated field. Values under no listed key are masked; numbers are kept.
 */
export interface FixtureRules {
    /** Keys whose values drive the parser, not the conversation: kept. */
    structural: ReadonlySet<string>;
    /** Keys holding ids, whatever their form: mapped to zeroed UUIDs. */
    ids: ReadonlySet<string>;
    /** Keys holding tokens: replaced with `REDACTED`. */
    tokens: ReadonlySet<string>;
    /** Keys holding account details: every string below becomes `REDACTED`, every number 0. */
    account: ReadonlySet<string>;
    /**
     * Returns, for each stream, the key a value stands for when its own key does not say what
     * it holds, e.g. the `v` of a JSON-patch operation stands for the last segment of its path.
     */
    keyResolver?: () => (object: ObjectNode, key: string) => string;
}
