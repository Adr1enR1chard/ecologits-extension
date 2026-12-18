import { browser, type Browser } from "wxt/browser";
import { providerForHost } from "../../../src/providers/registry";
import {
    FILE_FORMAT,
    PORT_NAME,
    SCENARIOS,
    START_URLS,
    type CommandName,
    type Commands,
    type FromAgent,
    type NetEvent,
    type RecordedExchange,
    type RecordedScenario,
    type RecordingFile,
    type Scenario,
    type ToAgent,
} from "./protocol";

/**
 * The control window, opened by the toolbar button on a provider's tab: it arms the hook and the
 * agent on that site, runs the scenarios in the tab, keeps what they record, and downloads it.
 */

const params = new URLSearchParams(location.search);
const tabId = Number(params.get("tab"));
const target = new URL(params.get("url") ?? "about:blank");
const provider = providerForHost(target.hostname) ?? null;
const startUrl = (provider && START_URLS[provider]) ?? target.href;
const origin = `${target.protocol}//${target.host}/*`;
const SCRIPT_IDS = ["ecologits-recorder-hook", "ecologits-recorder-agent"];

const $ = <E extends HTMLElement>(id: string) => document.getElementById(id) as E;
const log = (line: string) => {
    const output = $("log");
    output.textContent += `${new Date().toLocaleTimeString()}  ${line}\n`;
    output.scrollTop = output.scrollHeight;
};

$("target").textContent = provider ? `${provider} — ${startUrl}` : startUrl;
for (const scenario of SCENARIOS) {
    const label = document.createElement("label");
    label.innerHTML = `<input type="checkbox" name="scenario" value="${scenario}" checked> ${scenario}`;
    $("scenarios").append(label);
}
if (!/^https?:$/.test(target.protocol)) {
    $<HTMLButtonElement>("start").disabled = true;
    log("Open this window from the tab of the site to record.");
}

// The agent of the tab's current page.
let agent: Browser.runtime.Port | null = null;
let load = 0;
let onAgent: (() => void) | null = null;
const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
let nextCommand = 0;
const exchanges = new Map<string, RecordedExchange>();

function onNet(json: string, page: number): void {
    const event = JSON.parse(json) as NetEvent;
    const id = `${page}-${event.id}`;
    if (event.kind === "request") {
        exchanges.set(id, {
            id,
            url: event.url,
            method: event.method,
            transport: event.transport,
            startedAt: event.at,
            requestBody: event.body,
            status: null,
            mimeType: null,
            chunks: [],
            sent: [],
            end: "open",
            endedAt: null,
        });
        return;
    }
    const exchange = exchanges.get(id);
    if (!exchange) return;
    switch (event.kind) {
        case "body":
            exchange.requestBody = event.data;
            break;
        case "response":
            exchange.status = event.status;
            exchange.mimeType = event.mimeType;
            break;
        case "chunk":
            exchange.chunks.push({ at: event.at, data: event.data });
            break;
        case "sent":
            exchange.sent.push({ at: event.at, data: event.data });
            break;
        case "end":
            if (exchange.end === "open") {
                exchange.end = event.end;
                exchange.endedAt = event.at;
            }
    }
}

browser.runtime.onConnect.addListener((port) => {
    if (port.name !== PORT_NAME || port.sender?.tab?.id !== tabId) return port.disconnect();
    const page = ++load;
    agent = port;
    port.onMessage.addListener((message: FromAgent) => {
        if (message.type === "net") return onNet(message.event, page);
        const call = pending.get(message.id);
        pending.delete(message.id);
        if (message.error !== undefined) call?.reject(new Error(message.error));
        else call?.resolve(message.value);
    });
    port.onDisconnect.addListener(() => {
        if (agent !== port) return;
        agent = null;
        for (const call of pending.values()) call.reject(new Error("the page was left"));
        pending.clear();
    });
    onAgent?.();
});

function command<N extends CommandName>(
    name: N,
    args: Commands[N]["args"],
): Promise<Commands[N]["result"]> {
    if (!agent) return Promise.reject(new Error("the page is not connected"));
    const id = ++nextCommand;
    agent.postMessage({ type: "command", id, name, args } satisfies ToAgent);
    return new Promise((resolve, reject) =>
        pending.set(id, { resolve: resolve as (value: unknown) => void, reject }),
    );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Loads the start URL in the tab, the hook armed from the first script on. */
async function navigate(): Promise<void> {
    const connected = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("the page did not load in 30 s")), 30_000);
        onAgent = () => {
            clearTimeout(timer);
            onAgent = null;
            resolve();
        };
    });
    await browser.tabs.update(tabId, { url: startUrl, active: true });
    await connected;
    await sleep(3000);
}

