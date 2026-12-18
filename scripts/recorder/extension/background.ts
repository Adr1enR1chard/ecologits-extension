import { browser } from "wxt/browser";

/** The toolbar button opens the control window for its tab. */
browser.action.onClicked.addListener((tab) => {
    if (tab.id === undefined) return;
    const query = new URLSearchParams({ tab: String(tab.id), url: tab.url ?? "" });
    void browser.windows.create({
        // The page is not one WXT knows of: its path types do not list it.
        url: (browser.runtime.getURL as (path: string) => string)(`/control.html?${query}`),
        type: "popup",
        width: 480,
        height: 560,
    });
});
