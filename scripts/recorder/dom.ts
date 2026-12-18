/**
 * Functions the recorder extension's agent runs in the page. The DOM locator finds the element
 * rendering the canary and its ancestors, the action bar that appears once the reply is
 * complete, and the attributes that change then. Which ancestor carries the message id is found
 * afterwards, against the stream (`matchMessages`).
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

/** What the page shows of a scenario's reply. */
export interface PageLocation {
    /** The innermost element whose text holds the canary. */
    canary: ElementInfo | null;
    /** From the canary's element up to `<body>`. */
    ancestors: ElementInfo[];
    actionBar: ElementInfo | null;
    /** Attributes that changed in the reply's turn between the canary's rendering and the end. */
    changes: AttributeChange[];
}

export interface DomLocation extends PageLocation {
    /** Ancestors with an attribute the stream holds, nearest first. */
    messages: MessageElement[];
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
/**
 * Where the canary is not the reply: the prompt box, and the navigation, where the
 * conversation's title may hold it (a sidebar comes before the transcript in the page).
 */
const NOT_REPLY =
    "[contenteditable], textarea, script, style, template, nav, aside, [role='navigation']";

/** The innermost elements whose text holds the canary, outside `NOT_REPLY`. */
function canaryHolders(canary: string): Element[] {
    return [...document.body.querySelectorAll("*")].filter(
        (element) =>
            element.textContent?.includes(canary) &&
            !element.closest(NOT_REPLY) &&
            ![...element.children].some((child) => child.textContent?.includes(canary)),
    );
}

/** Whether the canary is rendered, outside the prompt box and the navigation. */
/**
 * The reply's element holds the canary alone, as the prompt asks: a title the site makes of the
 * conversation, in the sidebar or above the transcript, holds more ("ECOLOGITS-… lighthouse
 * story"), and so does a screen-reader heading ("Claude replied: ECOLOGITS-…").
 */
function holdsOnly(element: Element, canary: string): boolean {
    return element.textContent?.trim() === canary;
}

/** Whether the reply rendered the canary, alone in its element. */
export function canaryRendered(canary: string): boolean {
    // `innerText` first: cheap, and only what is rendered.
    if (!(document.body?.innerText ?? "").includes(canary)) return false;
    return canaryHolders(canary).some(
        (element) => holdsOnly(element, canary) && element.getClientRects().length > 0,
    );
}

export function locateDom({
    canary,
    token,
}: {
    canary: string;
    /** The canary's random part, which the prompt holds too. */
    token: string;
}): PageLocation {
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
            if (name !== "style") attributes[name] = value;
        }
        return { selector: selectorOf(element), attributes };
    };

    // The innermost visible element holding the canary, outside editable areas.
    // The canary alone first, then anywhere; visible first; the last one, the newest reply
    // being below the rest.
    const holders = canaryHolders(canary);
    const alone = holders.filter((element) => holdsOnly(element, canary));
    const holder =
        alone.findLast(visible) ??
        holders.findLast(visible) ??
        alone.at(-1) ??
        holders.at(-1) ??
        null;
    if (holder === null) return { canary: null, ancestors: [], actionBar: null, changes: [] };

    const chain: Element[] = [];
    for (
        let element: Element | null = holder;
        element && element !== document.body;
        element = element.parentElement
    ) {
        chain.push(element);
    }

    // The action bar: the outermost element holding buttons that appeared, or showed, since the
    // canary was rendered (else since the prompt was sent: a reply rendered at once), searched
    // in the canary's element, then in each ancestor.
    const buttons = (element: Element) =>
        element.querySelectorAll("button, [role='button']").length;
    const start = chain[0]!;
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
        actionBar: actionBar && info(actionBar),
        changes,
    };
}
