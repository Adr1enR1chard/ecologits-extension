import type { CaptureCheck, Carrier, MarkupCheck } from "./analyse";
import type { DomLocation, MessageElement } from "./dom";
import { formatSteps } from "./locate";
import type { Exchange } from "./network";
import { generalisePaths } from "./paths";

export interface ScenarioResult {
    name: string;
    prompt: string;
    canary: string;
    sentAt: number;
    renderedAt: number | null;
    completedAt: number | null;
    /** What happened to the stop button, in the scenario that presses it. */
    stop: string | null;
    error: string | null;
    carriers: Carrier[];
    capture: CaptureCheck | null;
    dom: DomLocation | null;
    markups: MarkupCheck[];
    snapshot: string | null;
}

export interface Recording {
    provider: string;
    url: string;
    date: Date;
    scenarios: ScenarioResult[];
    /** `src/providers/<id>/capture.ts` and `page.ts`, when they exist. */
    captureFile: string | null;
    pageFile: string | null;
    /** Stream file of each exchange, by id. */
    files: ReadonlyMap<string, string>;
}

const code = (text: string) => `\`${text.replace(/`/g, "'")}\``;
const cell = (text: string) => text.replace(/\|/g, "\\|");

function seconds(ms: number): string {
    return `${ms >= 0 ? "+" : "−"}${(Math.abs(ms) / 1000).toFixed(1)} s`;
}

function request(exchange: Exchange): string {
    return `${exchange.method} ${exchange.url.host}${exchange.url.pathname}`;
}

/** How an exchange ended, then and at the end of the recording when it changed since. */
function ending(carrier: Carrier): string {
    const name = (end: string) => (end === "open" ? "never closed" : end);
    const now = carrier.exchange.end;
    return now === carrier.endAtReply
        ? name(now)
        : `${name(carrier.endAtReply)}, then ${name(now)}`;
}

function endpointSection(recording: Recording): string[] {
    const lines = ["## Reply endpoint", ""];
    const primaries = recording.scenarios.flatMap((s) =>
        s.carriers[0] ? [[s, s.carriers[0]] as const] : [],
    );
    if (primaries.length === 0) {
        return [...lines, "No recorded response carried a canary.", ""];
    }
    lines.push(
        "The response that carried each scenario's canary first. Times are from the prompt's submission.",
        "",
        "| Scenario | Request | Transport | Format | Status | Started | Canary | Ended |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
    );
    for (const [scenario, carrier] of primaries) {
        const { exchange } = carrier;
        lines.push(
            `| ${scenario.name} | ${code(cell(request(exchange)))} | ${exchange.transport} | ${
                carrier.location.format
            } | ${exchange.status ?? "—"} ${cell(exchange.mimeType ?? "")} | ${seconds(
                exchange.startedAt - scenario.sentAt,
            )} | ${seconds(carrier.canaryAt - scenario.sentAt)} | ${ending(carrier)} |`,
        );
    }
    const preconnected = primaries.filter(([s, c]) => c.exchange.startedAt < s.sentAt);
    if (preconnected.length > 0) {
        lines.push(
            "",
            `Started before the prompt was sent (preconnected) in: ${preconnected
                .map(([s]) => s.name)
                .join(", ")}.`,
        );
    }

    const methods = [...new Set(primaries.map(([, c]) => c.exchange.method))];
    const hosts = [...new Set(primaries.map(([, c]) => c.exchange.url.host))];
    const transports = [...new Set(primaries.map(([, c]) => c.exchange.transport))];
    lines.push(
        "",
        `- Method: ${methods.map(code).join(", ")}`,
        `- Host: ${hosts.map(code).join(", ")}`,
        `- Path, generalised across scenarios: ${generalisePaths(
            primaries.map(([, c]) => c.exchange.url.pathname),
        )
            .map(code)
            .join(", ")}`,
        `- Query parameters: ${
            [...new Set(primaries.flatMap(([, c]) => [...c.exchange.url.searchParams.keys()]))]
                .map(code)
                .join(", ") || "none"
        }`,
        `- Transport: ${transports.join(", ")}`,
        `- Request body: ${[
            ...new Set(
                primaries.map(([, c]) =>
                    c.exchange.requestBody === null
                        ? "none"
                        : `${c.exchange.requestBody.length} bytes`,
                ),
            ),
        ].join(", ")}`,
        "",
        "Where the canary sits (decoders, outermost first, then the path within each). " +
            "_Concatenated_: only the values at that path, joined in stream order, hold it: " +
            "the stream sends deltas.",
        "",
    );
    for (const [scenario, carrier] of primaries) {
        for (const hit of carrier.location.hits.slice(0, 5)) {
            lines.push(
                `- ${scenario.name}: ${code(formatSteps(hit.steps))}${
                    hit.concatenated ? " (concatenated)" : ""
                }`,
            );
        }
    }

    lines.push("", `### Compared with ${code(recording.captureFile ?? "capture.ts")}`, "");
    if (recording.captureFile === null) {
        lines.push("The provider has no `capture.ts` yet.");
    } else {
        for (const [scenario] of primaries) {
            const check = scenario.capture;
            if (check === null) continue;
            if (check.endpoint !== null) {
                lines.push(
                    `- ${scenario.name}: **match**, endpoint ${check.endpoint + 1}; its parser: ${
                        check.parser
                    }`,
                );
            } else {
                lines.push(`- ${scenario.name}: **mismatch**, no endpoint matches:`);
                check.problems.forEach((problems, i) =>
                    lines.push(`    - endpoint ${i + 1}: ${problems.join("; ")}`),
                );
            }
        }
    }

    const others = recording.scenarios.flatMap((s) =>
        s.carriers.slice(1).map((c) => [s, c] as const),
    );
    if (others.length > 0) {
        lines.push("", "### Other responses carrying the canary", "");
        for (const [scenario, carrier] of others) {
            lines.push(
                `- ${scenario.name}: ${code(request(carrier.exchange))}, ${
                    carrier.exchange.transport
                }, ${carrier.location.format}, canary at ${seconds(
                    carrier.canaryAt - scenario.sentAt,
                )}: ${code(formatSteps(carrier.location.hits[0]!.steps))}`,
            );
        }
    }
    return [...lines, ""];
}

