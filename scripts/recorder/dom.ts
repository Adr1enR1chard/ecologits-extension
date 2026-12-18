/**
 * Functions run in the page by `page.evaluate`: they are serialised, so each holds all it uses.
 * The DOM locator finds the element rendering the canary, its nearest ancestor with an
 * attribute that the stream also holds (the message id), the action bar that appears once the
 * reply is complete, and the attributes that change then.
 */

/** An element, with a selector suggested from its stable parts. */
export interface ElementInfo {
    selector: string;
    attributes: Record<string, string>;
}

export interface MessageElement extends ElementInfo {
    /** Ancestors between the canary's element and this one. */
    depth: number;
    attribute: string;
    value: string;
    /** The stream value it matches, and where it sits in the stream. */
    streamValue: string;
    streamPath: string;
}

export interface AttributeChange {
    selector: string;
    attribute: string;
    before: string | null;
    after: string | null;
}

export interface DomLocation {
    /** The innermost element whose text holds the canary. */
    canary: ElementInfo | null;
    /** From the canary's element up to `<body>`. */
    ancestors: ElementInfo[];
    /** Ancestors with an attribute the stream holds, nearest first. */
    messages: MessageElement[];
    actionBar: ElementInfo | null;
    /** Attributes that changed in the reply's turn between the canary's rendering and the end. */
    changes: AttributeChange[];
}

type Seen = WeakMap<Element, { attributes: Record<string, string>; visible: boolean }>;

interface RecorderWindow {
    __recorderSeen?: Partial<Record<"sent" | "rendered", Seen>>;
}

/**
 * Remembers every element and its attributes as they are when the prompt is sent, then when the
 * canary is rendered, for `locateDom` to tell what appears or changes once the reply is complete.
 */
export function markSeen(moment: "sent" | "rendered"): void {
    const seen = new WeakMap<Element, { attributes: Record<string, string>; visible: boolean }>();
    for (const element of document.querySelectorAll("*")) {
        const attributes: Record<string, string> = {};
        for (const { name, value } of element.attributes) attributes[name] = value;
        seen.set(element, { attributes, visible: element.getClientRects().length > 0 });
    }
    const recorder = window as RecorderWindow;
    recorder.__recorderSeen = { ...recorder.__recorderSeen, [moment]: seen };
}

/**
 * Marks the prompt box, the largest visible editable element, with `data-recorder-prompt`:
 * pages keep other editable elements, hidden or tiny (Quill's clipboard).
 */
export function markPromptBox(): boolean {
    const boxes = [
        ...document.querySelectorAll(
            '[contenteditable="true"], textarea:not([readonly]):not([disabled])',
        ),
    ].map((element) => {
        const rect = element.getBoundingClientRect();
        return { element, area: rect.width * rect.height };
    });
    const box = boxes.filter((b) => b.area > 0).sort((a, b) => b.area - a.area)[0];
    for (const element of document.querySelectorAll("[data-recorder-prompt]")) {
        element.removeAttribute("data-recorder-prompt");
    }
    box?.element.setAttribute("data-recorder-prompt", "");
    return box !== undefined;
}

/** Whether the prompt asking for that token is still in an editable element: not sent. */
export function promptUnsent(token: string): boolean {
    return [...document.querySelectorAll('[contenteditable="true"], textarea')].some((element) =>
        (element instanceof HTMLTextAreaElement ? element.value : element.textContent)?.includes(
            `"${token}"`,
        ),
    );
}

/** Whether the canary is rendered, outside the prompt box. */
export function canaryRendered(canary: string): boolean {
    return (document.body?.innerText ?? "").includes(canary);
}

