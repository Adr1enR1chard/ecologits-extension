/**
 * `pnpm provider:record:extension`: builds the recorder extension into `.recorder-extension/`
 * (git-ignored), to load unpacked in Chrome. See `docs/adding-a-provider.md`.
 */
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { build } from "esbuild";

const here = new URL("./", import.meta.url);
const out = new URL("../../../.recorder-extension/", import.meta.url);
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
await build({
    entryPoints: {
        hook: new URL("hook.entry.ts", here).pathname,
        agent: new URL("agent.ts", here).pathname,
        control: new URL("control.ts", here).pathname,
        background: new URL("background.ts", here).pathname,
    },
    outdir: out.pathname,
    bundle: true,
    format: "iife",
    target: "chrome111",
    // `import.meta.env` is Vite's: the provider registry reads it.
    define: { "import.meta.env": "undefined" },
    logLevel: "warning",
});
for (const file of ["manifest.json", "control.html"]) {
    copyFileSync(new URL(file, here), new URL(file, out));
}
console.log(
    `Built ${out.pathname}\nLoad it in chrome://extensions (Developer mode, "Load unpacked"), or reload it there after a rebuild.`,
);
