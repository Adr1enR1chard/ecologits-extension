import { ConnectDecoder } from "../../capture/decoders/connect";
import { ProtoMessage } from "../../capture/decoders/protobuf";
import type {
    ParsedReply,
    ParseOutcome,
    ReplyEndpoint,
    StreamEnd,
    StreamParser,
} from "../../capture/types";

/**
 * Claude web app (claude.ai): replies are streamed by
 * `POST /claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/StreamTimeline`, a Connect
 * server stream (`application/connect+proto`, see `ConnectDecoder`) of protobuf messages whose
 * schema is not public. Fields, by path from the message root, as recorded:
 * - `1.1.2`: the conversation: `.6.2` the model slug, `.7` the current message id;
 * - `1.1.3`: a message: `.1` its id, `.3` its role (1 user, 2 assistant), `.6` set once it is
 *   complete, `.7` how it ended (1 end of turn, 10 stopped by the user), `.11` its parent (the
 *   prompt of a reply);
 * - `1.1.4`, repeated: a group of blocks: `.1` its id, `.2` its message id;
 * - `1.1.5`, repeated: a content block: `.1` its id, `.2` its group id, `.9` its whole text so
 *   far, `.10.1` its kind (1 thinking, 2 text);
 * - `1.2`: a text delta: `.1` the block id, `.2` the text following the block's last `.9`.
 * Other messages are keep-alives (`1.6`), usage limits (`1.4`) and session events.
 *
 * The page opens the stream before the prompt is sent and may keep it open for the next turn,
 * so a reply is taken as soon as its message is complete, and the stream never tells whether it
 * ended normally: claude.ai aborts it when it opens the next one. A message already complete when
 * first seen is the conversation's history, not a reply. A thinking block only streams a status
 * label (`.5`), not the thinking.
 *
 * The page's reply element is keyed by its prompt's id, `data-turn-key="<parent id>-hub-reply"`:
 * that is the message id the parser returns.
 */

const TIMELINE_PATH =
    /^\/claudeai-rpc\/anthropic\.bard\.api\.v1alpha\.ConversationService\/StreamTimeline\/?$/;

const ASSISTANT = 2;
const STOPPED_BY_USER = 10;
const THINKING_BLOCK = 1;
const TEXT_BLOCK = 2;

/** Suffix of the page's `data-turn-key` after the message id. */
const TURN_KEY_SUFFIX = "-hub-reply";

interface Block {
    groupId: string | null;
    kind: number | null;
    text: string;
}

interface AssistantMessage {
    id: string;
    /** The page's `data-turn-key` of the reply. */
    turnKey: string;
    complete: boolean;
    stopped: boolean;
    /** Returned by `take` or `finish` already. */
    taken: boolean;
}

class ClaudeTimelineParser implements StreamParser {
    private readonly decoder = new ConnectDecoder();
    /** Assistant messages first seen incomplete, in stream order. */
    private readonly messages = new Map<string, AssistantMessage>();
    /** Messages complete when first seen: history. */
    private readonly history = new Set<string>();
    /** Message id of each group. */
    private readonly groups = new Map<string, string>();
    /** Content blocks, in stream order. */
    private readonly blocks = new Map<string, Block>();
    private model: string | null = null;

    push(text: string): void {
        for (const { trailer, payload } of this.decoder.push(text)) {
            if (trailer) continue;
            const event = ProtoMessage.decode(payload)?.message(1);
            if (event) this.handle(event);
        }
    }

    take(): ParsedReply[] {
        return [...this.messages.values()]
            .filter((m) => m.complete && !m.taken)
            .map((m) => this.reply(m, false))
            .filter((reply) => reply.outputText !== "");
    }

    finish(end: StreamEnd): ParseOutcome {
        const untaken = [...this.messages.values()].filter((m) => !m.taken);
        const complete = untaken.filter((m) => m.complete);
        const last = complete[complete.length - 1];
        if (last) return this.outcome(last, false);
        const current = untaken[untaken.length - 1];
        if (current && end === "aborted") return this.outcome(current, true);
        if (this.messages.size > 0 && untaken.length === 0) {
            return { kind: "skip", reason: "replies already captured" };
        }
        return { kind: "skip", reason: "stream ended before the reply was complete" };
    }

    private outcome(message: AssistantMessage, cut: boolean): ParseOutcome {
        const reply = this.reply(message, cut);
        return reply.outputText === ""
            ? { kind: "skip", reason: "no assistant reply" }
            : { kind: "reply", reply };
    }

    /** The reply of a message, marked taken; `cut`: the stream ended before it was complete. */
    private reply(message: AssistantMessage, cut: boolean): ParsedReply {
        message.taken = true;
        const blocks = [...this.blocks.values()].filter(
            (b) => b.groupId !== null && this.groups.get(b.groupId) === message.id,
        );
        const thinking = blocks.filter((b) => b.kind === THINKING_BLOCK);
        const reasoningText = thinking
            .map((b) => b.text)
            .filter((t) => t !== "")
            .join("\n");
        return {
            rawModel: this.model,
            outputText: blocks
                .filter((b) => b.kind === TEXT_BLOCK)
                .map((b) => b.text)
                .filter((t) => t !== "")
                .join("\n"),
            reasoningText: reasoningText === "" ? null : reasoningText,
            hiddenReasoning: thinking.some((b) => b.text === ""),
            messageId: message.turnKey,
            partial: cut || message.stopped,
        };
    }

    private handle(event: ProtoMessage): void {
        const update = event.message(1);
        if (update) {
            this.model = update.message(2, 6)?.string(2) ?? this.model;
            const message = update.message(3);
            if (message) this.handleMessage(message);
            for (const group of update.messages(4)) {
                const id = group.string(1);
                const messageId = group.string(2);
                if (id !== null && messageId !== null) this.groups.set(id, messageId);
            }
            for (const block of update.messages(5)) this.handleBlock(block);
        }
        const delta = event.message(2);
        if (delta) {
            const block = this.blocks.get(delta.string(1) ?? "");
            if (block) block.text += delta.string(2) ?? "";
        }
    }

    private handleMessage(message: ProtoMessage): void {
        const id = message.string(1);
        if (id === null || message.varint(3) !== ASSISTANT || this.history.has(id)) return;
        const complete = message.varint(6) === 1;
        let known = this.messages.get(id);
        if (known === undefined) {
            if (complete) {
                this.history.add(id);
                return;
            }
            const turnKey = `${message.string(11) ?? id}${TURN_KEY_SUFFIX}`;
            known = { id, turnKey, complete: false, stopped: false, taken: false };
            this.messages.set(id, known);
        }
        if (complete && !known.complete) {
            known.complete = true;
            known.stopped = message.varint(7) === STOPPED_BY_USER;
        }
    }

    private handleBlock(update: ProtoMessage): void {
        const id = update.string(1);
        if (id === null) return;
        let block = this.blocks.get(id);
        if (block === undefined) {
            block = { groupId: null, kind: null, text: "" };
            this.blocks.set(id, block);
        }
        block.groupId = update.string(2) ?? block.groupId;
        block.kind = update.message(10)?.varint(1) ?? block.kind;
        const text = update.string(9);
        if (text !== null) block.text = text;
    }
}

export const claudeTimelineEndpoint: ReplyEndpoint = {
    method: "POST",
    path: TIMELINE_PATH,
    binary: true,
    createParser: () => new ClaudeTimelineParser(),
};
