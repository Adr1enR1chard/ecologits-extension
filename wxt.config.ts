import preact from "@preact/preset-vite";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "wxt";

/**
 * The public key that fixes the Chromium extension ID (cjcajgolmeablbhcnpecmilhnibdionj). Without
 * it, an unpacked extension's ID derives from its folder, so loading a build from another folder
 * installs a new extension with empty storage. When the Chrome Web Store publishes the extension,
 * replace it with the store's public key, so that builds keep the store's ID.
 */
const CHROMIUM_KEY =
    "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAs7HsFeuCJn9TWOoo/mo/L5MWTmCO0i33cdUkmxxqo4V206OqeCZihY1wedH2wv/lEjL+uZ/trI2a/fKBXY74GOSGOlqgdn5i/Y93gLiUmXZXjQWTNJIc2U6vhPS1n1BiCx/yY4khbJA0apqD+K9C9er29nD1gCaNvR9iAI9ixw3ocOaFCuOuipWAWPPQyh2AgnUDB+u8r28qfi1pQ39Nn8gagzj0MFmMV2kIhbbP+R/BlG0coRN7RXffh/SfBHyOaX8tcyE/mb02kS3PLBi93KO7ISE/v3rhnAVBy6ZCD2OIIGOAkEadZy+7KuGD7rnJNsvO72FOZvUNaZ4Tr9nKLwIDAQAB";

// See https://wxt.dev/api/config.html
export default defineConfig({
    manifestVersion: 3,
    manifest: ({ browser }) => ({
        ...(browser === "firefox" ? {} : { key: CHROMIUM_KEY }),
        name: "__MSG_extName__",
        description: "__MSG_extDescription__",
        default_locale: "en",
        permissions: ["storage"],
        browser_specific_settings: {
            gecko: {
                id: "ecologits-extension@ecologits.ai",
                strict_min_version: "128.0",
            },
        },
    }),
    hooks: {
        // The gallery (`entrypoints/gallery/`) is for development only.
        "entrypoints:resolved": (wxt, entrypoints) => {
            if (wxt.config.mode !== "production") return;
            const index = entrypoints.findIndex((entrypoint) => entrypoint.name === "gallery");
            if (index !== -1) entrypoints.splice(index, 1);
        },
    },
    vite: () => ({
        plugins: [preact(), tailwindcss()],
    }),
});
