import { browser } from "wxt/browser";
import { canaryRendered, locateDom, markPromptBox, markSeen, promptUnsent } from "../dom";
import {
    HELLO_EVENT,
    NET_EVENT,
    PORT_NAME,
    READY_EVENT,
    type CommandName,
    type Commands,
    type FromAgent,
    type ToAgent,
} from "./protocol";

/**
 * The recorder's content script, on the site being recorded while a recording runs: relays the
 * hook's network events to the control window, and runs its commands in the page. It types and
 * clicks with ordinary DOM events, which the page can tell from the user's.
 */

const port = browser.runtime.connect({ name: PORT_NAME });
let connected = true;
port.onDisconnect.addListener(() => {
    connected = false;
});
const post = (message: FromAgent) => {
    if (connected) port.postMessage(message);
};

document.addEventListener(NET_EVENT, (event) =>
    post({ type: "net", event: (event as CustomEvent<string>).detail }),
);
const ready = () => document.dispatchEvent(new CustomEvent(READY_EVENT));
document.addEventListener(HELLO_EVENT, ready);
ready();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(check: () => T, timeout: number, every = 200): Promise<T> {
    const deadline = Date.now() + timeout;
    for (;;) {
        const value = check();
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`timed out after ${timeout / 1000} s`);
        await sleep(every);
    }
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

function visibleButton(selector: string): HTMLButtonElement | null {
    return (
        [...document.querySelectorAll<HTMLButtonElement>(selector)].find(
            (button) => button.getClientRects().length > 0 && !button.disabled,
        ) ?? null
    );
}

function promptBox(): HTMLElement {
    const box = document.querySelector<HTMLElement>("[data-recorder-prompt]");
    if (!box) throw new Error("the prompt box is gone");
    return box;
}

function pressEnter(): void {
    const box = promptBox();
    box.focus();
    for (const type of ["keydown", "keypress", "keyup"]) {
        box.dispatchEvent(
            new KeyboardEvent(type, {
                key: "Enter",
                code: "Enter",
                keyCode: 13,
                which: 13,
                bubbles: true,
                cancelable: true,
            }),
        );
    }
}

/** Types the prompt at the end of the prompt box, as the browser's own text insertion. */
function typePrompt(prompt: string, token: string): void {
    const box = promptBox();
    box.focus();
    if (box instanceof HTMLTextAreaElement || box instanceof HTMLInputElement) {
        box.setSelectionRange(box.value.length, box.value.length);
    } else {
        const range = document.createRange();
        range.selectNodeContents(box);
        range.collapse(false);
        const selection = getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
    }
    // Deprecated, yet the one way for script to insert text as typing does, through the
    // editor's own input handling (ProseMirror, Quill, React's textarea).
    document.execCommand("insertText", false, prompt);
    if (!promptUnsent(token)) throw new Error("the prompt box did not take the text");
}

const COMMANDS: {
    [N in CommandName]: (args: Commands[N]["args"]) => Promise<Commands[N]["result"]>;
} = {
    async send({ prompt, token }) {
        await until(markPromptBox, 30_000);
        typePrompt(prompt, token);
        await sleep(500);
        markSeen("sent");
        let sentAt = Date.now();
        pressEnter();
        // Enter may not submit (the page still busy, a send button still disabled): retry
        // with the send button, then Enter again.
        for (let attempt = 0; attempt < 10; attempt++) {
            await sleep(attempt === 0 ? 300 : 1500);
            if (!promptUnsent(token)) return sentAt;
            const send = visibleButton(SEND_BUTTON);
            if (attempt % 2 === 0 && send) send.click();
            else pressEnter();
            sentAt = Date.now();
        }
        if (!promptUnsent(token)) return sentAt;
        throw new Error("the page did not send the prompt (Enter, then its send button)");
    },
    async rendered({ canary, timeout }) {
        await until(() => canaryRendered(canary), timeout);
        const at = Date.now();
        markSeen("rendered");
        return at;
    },
    async stop({ sentAt }) {
        const stop = await until(() => visibleButton(STOP_BUTTON), 5000).catch(() => null);
        if (!stop) return "no stop button found: the reply was not stopped";
        stop.click();
        return `stopped at ${((Date.now() - sentAt) / 1000).toFixed(1)} s`;
    },
    async complete({ timeout }) {
        // No stop button, and the same text for 3 seconds.
        const deadline = Date.now() + timeout;
        let last = -1;
        let stableSince = Date.now();
        while (Date.now() < deadline) {
            const length = document.body.innerText.length;
            if (length !== last || visibleButton(STOP_BUTTON)) {
                last = length;
                stableSince = Date.now();
            } else if (Date.now() - stableSince >= 3000) {
                return true;
            }
            await sleep(500);
        }
        return false;
    },
    async locate({ canary, token }) {
        return {
            dom: locateDom({ canary, token }),
            html: `<!DOCTYPE html>\n${document.documentElement.outerHTML}`,
        };
    },
};

port.onMessage.addListener((message: ToAgent) => {
    if (message.type !== "command") return;
    const run = COMMANDS[message.name] as (args: unknown) => Promise<unknown>;
    run(message.args).then(
        (value) => post({ type: "result", id: message.id, value }),
        (error: unknown) =>
            post({
                type: "result",
                id: message.id,
                error: error instanceof Error ? error.message : String(error),
            }),
    );
});