export function locateDom({
    canary,
    token,
    ids,
}: {
    canary: string;
    /** The canary's random part, which the prompt holds too. */
    token: string;
    /** Id-like values of the stream, with where each sits. */
    ids: [string, string][];
}): DomLocation {
    const { sent, rendered } = (window as RecorderWindow).__recorderSeen ?? {};
    const visible = (element: Element) => element.getClientRects().length > 0;

    const selectorOf = (element: Element): string => {
        const testId = element.getAttribute("data-testid");
        if (testId) return `[data-testid="${testId}"]`;
        const tag = element.tagName.toLowerCase();
        if (tag.includes("-")) return tag;
        const classes = [...element.classList]
            .filter((c) => /^[a-z][a-z-]*[a-z]$/i.test(c) && c.length > 3)
            .slice(0, 2);
        return tag + classes.map((c) => `.${CSS.escape(c)}`).join("");
    };
    const info = (element: Element): ElementInfo => {
        const attributes: Record<string, string> = {};
        for (const { name, value } of element.attributes) {
            if (name !== "style")
                attributes[name] = value.length > 120 ? `${value.slice(0, 117)}…` : value;
        }
        return { selector: selectorOf(element), attributes };
    };

    // The innermost visible element holding the canary, outside editable areas.
    const holders = [...document.body.querySelectorAll("*")].filter(
        (element) =>
            element.textContent?.includes(canary) &&
            !element.closest("[contenteditable], textarea, script, style, template") &&
            ![...element.children].some((child) => child.textContent?.includes(canary)),
    );
    const holder = holders.find(visible) ?? holders[0] ?? null;
    if (holder === null)
        return { canary: null, ancestors: [], messages: [], actionBar: null, changes: [] };

    const chain: Element[] = [];
    for (
        let element: Element | null = holder;
        element && element !== document.body;
        element = element.parentElement
    ) {
        chain.push(element);
    }

    // The nearest ancestor with an attribute value the stream holds, as is or within an id.
    const matchId = (value: string): [string, string] | null => {
        if (value.length < 6 || /\s/.test(value)) return null;
        for (const [id, path] of ids) {
            if (
                id === value ||
                id.replace(/^[a-z]{1,3}_/, "") === value ||
                (value.length >= 8 && id.includes(value)) ||
                (id.length >= 8 && value.includes(id))
            ) {
                return [id, path];
            }
        }
        return null;
    };
    const messages: MessageElement[] = [];
    for (const [depth, element] of chain.entries()) {
        for (const { name, value } of element.attributes) {
            if (name === "class" || name === "style") continue;
            const match = matchId(value);
            if (match) {
                messages.push({
                    ...info(element),
                    depth,
                    attribute: name,
                    value,
                    streamValue: match[0],
                    streamPath: match[1],
                });
                break;
            }
        }
    }

    // The action bar: the outermost element holding buttons that appeared, or showed, since the
    // canary was rendered (else since the prompt was sent: a reply rendered at once), searched
    // in the reply's element, then in each ancestor.
    const buttons = (element: Element) =>
        element.querySelectorAll("button, [role='button']").length;
    const start = messages[0] ? chain[messages[0].depth]! : chain[0]!;
    let actionBar: Element | null = null;
    let turn = start;
    for (const seen of [rendered, sent]) {
        const isNew = (element: Element) => {
            const before = seen?.get(element);
            return before === undefined || (!before.visible && visible(element));
        };
        const qualifies = (element: Element) =>
            isNew(element) &&
            visible(element) &&
            buttons(element) >= 2 &&
            !element.textContent?.includes(token);
        for (
            let root: Element | null = start;
            root && root !== document.body && !actionBar;
            root = root.parentElement
        ) {
            const scope = root;
            turn = scope;
            actionBar =
                [...scope.querySelectorAll("*")].find(
                    (element) =>
                        qualifies(element) &&
                        (element.parentElement === scope || !qualifies(element.parentElement!)),
                ) ?? null;
        }
        if (actionBar) break;
    }
    if (!actionBar) turn = start;

    // Attributes that changed in the reply's turn between the canary's rendering and the end.
    const changes: AttributeChange[] = [];
    for (const element of [turn, ...turn.querySelectorAll("*")]) {
        const before = rendered?.get(element)?.attributes;
        if (!before) continue;
        const now: Record<string, string> = {};
        for (const { name, value } of element.attributes) now[name] = value;
        for (const name of new Set([...Object.keys(before), ...Object.keys(now)])) {
            if (name === "style" || before[name] === now[name]) continue;
            changes.push({
                selector: selectorOf(element),
                attribute: name,
                before: before[name] ?? null,
                after: now[name] ?? null,
            });
        }
        if (changes.length >= 20) break;
    }

    return {
        canary: info(holder),
        ancestors: chain.map(info),
        messages,
        actionBar: actionBar && info(actionBar),
        changes,
    };
}

/** The id of the last element matching a `page.ts` markup's reply selector. */
export function lastReplyId({ reply, idAttribute }: { reply: string; idAttribute: string }): {
    replies: number;
    lastId: string | null;
} {
    const replies = document.querySelectorAll(reply);
    return {
        replies: replies.length,
        lastId: replies[replies.length - 1]?.getAttribute(idAttribute) ?? null,
    };
}

export function countMatches(selector: string): number {
    return document.querySelectorAll(selector).length;
}
