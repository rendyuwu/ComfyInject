import { initDom } from "./src/dom.js";
import { initUI } from "./src/ui.js";
import { initLazyImages } from "./src/lazy-images.js";
import { initRenderCap } from "./src/render-cap.js";
import { initCleanup } from "./src/cleanup.js";
import { initLightbox } from "./src/lightbox.js";
import { initDirector } from "./src/prompter/director.js";
import { MODULE_NAME, defaultSettings, DEFAULT_PROMPTER_SEED_SYSTEM_PROMPT } from "./settings.js";
// Straight from defaults.js: this is not text any field is ever set to, only a
// fingerprint of what an earlier version shipped. Keeping it out of settings.js's
// export list keeps that list meaning "the text a Restore-default button writes".
import { DEFAULT_PROMPTER_SEED_SYSTEM_PROMPT_V10 } from "./src/prompter/defaults.js";

// Import outbound so comfyInjectInterceptor gets registered on globalThis
import "./src/outbound.js";

/**
 * Initializes ComfyInject settings.
 * Merges defaults with any existing saved settings so new
 * keys are always present after an update.
 */
function initSettings() {
    const { extensionSettings, saveSettingsDebounced } = SillyTavern.getContext();

    if (!extensionSettings[MODULE_NAME]) {
        extensionSettings[MODULE_NAME] = {};
    }

    // Merge defaults into existing settings so new keys are always present
    const saved = extensionSettings[MODULE_NAME];
    for (const key of Object.keys(defaultSettings)) {
        if (!(key in saved)) {
            saved[key] = structuredClone(defaultSettings[key]);
        }
    }

    migrateSeedSystemPrompt(saved);

    saveSettingsDebounced();
}

/**
 * Carries an untouched Seeding Instructions field forward to the current default.
 *
 * Key-by-key merging only adds keys that are missing, so an install that has ever
 * run the prompter keeps whatever seeding prompt shipped at the time — including
 * one that never mentions the chat, which would leave the chat-aware seeding pass
 * reading a CHAT SO FAR section it was never told to prefer.
 *
 * Only an exact match against a shipped string is rewritten. Anything else is the
 * user's own work, and silently overwriting an edited prompt on upgrade is the one
 * thing the Restore-default buttons exist to avoid.
 *
 * @param {Record<string, any>} saved
 */
function migrateSeedSystemPrompt(saved) {
    if (saved.prompter_seed_system_prompt !== DEFAULT_PROMPTER_SEED_SYSTEM_PROMPT_V10) return;

    saved.prompter_seed_system_prompt = DEFAULT_PROMPTER_SEED_SYSTEM_PROMPT;
    console.log("[ComfyInject] Upgraded the untouched seeding instructions to the chat-aware default");
}

// Entry point
(async () => {
    console.log("[ComfyInject] Loading...");

    initSettings();
    initLazyImages();
    initRenderCap();
    initLightbox();
    await initUI();
    initDom();
    // After initDom: the marker listener must register first so it can publish
    // the marker job this path waits on in "both" mode. Neither listener awaits
    // its work inside the emit, so registration order is now about visibility
    // rather than about holding ST's generation open.
    initDirector();
    initCleanup();

    console.log("[ComfyInject] Ready!");
})();