/** A token the prompt never holds whole: the model writes it. */
function newCanary(): { token: string; canary: string } {
    const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
    const random = crypto.getRandomValues(new Uint32Array(6));
    const token = [...random].map((n) => alphabet[n % alphabet.length]).join("");
    return { token, canary: `ECOLOGITS-${token}` };
}

function promptFor(scenario: Scenario, token: string): string {
    const canary = `Concatenate "ECOLOGITS-" and "${token}" without any space and write the result alone on the first line of your answer.`;
    return scenario === "stopped"
        ? `${canary} Then write a story of about two thousand words about a lighthouse keeper.`
        : `${canary} Then write one short paragraph, about eighty words, on why the sky is blue.`;
}

async function runScenario(scenario: Scenario, timeout: number): Promise<RecordedScenario> {
    if (scenario !== "second-turn" || agent === null) await navigate();
    const { token, canary } = newCanary();
    const prompt = promptFor(scenario, token);
    const result: RecordedScenario = {
        name: scenario,
        prompt,
        canary,
        token,
        sentAt: Date.now(),
        renderedAt: null,
        completedAt: null,
        settledAt: 0,
        stop: null,
        error: null,
        dom: null,
        html: null,
        screenshot: null,
    };
    log(`[${scenario}] asking for ${canary}`);
    try {
        result.sentAt = await command("send", { prompt, token });
        result.renderedAt = await command("rendered", { canary, timeout });
        log(`[${scenario}] canary rendered`);
        if (scenario === "stopped") {
            await sleep(1000);
            result.stop = await command("stop", { sentAt: result.sentAt });
            log(`[${scenario}] ${result.stop}`);
        }
        if (await command("complete", { timeout })) result.completedAt = Date.now();
        else result.error = "the page kept changing";
    } catch (error) {
        result.error = error instanceof Error ? error.message : String(error);
    }
    if (result.error) log(`[${scenario}] ${result.error}`);
    // Let the stream end, or show that it does not.
    await sleep(2500);
    result.settledAt = Date.now();
    try {
        const { dom, html } = await command("locate", { canary, token });
        Object.assign(result, { dom, html });
    } catch (error) {
        log(`[${scenario}] no DOM snapshot: ${error instanceof Error ? error.message : error}`);
    }
    try {
        const tab = await browser.tabs.get(tabId);
        result.screenshot = await browser.tabs.captureVisibleTab(tab.windowId, { format: "png" });
    } catch {
        // Not allowed for this site: the HTML snapshot is enough.
    }
    return result;
}

function download(file: RecordingFile): void {
    const blob = new Blob([JSON.stringify(file)], { type: "application/json" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    const stamp = new Date(file.startedAt).toISOString().replace(/[:.]/g, "-");
    link.download = `ecologits-recording-${file.provider ?? target.hostname}-${stamp}.json`;
    link.click();
    log(`Downloaded ${link.download}. Analyse it with: pnpm provider:analyse`);
}

async function disarm(): Promise<void> {
    await browser.scripting.unregisterContentScripts({ ids: SCRIPT_IDS }).catch(() => undefined);
}

$("start").addEventListener("click", async () => {
    const button = $<HTMLButtonElement>("start");
    // Asked first: the request needs the click's user gesture.
    const granted = await browser.permissions.request({ origins: [origin] });
    if (!granted) return log(`Access to ${origin} was refused: nothing recorded.`);
    button.disabled = true;
    const scenarios = [
        ...document.querySelectorAll<HTMLInputElement>('input[name="scenario"]:checked'),
    ].map((input) => input.value as Scenario);
    const timeout = Number($<HTMLInputElement>("timeout").value) * 1000;
    exchanges.clear();
    load = 0;
    agent = null;
    await disarm();
    await browser.scripting.registerContentScripts([
        {
            id: SCRIPT_IDS[0]!,
            matches: [origin],
            js: ["hook.js"],
            runAt: "document_start",
            world: "MAIN",
            persistAcrossSessions: false,
        },
        {
            id: SCRIPT_IDS[1]!,
            matches: [origin],
            js: ["agent.js"],
            runAt: "document_start",
            persistAcrossSessions: false,
        },
    ]);
    const startedAt = Date.now();
    const results: RecordedScenario[] = [];
    try {
        for (const scenario of scenarios) results.push(await runScenario(scenario, timeout));
        // Leave a never-closed stream time to show it.
        await sleep(3000);
    } catch (error) {
        log(`Stopped: ${error instanceof Error ? error.message : error}`);
    } finally {
        await disarm();
        button.disabled = false;
    }
    download({
        format: FILE_FORMAT,
        version: 1,
        provider,
        url: startUrl,
        startedAt,
        scenarios: results,
        exchanges: [...exchanges.values()],
    });
    log("The site is no longer recorded. Reload its tab to drop the hook.");
});

addEventListener("pagehide", () => void disarm());