function attributes(record: Record<string, string>): string {
    return Object.entries(record)
        .filter(([name]) => name !== "class")
        .map(
            ([name, value]) =>
                `${name}="${value.length > 120 ? `${value.slice(0, 117)}…` : value}"`,
        )
        .join(" ");
}

/** Whether a reply id is the located message's, as is or within its stream id. */
function isMessageId(id: string | null, messages: readonly MessageElement[]): boolean {
    return (
        id !== null &&
        id.length >= 6 &&
        messages.some((m) => m.value === id || m.streamValue.endsWith(id) || m.value.includes(id))
    );
}

function domSection(recording: Recording): string[] {
    const lines = ["## DOM", ""];
    for (const scenario of recording.scenarios) {
        lines.push(`### ${scenario.name}`, "");
        const dom = scenario.dom;
        if (dom === null || dom.canary === null) {
            lines.push("The canary was not found in the page.", "");
            continue;
        }
        lines.push(`- Canary rendered in: ${code(dom.canary.selector)}`);
        if (dom.messages.length === 0) {
            lines.push("- Message element: no ancestor has an attribute the stream holds");
        }
        for (const m of dom.messages) {
            lines.push(
                `- Message element, ${m.depth} levels above: ${code(m.selector)}, whose ${code(
                    `${m.attribute}="${m.value}"`,
                )} matches ${code(m.streamValue)} at ${code(m.streamPath)} in the stream`,
            );
        }
        lines.push(
            `- Action bar (appeared once the reply was complete): ${
                dom.actionBar
                    ? `${code(dom.actionBar.selector)} ${code(attributes(dom.actionBar.attributes))}`
                    : "not found"
            }`,
        );
        if (dom.changes.length > 0) {
            lines.push("- Attributes changed while the reply completed:");
            for (const change of dom.changes) {
                lines.push(
                    `    - ${code(change.selector)} ${change.attribute}: ${code(
                        String(change.before),
                    )} → ${code(String(change.after))}`,
                );
            }
        }
        lines.push(
            "- Ancestors, from the canary's element:",
            ...dom.ancestors
                .slice(0, 12)
                .map((a) => `    - ${code(a.selector)} ${code(attributes(a.attributes))}`),
        );
        if (recording.pageFile !== null) {
            for (const check of scenario.markups) {
                const sameId = isMessageId(check.lastId, dom.messages);
                const ok = check.lastId !== null && check.anchors === 1 && sameId;
                lines.push(
                    `- ${code(recording.pageFile)} markup ${check.index + 1}: **${
                        ok ? "match" : "mismatch"
                    }**: ${check.replies} replies, last id ${code(String(check.lastId))}${
                        dom.messages.length > 0
                            ? sameId
                                ? " (the message's)"
                                : " (not the message's)"
                            : ""
                    }, ${check.anchors ?? 0} elements match its anchor${
                        check.anchor ? ` ${code(check.anchor)}` : ""
                    }`,
                );
            }
        }
        if (scenario.snapshot) lines.push(`- Snapshot: ${code(scenario.snapshot)}`);
        lines.push("");
    }
    return lines;
}

export function renderReport(recording: Recording): string {
    const lines = [
        `# ${recording.provider}: recording of ${recording.date.toISOString()}`,
        "",
        `Recorded by the recorder extension on ${recording.url}, analysed by \`pnpm provider:record\`. Each scenario asks for a canary.`,
        "",
        "| Scenario | Canary | Rendered | Complete | Notes |",
        "| --- | --- | --- | --- | --- |",
        ...recording.scenarios.map(
            (s) =>
                `| ${s.name} | ${code(s.canary)} | ${
                    s.renderedAt === null ? "no" : seconds(s.renderedAt - s.sentAt)
                } | ${s.completedAt === null ? "no" : seconds(s.completedAt - s.sentAt)} | ${cell(
                    [s.stop, s.error].filter(Boolean).join("; "),
                )} |`,
        ),
        "",
        ...endpointSection(recording),
        ...domSection(recording),
        "## Files",
        "",
        "- `network.json`: every request recorded, with its stream file.",
        "- `streams/`: response bodies as received (`.body`), request bodies (`.request`), " +
            "WebSocket frames (`.frames.jsonl`).",
        "- `snapshots/`: the page after each scenario, and a screenshot when the browser allowed it.",
        "- `scenarios.json`: the scenarios' results, DOM locations included.",
        "",
        "They hold the conversations: never commit them. Anonymise a stream with " +
            "`pnpm fixtures:anonymise` before making it a fixture.",
        "",
    ];
    for (const [scenario, carrier] of recording.scenarios.flatMap((s) =>
        s.carriers[0] ? [[s, s.carriers[0]] as const] : [],
    )) {
        const file = recording.files.get(carrier.exchange.id);
        if (file) lines.push(`- ${scenario.name}'s stream: ${code(file)}`);
    }
    return lines.join("\n") + "\n";
}
