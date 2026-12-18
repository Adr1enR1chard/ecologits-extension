import { defineFixtures, removeAll } from "../provider-fixtures";

/**
 * Claude: the Connect stream of protobuf messages from `…/StreamTimeline`, anonymised field by
 * field (paths below, see `src/providers/claude/timeline.ts`), and the former SSE from
 * `…/completion`, mirroring the Anthropic Messages API stream.
 */
export default defineFixtures({
    endpoints: {
        timeline:
            "https://claude.ai/claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/StreamTimeline",
        completion:
            "https://claude.ai/api/organizations/00000000-0000-4000-8000-0000000000aa/chat_conversations/00000000-0000-4000-8000-0000000000bb/completion",
    },
    cases: [
        // Reply in a new conversation (`claude-opus-5-5`), opened before the prompt was sent:
        // the prompt, the reply with a thinking block streaming only its label, its text block
        // re-sent whole between text deltas, the reply marked complete, then the trailer. The
        // page aborted it once the reply was complete.
        {
            file: "timeline-reply.connect",
            endpoint: "timeline",
            end: "aborted",
            outcome: "reply",
            howToRecord: "in a new conversation, send a short message and wait for the whole reply",
        },
        // Second turn of the conversation, on a stream opened after the first reply: keep-alives,
        // then the prompt and the reply, without thinking. The stream stayed open after the
        // reply, without trailer, until the page aborted it.
        {
            file: "timeline-second-turn.connect",
            endpoint: "timeline",
            end: "aborted",
            outcome: "reply",
            howToRecord:
                "send a second short message in the same conversation and wait for the whole reply",
        },
        // Stopped by the user mid-text: the reply is marked complete, as stopped (`1.1.3.7` 10),
        // then the trailer.
        {
            file: "timeline-stopped.connect",
            endpoint: "timeline",
            end: "aborted",
            outcome: "partial",
            stopInStream: true,
            howToRecord: "ask for a long story and press Stop mid-reply",
        },
        // Reply (`claude-sonnet-5-5`): `ping` and `conversation_ready` keep-alives, one text
        // block, `message_limit` (account usage neutralised), `message_stop`.
        {
            file: "normal-reply.sse",
            endpoint: "completion",
            end: "done",
            outcome: "reply",
            howToRecord: "extended thinking off, send a short message and wait for the whole reply",
        },
        // A tool call (`weather_fetch`): `tool_use` input streamed as `input_json_delta`,
        // `tool_result` from the server, then the text. The location is replaced with
        // `REDACTED` and `0.0000`.
        {
            file: "tool-call.sse",
            endpoint: "completion",
            end: "done",
            outcome: "reply",
            howToRecord:
                "ask for the weather in a city, so that Claude calls a tool, and wait for the whole reply",
            check: (_, text) =>
                text.includes('"tool_use"')
                    ? undefined
                    : "no tool_use block: Claude called no tool",
        },
        // Thinking, stopped by the user: the thinking block only streams a summary
        // (`thinking_summary_delta`), then the text ends mid-block, without `message_stop`.
        {
            file: "aborted.sse",
            endpoint: "completion",
            end: "aborted",
            outcome: "partial",
            howToRecord: "turn on extended thinking, ask a long question and press Stop mid-reply",
            check: (_, text) =>
                text.includes('"thinking"')
                    ? undefined
                    : "no thinking block: turn on extended thinking",
        },
    ],
    snapshots: [
        // The page of `timeline-reply.connect`, cut down to its reply list.
        {
            file: "timeline-reply.html",
            markup: 0,
            breakAnchor: removeAll('[data-testid="message-actions"]'),
        },
        // Written by hand: two finished `[data-testid="assistant-message"]` replies, each ending
        // with the wrapper of `[data-testid="message-actions"]`.
        {
            file: "normal-reply.html",
            markup: 0,
            breakAnchor: removeAll('[data-testid="message-actions"]'),
        },
    ],
    rules: {
        structural: new Set([
            // Timeline: the model slug.
            "1.1.2.6.2",
            "type",
            "role",
            "model",
            "stop_reason",
            "status",
            "kind",
            "group",
            "severity",
            "representativeClaim",
        ]),
        ids: new Set([
            // Timeline: conversation, message, group and block ids.
            "1.1.2.1",
            "1.1.2.7",
            "1.1.2.23",
            "1.1.2.24",
            "1.1.3.1",
            "1.1.3.2",
            "1.1.3.11",
            "1.1.4.1",
            "1.1.4.2",
            "1.1.5.1",
            "1.1.5.2",
            "1.1.11",
            "1.1.12",
            "1.2.1",
            "id",
            "uuid",
            "parent_uuid",
            "discarded_parent_message_uuid",
            "tool_use_id",
        ]),
        tokens: new Set(["trace_id", "request_id", "signature"]),
        account: new Set([
            // Timeline: usage limits, and the session events.
            "1.4",
            "1.5",
            "email",
            "user_id",
            "account_uuid",
            "organization_uuid",
            "utilization",
            "remaining",
            "resets_at",
            "resetsAt",
            "percent",
        ]),
    },
});
