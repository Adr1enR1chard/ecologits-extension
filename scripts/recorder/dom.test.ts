// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { locateDom } from "./dom";

describe("the DOM locator", () => {
    it("finds the canary in the reply, not in the conversation's titles", () => {
        document.body.innerHTML = `
            <aside><nav><a href="/chat/1"><span>ECOLOGITS-AB23CD lighthouse story</span></a></nav></aside>
            <main>
                <h2>ECOLOGITS-AB23CD lighthouse story</h2>
                <div data-testid="assistant-message" data-turn-key="m-1">
                    <h3 class="sr-only">Claude replied: ECOLOGITS-AB23CD</h3>
                    <p>ECOLOGITS-AB23CD</p>
                </div>
            </main>
            <div contenteditable="true">Concatenate "ECOLOGITS-" and "AB23CD"</div>`;
        const dom = locateDom({ canary: "ECOLOGITS-AB23CD", token: "AB23CD" });
        expect(dom.canary?.selector).toBe("p");
        expect(dom.ancestors[1]?.attributes["data-turn-key"]).toBe("m-1");
    });
});
