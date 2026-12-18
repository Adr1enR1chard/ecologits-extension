/**
 * `pnpm provider:record [file]`: finds where a provider streams its replies and how its page
 * renders them, from a recording made in the user's own Chrome by the recorder extension
 * (`pnpm provider:record:extension`). It locates each scenario's canary in the recorded
 * responses and in the page, compares them with the provider's `capture.ts` and `page.ts`, and
 * writes the streams, snapshots and `report.md` to `recordings/<provider>/<timestamp>/`,
 * git-ignored. See `docs/adding-a-provider.md`.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Window } from "happy-dom";
import type { ProviderCapture } from "../../src/capture/types";
import { PROVIDERS, providerForHost } from "../../src/providers/registry";
import type { ProviderPage } from "../../src/providers/types";
import {
    checkCapture,
    checkMarkup,
    findCarriers,
    matchMessages,
    type MarkupCheck,
} from "./analyse";
import { FILE_FORMAT, type RecordingFile } from "./extension/protocol";
import { idCandidates } from "./locate";
import { bodiesOf, decodeExchange, type Exchange } from "./network";
import { renderReport, type ScenarioResult } from "./report";

const ROOT = new URL("../../", import.meta.url);
const DOWNLOADS = join(homedir(), "Downloads");

const USAGE = `Usage: pnpm provider:record [file]

Analyses a recording the recorder extension downloaded: by default the newest
${DOWNLOADS}/ecologits-recording-*.json.
Build the extension with pnpm provider:record:extension (see docs/adding-a-provider.md).`;

const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { help: { type: "boolean", default: false } },
});
if (values.help) {
    console.log(USAGE);
    process.exit(0);
}

function newestDownload(): string | null {
    if (!existsSync(DOWNLOADS)) return null;
    const files = readdirSync(DOWNLOADS)
        .filter((name) => /^ecologits-recording-.*\.json$/.test(name))
        .map((name) => join(DOWNLOADS, name));
    return files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] ?? null;
}

const input = positionals[0] ?? newestDownload();
if (input === null) {
    console.error(`No recording found.\n\n${USAGE}`);
    process.exit(1);
}
const file = JSON.parse(readFileSync(input, "utf8")) as RecordingFile;
if (file.format !== FILE_FORMAT || file.version !== 1) {
    console.error(`${input} is not a recording of the recorder extension.\n\n${USAGE}`);
    process.exit(1);
}
console.log(`Analysing ${input}`);

const hostname = new URL(file.url).hostname;
const provider =
    file.provider ??
    providerForHost(hostname) ??
    hostname.replace(/^www\./, "").replace(/\./g, "-");
const providerDir = new URL(`src/providers/${provider}/`, ROOT);

async function load<T>(name: string): Promise<T | null> {
    const module = new URL(name, providerDir);
    return existsSync(module) ? ((await import(module.href)) as { default: T }).default : null;
}
const capture = await load<ProviderCapture>("capture.ts");
const page = await load<ProviderPage>("page.ts");
const hosts = PROVIDERS.find((p) => p.id === provider)?.hosts ?? [hostname];

const date = new Date(file.startedAt);
const out = new URL(`recordings/${provider}/${date.toISOString().replace(/[:.]/g, "-")}/`, ROOT);
for (const dir of ["streams", "snapshots"]) mkdirSync(new URL(dir, out), { recursive: true });

const exchanges = file.exchanges.map(decodeExchange);
const window = new Window({ url: file.url });

const results = file.scenarios.map((recorded): ScenarioResult => {
    const { name, canary } = recorded;
    const carriers = findCarriers(exchanges, canary, recorded.settledAt);
    const primary = carriers[0];
    console.log(
        primary
            ? `[${name}] canary in ${primary.exchange.method} ${primary.exchange.url.host}${primary.exchange.url.pathname} (${primary.location.format})`
            : `[${name}] no response carried the canary${recorded.error ? ` (${recorded.error})` : ""}`,
    );
    const ids = primary
        ? idCandidates(bodiesOf(primary.exchange), primary.location.format)
        : new Map<string, string>();
    let snapshot: string | null = null;
    const markups: MarkupCheck[] = [];
    if (recorded.html !== null) {
        snapshot = `snapshots/${name}.html`;
        writeFileSync(new URL(snapshot, out), recorded.html);
        const document = new window.DOMParser().parseFromString(recorded.html, "text/html");
        for (const [index, markup] of (page?.markups ?? []).entries()) {
            markups.push(checkMarkup(markup, index, document as unknown as ParentNode));
        }
    }
    const png = recorded.screenshot?.match(/^data:image\/png;base64,(.*)$/)?.[1];
    if (png) writeFileSync(new URL(`snapshots/${name}.png`, out), Buffer.from(png, "base64"));
    return {
        name,
        prompt: recorded.prompt,
        canary,
        sentAt: recorded.sentAt,
        renderedAt: recorded.renderedAt,
        completedAt: recorded.completedAt,
        stop: recorded.stop,
        error: recorded.error,
        carriers,
        capture: primary && capture ? checkCapture(capture, hosts, primary, canary) : null,
        dom: recorded.dom && {
            ...recorded.dom,
            messages: matchMessages(recorded.dom.ancestors, ids),
        },
        markups,
        snapshot,
    };
});
await window.happyDOM.close();

/** Writes every exchange's bodies and the index of them; returns each one's stream file. */
function writeStreams(exchanges: Iterable<Exchange>, origin: number): Map<string, string> {
    const files = new Map<string, string>();
    const index = [];
    let n = 0;
    for (const exchange of exchanges) {
        const name = `streams/${String(++n).padStart(4, "0")}-${exchange.method}-${exchange.url.host}${exchange.url.pathname
            .replace(/[^\w.-]+/g, "_")
            .slice(0, 80)}`;
        let stream: string | null = null;
        if (exchange.transport === "WebSocket") {
            const frames = [
                ...exchange.chunks.map((c) => ({ ...c, direction: "received" })),
                ...exchange.sent.map((c) => ({ ...c, direction: "sent" })),
            ].sort((a, b) => a.at - b.at);
            if (frames.length > 0) {
                stream = `${name}.frames.jsonl`;
                writeFileSync(
                    new URL(stream, out),
                    frames
                        .map((f) =>
                            JSON.stringify({
                                at: f.at - origin,
                                direction: f.direction,
                                base64: Buffer.from(f.data).toString("base64"),
                            }),
                        )
                        .join("\n") + "\n",
                );
            }
        } else if (exchange.chunks.length > 0) {
            stream = `${name}.body`;
            writeFileSync(new URL(stream, out), Buffer.concat(exchange.chunks.map((c) => c.data)));
        }
        if (exchange.requestBody !== null) {
            writeFileSync(new URL(`${name}.request`, out), exchange.requestBody);
        }
        if (stream !== null) files.set(exchange.id, stream);
        index.push({
            method: exchange.method,
            url: exchange.url.href,
            transport: exchange.transport,
            status: exchange.status,
            mimeType: exchange.mimeType,
            startedAt: exchange.startedAt - origin,
            end: exchange.end,
            endedAt: exchange.endedAt === null ? null : exchange.endedAt - origin,
            chunks: exchange.chunks.length,
            bytes: exchange.chunks.reduce((sum, c) => sum + c.data.length, 0),
            file: stream,
            request: exchange.requestBody === null ? null : `${name}.request`,
        });
    }
    writeFileSync(new URL("network.json", out), JSON.stringify(index, null, 2) + "\n");
    return files;
}

const files = writeStreams(exchanges, file.startedAt);
writeFileSync(
    new URL("scenarios.json", out),
    JSON.stringify(
        results.map(({ carriers, ...rest }) => ({
            ...rest,
            carriers: carriers.map((c) => ({
                request: `${c.exchange.method} ${c.exchange.url.href}`,
                file: files.get(c.exchange.id) ?? null,
                location: c.location,
                canaryAt: c.canaryAt - rest.sentAt,
                endAtReply: c.endAtReply,
                end: c.exchange.end,
            })),
        })),
        null,
        2,
    ) + "\n",
);
const relative = (url: URL) => url.pathname.slice(ROOT.pathname.length);
writeFileSync(
    new URL("report.md", out),
    renderReport({
        provider,
        url: file.url,
        date,
        scenarios: results,
        captureFile: capture ? relative(new URL("capture.ts", providerDir)) : null,
        pageFile: page ? relative(new URL("page.ts", providerDir)) : null,
        files,
    }),
);
console.log(`\nReport: ${relative(new URL("report.md", out))}`);
