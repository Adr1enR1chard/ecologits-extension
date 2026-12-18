import type { PageLocation } from "../dom";

/**
 * What the recorder extension's parts say to each other, and the file it downloads, which
 * `pnpm provider:analyse` reads. The hook (main world) reports the network to the agent (content
 * script) by DOM events; the agent relays it to the control window over a port and runs the
 * control window's commands in the page.
 */

/** Hook → agent: a network event, as JSON. */
export const NET_EVENT = "ecologits-recorder:net";
/** Hook → agent: the hook is installed. */
export const HELLO_EVENT = "ecologits-recorder:hello";
/** Agent → hook: send the events, those buffered first. */
export const READY_EVENT = "ecologits-recorder:ready";

/** The port the agent opens to the control window. */
export const PORT_NAME = "ecologits-recorder";

/**
 * How an exchange ended: `load` (the body was read to its end), `abort` (the page cancelled
 * it, or left), `failed: <error>`, `closed` (a WebSocket), or `open` while it goes on.
 */
export type End = "load" | "abort" | `failed: ${string}` | "closed" | "open";

/** Bytes travel as base64. */
export type NetEvent =
    | {
          kind: "request";
          id: string;
          at: number;
          /** `fetch`, `XHR`, `WebSocket` or `EventSource`. */
          transport: string;
          method: string;
          url: string;
          body: string | null;
      }
    /** A request body read after the request started (a `Blob`, a `Request`). */
    | { kind: "body"; id: string; data: string }
    | { kind: "response"; id: string; at: number; status: number; mimeType: string | null }
    /** A response chunk or received WebSocket frame (`chunk`), a sent frame (`sent`). */
    | { kind: "chunk" | "sent"; id: string; at: number; data: string }
    | { kind: "end"; id: string; at: number; end: End };

export const SCENARIOS = ["normal", "second-turn", "stopped"] as const;
export type Scenario = (typeof SCENARIOS)[number];

/** The commands the agent runs in the page, with their argument and result. */
export interface Commands {
    /** Types the prompt and submits it: when it left the prompt box. */
    send: { args: { prompt: string; token: string }; result: number };
    /** Waits for the canary on the page: when it showed. */
    rendered: { args: { canary: string; timeout: number }; result: number };
    /** Presses the stop button: what happened. */
    stop: { args: { sentAt: number }; result: string };
    /** Waits for the page to stop changing: whether it did before the timeout. */
    complete: { args: { timeout: number }; result: boolean };
    locate: {
        args: { canary: string; token: string };
        result: { dom: PageLocation; html: string };
    };
}
export type CommandName = keyof Commands;

export type ToAgent = { type: "command"; id: number; name: CommandName; args: unknown };
export type FromAgent =
    | { type: "net"; event: string }
    | { type: "result"; id: number; value?: unknown; error?: string };

export interface RecordedChunk {
    /** `Date.now()` when it arrived. */
    at: number;
    /** Base64. */
    data: string;
}

export interface RecordedExchange {
    id: string;
    url: string;
    method: string;
    transport: string;
    startedAt: number;
    /** Base64. */
    requestBody: string | null;
    status: number | null;
    mimeType: string | null;
    /** Response body chunks, or received WebSocket frames. */
    chunks: RecordedChunk[];
    /** Sent WebSocket frames. */
    sent: RecordedChunk[];
    end: End;
    endedAt: number | null;
}

export interface RecordedScenario {
    name: Scenario;
    prompt: string;
    canary: string;
    token: string;
    sentAt: number;
    renderedAt: number | null;
    completedAt: number | null;
    /** When the scenario ended, its streams left a few seconds to close. */
    settledAt: number;
    /** What happened to the stop button, in the scenario that presses it. */
    stop: string | null;
    error: string | null;
    dom: PageLocation | null;
    /** The page's HTML at the end of the scenario. */
    html: string | null;
    /** A PNG data URL of the tab, when the browser allowed it. */
    screenshot: string | null;
}

export const FILE_FORMAT = "ecologits-recording";

/** The file the extension downloads. Times are `Date.now()` values. */
export interface RecordingFile {
    format: typeof FILE_FORMAT;
    version: 1;
    /** The provider id, `null` for a site no provider serves yet. */
    provider: string | null;
    /** Where each new conversation started. */
    url: string;
    startedAt: number;
    scenarios: RecordedScenario[];
    exchanges: RecordedExchange[];
}

/** Where each provider's web app starts a new conversation. */
export const START_URLS: Readonly<Record<string, string>> = {
    chatgpt: "https://chatgpt.com/",
    claude: "https://claude.ai/new",
    gemini: "https://gemini.google.com/app",
};
