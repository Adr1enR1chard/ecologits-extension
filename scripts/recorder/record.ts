/**
 * `pnpm provider:record <provider-id|url>`: finds where a provider streams its replies and how
 * its page renders them. It opens the web app in Chromium with a persistent profile, where the
 * user signs in by hand, records the page's network over the DevTools protocol, sends prompts
 * asking for a canary token, and locates the canary in the responses and in the DOM. The
 * recording and its `report.md` go to `recordings/<provider>/<timestamp>/`, git-ignored. See
 * `docs/adding-a-provider.md`.
 */
import { randomInt } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { chromium, type Page } from "@playwright/test";
import type { ProviderCapture } from "../../src/capture/types";
import { PROVIDERS, providerForHost } from "../../src/providers/registry";
import type { ProviderPage } from "../../src/providers/types";
import { anchorSelector, checkCapture, findCarriers, type MarkupCheck } from "./analyse";
import {
    canaryRendered,
    countMatches,
    lastReplyId,
    locateDom,
    markPromptBox,
    promptUnsent,
    markSeen,
} from "./dom";
import { idCandidates } from "./locate";
import { bodiesOf, NetworkRecorder, type Exchange } from "./network";
import { renderReport, type ScenarioResult } from "./report";

const ROOT = new URL("../../", import.meta.url);

/** Where each provider's web app starts a new conversation. */
const START_URLS: Readonly<Record<string, string>> = {
    chatgpt: "https://chatgpt.com/",
    claude: "https://claude.ai/new",
    gemini: "https://gemini.google.com/app",
};

const SCENARIOS = ["normal", "second-turn", "stopped"] as const;
type Scenario = (typeof SCENARIOS)[number];

const USAGE = `Usage: pnpm provider:record <${PROVIDERS.map((p) => p.id).join("|")}|url> [options]

  --yes                  do not wait for Enter before the scenarios (already signed in)
  --scenarios <list>     comma-separated, among ${SCENARIOS.join(", ")} (default: all)
  --channel <channel>    a browser installed on this machine: chrome, msedge…
  --timeout <seconds>    how long to wait for each reply (default: 120)`;

const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        yes: { type: "boolean", default: false },
        scenarios: { type: "string", default: SCENARIOS.join(",") },
        channel: { type: "string" },
        timeout: { type: "string", default: "120" },
        help: { type: "boolean", default: false },
    },
});
const target = positionals[0];
if (values.help || target === undefined) {
    console.log(USAGE);
    process.exit(target === undefined && !values.help ? 1 : 0);
}
const scenarios = values.scenarios.split(",").map((s) => s.trim());
const unknown = scenarios.filter((s) => !(SCENARIOS as readonly string[]).includes(s));
if (unknown.length > 0) {
    console.error(`Unknown scenarios: ${unknown.join(", ")}\n\n${USAGE}`);
    process.exit(1);
}
const timeout = Number(values.timeout) * 1000;

