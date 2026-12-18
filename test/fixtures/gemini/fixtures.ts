import { defineFixtures, removeAll } from "../provider-fixtures";

/**
 * Gemini: the chunked JSON of `…/StreamGenerate`, whose `wrb.fr` envelopes carry the turn as a
 * JSPB message, anonymised value by value. The paths below are array indices and object keys
 * from the turn's root (see `src/providers/gemini/capture.ts`); a listed path covers everything
 * below it.
 *
 * Each recording had its response id (`r_<hex>` in the stream, `<hex>` in the page) replaced by
 * hand with one UUID in both files before anonymising, so that the snapshot keeps the stream's
 * message id: the anonymiser only maps UUIDs in a page.
 */
export default defineFixtures({
    endpoints: {
        stream: "https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate?bl=boq_gemini-web-uiserver_20261217.12_p0&f.sid=0&hl=en&_reqid=0&rt=c",
    },
    cases: [
        // Reply (`4 Hydrogen`): the ids and a token, updates repeating the whole text so far,
        // the last one final, then the title and more tokens.
        {
            file: "normal-reply.txt",
            endpoint: "stream",
            end: "done",
            outcome: "reply",
            howToRecord: "send a short message and wait for the whole reply",
        },
        // The second turn of the conversation of `normal-reply.txt`: the same conversation id, a
        // new response id.
        {
            file: "second-turn.txt",
            endpoint: "stream",
            end: "done",
            outcome: "reply",
            howToRecord: "send a second message in the same conversation and wait for the reply",
        },
        // Stopped by the user mid-reply: the page stops it with a separate `batchexecute`
        // request, and the stream still ends with a final update holding the text so far.
        {
            file: "stopped.txt",
            endpoint: "stream",
            end: "done",
            outcome: "reply",
            howToRecord: "ask for a long story and press Stop mid-reply",
        },
    ],
    snapshots: [
        // Signed out: the turn of `stopped.txt`, without action bar, the stop notice in the
        // response footer.
        {
            file: "stopped.html",
            markup: 0,
            breakAnchor: removeAll("response-info-line"),
        },
        // Signed out: the finished turn of `normal-reply.txt`, its `<message-actions>` in the
        // response container footer.
        {
            file: "normal-reply.html",
            markup: 1,
            breakAnchor: removeAll("message-actions"),
        },
    ],
    rules: {
        // The model's label and the model's id in the model picker.
        structural: new Set(["42", "39"]),
        ids: new Set([
            // Conversation (c_…) and response (r_…) ids.
            "1",
            // In the trailing object: the response id again, the conversation id.
            "2.18",
            "2.46",
            // The candidate (rc_…).
            "4.0.0",
        ]),
        tokens: new Set(["2.21", "2.26"]),
        // The location the reply was given for (place, description, map link), the country.
        account: new Set(["5", "8"]),
    },
});