/** The provider id, and the URL that starts a new conversation. */
function resolveTarget(arg: string): { provider: string; url: string } {
    const meta = PROVIDERS.find((p) => p.id === arg);
    if (meta) return { provider: meta.id, url: START_URLS[meta.id] ?? `https://${meta.hosts[0]}/` };
    let url: URL;
    try {
        url = new URL(/^https?:\/\//.test(arg) ? arg : `https://${arg}`);
    } catch {
        console.error(`Neither a provider nor a URL: ${arg}\n\n${USAGE}`);
        process.exit(1);
    }
    const provider =
        providerForHost(url.hostname) ?? url.hostname.replace(/^www\./, "").replace(/\./g, "-");
    return { provider, url: url.href };
}

const { provider, url } = resolveTarget(target);
const providerDir = new URL(`src/providers/${provider}/`, ROOT);

async function load<T>(file: string): Promise<T | null> {
    const module = new URL(file, providerDir);
    return existsSync(module) ? ((await import(module.href)) as { default: T }).default : null;
}
const capture = await load<ProviderCapture>("capture.ts");
const page_ = await load<ProviderPage>("page.ts");
const hosts = PROVIDERS.find((p) => p.id === provider)?.hosts ?? [new URL(url).hostname];

const date = new Date();
const out = new URL(`recordings/${provider}/${date.toISOString().replace(/[:.]/g, "-")}/`, ROOT);
for (const dir of ["streams", "snapshots"]) mkdirSync(new URL(dir, out), { recursive: true });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs a function of `dom.ts` in the page. */
async function run<A, R>(page: Page, fn: (arg: A) => R, arg: A): Promise<R> {
    // tsx names functions with an `__name` helper, which the page does not have.
    await page.evaluate("globalThis.__name ??= (f) => f");
    return page.evaluate<R, A>(fn as never, arg);
}

/** A token the prompt never holds whole: the model writes it. */
function newCanary(): { token: string; canary: string } {
    const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
    const token = Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join("");
    return { token, canary: `ECOLOGITS-${token}` };
}

function promptFor(scenario: Scenario, token: string): string {
    const canary = `Concatenate "ECOLOGITS-" and "${token}" without any space and write the result alone on the first line of your answer.`;
    return scenario === "stopped"
        ? `${canary} Then write a story of about two thousand words about a lighthouse keeper.`
        : `${canary} Then write one short paragraph, about eighty words, on why the sky is blue.`;
}

const SEND_BUTTON = [
    'button[aria-label*="send" i]',
    'button[aria-label*="envoyer" i]',
    'button[data-testid*="send" i]',
].join(", ");
const STOP_BUTTON = [
    'button[aria-label*="stop" i]',
    'button[aria-label*="arrêter" i]',
    'button[aria-label*="interrompre" i]',
    'button[data-testid*="stop" i]',
].join(", ");

/** Waits until the page stops changing: no stop button, and the same text for 3 seconds. */
async function waitForCompletion(page: Page): Promise<boolean> {
    const deadline = Date.now() + timeout;
    let last = -1;
    let stableSince = Date.now();
    while (Date.now() < deadline) {
        const length = await page.evaluate(() => document.body.innerText.length);
        const streaming = await page.locator(STOP_BUTTON).filter({ visible: true }).count();
        if (length !== last || streaming > 0) {
            last = length;
            stableSince = Date.now();
        } else if (Date.now() - stableSince >= 3000) {
            return true;
        }
        await sleep(500);
    }
    return false;
}

async function runScenario(
    page: Page,
    recorder: NetworkRecorder,
    scenario: Scenario,
): Promise<ScenarioResult> {
    if (scenario !== "second-turn") {
        await page.goto(url, { waitUntil: "domcontentloaded" });
        await sleep(3000);
    }
    const { token, canary } = newCanary();
    const prompt = promptFor(scenario, token);
    const result: ScenarioResult = {
        name: scenario,
        prompt,
        canary,
        sentAt: Date.now(),
        renderedAt: null,
        completedAt: null,
        stop: null,
        error: null,
        carriers: [],
        capture: null,
        dom: null,
        markups: [],
        snapshot: null,
    };
    console.log(`\n[${scenario}] asking for ${canary}`);
    try {
        await page.waitForFunction(markPromptBox, undefined, { timeout: 30_000 });
        await page.locator("[data-recorder-prompt]").click({ timeout: 10_000 });
        await page.keyboard.insertText(prompt);
        await sleep(500);
        await run(page, markSeen, "sent");
        result.sentAt = Date.now();
        await page.keyboard.press("Enter");
        // Enter may not submit (the page still busy, a send button still disabled): retry with
        // the send button, then Enter again.
        for (let attempt = 0; attempt < 10 && (await run(page, promptUnsent, token)); attempt++) {
            await sleep(1500);
            const send = page.locator(SEND_BUTTON).filter({ visible: true }).first();
            if (attempt % 2 === 0 && (await send.count()) > 0) {
                await send.click({ timeout: 2000 }).catch(() => undefined);
            } else {
                await page
                    .locator("[data-recorder-prompt]")
                    .click({ timeout: 2000 })
                    .catch(() => undefined);
                await page.keyboard.press("Enter");
            }
            result.sentAt = Date.now();
        }
        if (await run(page, promptUnsent, token)) {
            throw new Error("the page did not send the prompt (Enter, then its send button)");
        }
        await page.waitForFunction(canaryRendered, canary, { timeout, polling: 200 });
        result.renderedAt = Date.now();
        await run(page, markSeen, "rendered");
        if (scenario === "stopped") {
            await sleep(1000);
            const stop = page.locator(STOP_BUTTON).filter({ visible: true }).first();
            try {
                await stop.click({ timeout: 5000 });
                result.stop = `stopped at ${((Date.now() - result.sentAt) / 1000).toFixed(1)} s`;
            } catch {
                result.stop = "no stop button found: the reply was not stopped";
            }
        }
        if (await waitForCompletion(page)) result.completedAt = Date.now();
        else result.error = "the page kept changing";
    } catch (error) {
        result.error = error instanceof Error ? error.message.split("\n")[0]! : String(error);
    }
    if (result.error) console.log(`[${scenario}] ${result.error}`);
    // Let the stream end, or show that it does not.
    await sleep(2500);
    await recorder.settle();

    result.carriers = findCarriers(recorder.exchanges.values(), canary);
    const primary = result.carriers[0];
    if (primary && capture) result.capture = checkCapture(capture, hosts, primary, canary);
    console.log(
        primary
            ? `[${scenario}] canary in ${primary.exchange.method} ${primary.exchange.url.host}${primary.exchange.url.pathname} (${primary.location.format})`
            : `[${scenario}] no response carried the canary`,
    );

    const ids = primary
        ? [...idCandidates(bodiesOf(primary.exchange), primary.location.format)].slice(0, 5000)
        : [];
    result.dom = await run(page, locateDom, { canary, token, ids });
    for (const [index, markup] of (page_?.markups ?? []).entries()) {
        const { replies, lastId } = await run(page, lastReplyId, {
            reply: markup.reply,
            idAttribute: markup.idAttribute,
        });
        const anchor = anchorSelector(markup, lastId);
        const anchors = anchor === null ? null : await run(page, countMatches, anchor);
        result.markups.push({ index, replies, lastId, anchor, anchors } satisfies MarkupCheck);
    }
    await page.screenshot({ path: new URL(`snapshots/${scenario}.png`, out).pathname });
    result.snapshot = `snapshots/${scenario}.html`;
    writeFileSync(new URL(result.snapshot, out), await page.content());
    return result;
}

/** Writes every exchange's bodies and the index of them; returns each one's stream file. */
function writeStreams(exchanges: Iterable<Exchange>, origin: number): Map<string, string> {
    const files = new Map<string, string>();
    const index = [];
    let n = 0;
    for (const exchange of exchanges) {
        const name = `streams/${String(++n).padStart(4, "0")}-${exchange.method}-${exchange.url.host}${exchange.url.pathname
            .replace(/[^\w.-]+/g, "_")
            .slice(0, 80)}`;
        let file: string | null = null;
        if (exchange.transport === "WebSocket") {
            const frames = [
                ...exchange.chunks.map((c) => ({ ...c, direction: "received" })),
                ...exchange.sent.map((c) => ({ ...c, direction: "sent" })),
            ].sort((a, b) => a.at - b.at);
            if (frames.length > 0) {
                file = `${name}.frames.jsonl`;
                writeFileSync(
                    new URL(file, out),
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
            file = `${name}.body`;
            writeFileSync(new URL(file, out), Buffer.concat(exchange.chunks.map((c) => c.data)));
        }
        if (exchange.requestBody !== null) {
            writeFileSync(new URL(`${name}.request`, out), exchange.requestBody);
        }
        if (file !== null) files.set(exchange.id, file);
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
            file,
            request: exchange.requestBody === null ? null : `${name}.request`,
        });
    }
    writeFileSync(new URL("network.json", out), JSON.stringify(index, null, 2) + "\n");
    return files;
}

const profile = new URL(`.recorder-profile/${provider}/`, ROOT);
const context = await chromium.launchPersistentContext(profile.pathname, {
    headless: false,
    channel: values.channel,
    viewport: null,
});
const page = context.pages()[0] ?? (await context.newPage());
const recorder = new NetworkRecorder(await context.newCDPSession(page));
await recorder.start();
const origin = Date.now();
await page.goto(url, { waitUntil: "domcontentloaded" });

if (!values.yes) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    await rl.question(
        `\nThe browser profile is ${profile.pathname}.\nSign in by hand in the browser window if needed (this script never handles credentials), dismiss any dialog, then press Enter here. `,
    );
    rl.close();
}

const results: ScenarioResult[] = [];
for (const scenario of scenarios as Scenario[]) {
    results.push(await runScenario(page, recorder, scenario));
}
// Leave a never-closed stream time to show it.
await sleep(3000);
await recorder.settle();
// Closing the page cancels what is still open: keep the ends as they were.
recorder.stop();
await context.close();

const files = writeStreams(recorder.exchanges.values(), origin);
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
const relative = (file: URL) => file.pathname.slice(ROOT.pathname.length);
writeFileSync(
    new URL("report.md", out),
    renderReport({
        provider,
        url,
        date,
        scenarios: results,
        captureFile: capture ? relative(new URL("capture.ts", providerDir)) : null,
        pageFile: page_ ? relative(new URL("page.ts", providerDir)) : null,
        files,
    }),
);
console.log(`\nReport: ${relative(new URL("report.md", out))}`);
