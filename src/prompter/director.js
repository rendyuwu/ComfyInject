// Orchestration for the dedicated prompter path.
//
// One character message in, zero or more images out:
//
//   CHARACTER_MESSAGE_RENDERED
//     ├─ guards: trigger mode, auto enabled, bot message with text, not already
//     │          illustrated, nothing else in flight
//     ├─ prompter/context.build()   → the system prompt
//     ├─ prompter/llm.send()        → raw reply
//     ├─ prompter/schema.validate() → { generate, reason, images[] }
//     ├─ generate === false         → record the decision and stop
//     └─ per image: resolveSeed → generateImage (serialized by src/queue.js)
//                   → append the <img> → metadata → save
//
// The <img> tag shape is identical to the marker path's, so retry, the gallery,
// the outbound rewrite and the cleanup registry all keep working untouched.
//
// Concurrency rules, deliberately stricter than the reference extensions:
// the event listener returns immediately and the request runs in the background,
// so the composer stays usable; one prompter request runs at a time and a
// message rendered mid-run is queued rather than dropped; CHAT_CHANGED aborts
// the request and clears the queue.

import { MODULE_NAME } from "../../settings.js";
import { generateImage } from "../comfy.js";
import { resolveSeed, saveLastSeed } from "../state.js";
import {
    appendImageToMessage,
    countComfyImages,
    findIndexBySendDate,
    markerJobFor,
    persistMessageImages,
    PROMPTER_RETRY_CLASS,
    renderMessageWithSuffix,
} from "../dom.js";
import { buildFailedTag, buildPrompterFailedTag, countFailedTags, countPrompterFailedTags, stripPrompterFailedTags } from "../failtag.js";
import { isTimeoutError as isFetchTimeout } from "../http.js";
import { buildImgTag } from "../imgtag.js";
import { notifyFailure, notifyWarning } from "../notify.js";
import { ensureRegistrySeeded, growRegistry, listRegistryLoraCalls, registryPromptPrefix, resetAppearanceState } from "./appearance.js";
import { buildPrompterContext } from "./context.js";
import { frameDirectionsFor, recordFrameDirections } from "./framing.js";
import { getErrorChain, isTimeoutError, runPrompter } from "./llm.js";
import { openDirectorNotes } from "./notes-ui.js";
import { parseDirective, validateDirective } from "./schema.js";
import { debugEnabled, debugLog, warnLog } from "./log.js";

// The per-message manual trigger, injected into ST's own message button row.
const DIRECT_BUTTON_CLASS = "comfyinject-direct";
const DIRECT_ICON_CLASS = "fa-wand-magic-sparkles";

// The per-message way into this chat's director note. Always available in
// dedicated mode, including on a message that already has an image — a
// correction is exactly what a second look needs.
const DIRECT_NOTES_CLASS = "comfyinject-direct-notes";
const NOTES_ICON_CLASS = "fa-pen-to-square";

// One request at a time. A message rendered while one is in flight is queued
// rather than dropped: the composer is no longer blocked by the event, so two
// bot turns can legitimately overlap with the prompter. The manual button
// reports busy instead of killing work in progress.
let inFlight = false;
let draining = false;
let epoch = 0;
/** @type {Array<() => Promise<void>>} */
const pending = [];
/** @type {AbortController | null} */
let controller = null;

/** True while a prompter request is running or waiting in the queue. */
function busy() {
    return inFlight || draining || pending.length > 0;
}

/**
 * Adds a background task to the prompter queue and starts the drain if idle.
 * @param {() => Promise<void>} work
 */
function enqueueDirector(work) {
    pending.push(work);
    void drainDirector();
}

/** Runs queued tasks one at a time. A task that throws does not stall the rest. */
async function drainDirector() {
    if (draining) return;
    draining = true;
    const drainEpoch = epoch;
    try {
        while (drainEpoch === epoch && pending.length) {
            const work = pending.shift();
            try {
                await work();
            } catch (err) {
                console.error("[ComfyInject] Background prompter task failed:", err);
            }
        }
    } finally {
        // Only the drain that owns the current epoch clears the flag. After a
        // chat change the old drain is still unwinding its job (ComfyUI cannot
        // be aborted); the new chat must not be queued behind it.
        if (drainEpoch === epoch) draining = false;
    }
}

// The previous request's stable block, so the debug log can say whether the
// cached prefix survived. Tracked here rather than in the builder because the
// preview tools build contexts too, and counting those would report invalidations
// that never reached a backend.
/** @type {string | null} */
let lastStableBlock = null;

/**
 * Records this request's stable block and reports whether it is byte-identical to
 * the previous one. The first request in a chat is neither — it is the write.
 * @param {string} text
 * @returns {boolean | "first"}
 */
function trackStableBlock(text) {
    const unchanged = lastStableBlock === null ? "first" : lastStableBlock === text;
    lastStableBlock = text;
    return unchanged;
}

/** @returns {any} */
function ctx() {
    return SillyTavern.getContext();
}

/** @returns {Record<string, any>} */
function getSettings() {
    return ctx().extensionSettings[MODULE_NAME];
}

/**
 * True when the dedicated path is switched on at all.
 * @returns {boolean}
 */
function dedicatedEnabled() {
    const mode = getSettings()?.trigger_mode;
    return mode === "dedicated" || mode === "both";
}

/**
 * Failure feedback follows the shared toast convention in src/notify.js: an
 * automatic run stays silent when the user asked for silence, but an explicitly
 * requested run always answers.
 * @param {string} text
 * @param {boolean} manual
 */
function reportFailure(text, manual) {
    notifyFailure(text, { force: manual });
}

/**
 * Rewrites the prompter-failure placeholder on a message: replaced with the one
 * `buildTag` returns, or removed when it returns nothing.
 *
 * Without a directive there is nothing to replay, so the placeholder only records
 * that the call failed and the way back is another LLM call.
 *
 * @param {string} sendDate
 * @param {number} fallbackIndex
 * @param {(() => string) | null} buildTag - Null to clear
 */
async function writePrompterFailure(sendDate, fallbackIndex, buildTag) {
    let index = findIndexBySendDate(sendDate);
    if (index === -1) index = fallbackIndex;
    const message = ctx().chat?.[index];
    if (!message || message.send_date !== sendDate) return;

    const stripped = stripPrompterFailedTags(message.mes);
    const tag = buildTag ? buildTag() : "";
    // Only when the text actually changed: a clear on a message that has no
    // placeholder would otherwise save the chat for nothing.
    if (!tag && stripped === message.mes) return;

    message.mes = stripped.trimEnd();
    if (tag) appendImageToMessage(message, tag);
    await persistMessageImages(index, message, [], { appendMetadata: true });
}

/**
 * Runs the prompter for one message and generates whatever it asks for.
 * @param {number} messageIndex
 * @param {object} options
 * @param {boolean} options.manual - True when a user clicked the per-message button
 */
async function runDirector(messageIndex, { manual }) {
    const settings = getSettings();
    const message = ctx().chat?.[messageIndex];
    if (!message) return;

    const sendDate = message.send_date;

    // A run that a chat change aborted can still be unwinding a ComfyUI job
    // while the next chat's run is already going. Keep the composer state
    // owned by the run that set it, so the old `finally` cannot clear the new
    // run's controller or in-flight flag.
    const runController = new AbortController();
    inFlight = true;
    controller = runController;
    const signal = runController.signal;

    try {
        // A credit/backend outage also fails the one-time seeding pass, which
        // memoizes the chat in `seedFailures` for the session. A user-initiated
        // retry is a fresh attempt at the whole run, so let seeding try again too.
        if (manual) resetAppearanceState();

        // One extra call on the first dedicated run in a chat, and never again.
        // It is deliberately inside the in-flight window and before the context
        // is built, so the very first image already has the registry to work from.
        await ensureRegistrySeeded({ signal });
        if (signal.aborted) return;

        let built;
        try {
            built = await buildPrompterContext({ messageIndex });
        } catch (err) {
            debugLog("context build refused", err);
            if (manual) notifyWarning(err?.message || String(err), { force: true });
            return;
        }

        debugLog("prompt assembled", {
            messageIndex,
            sections: built.sections.map(section => ({ title: section.title, chars: section.body.length })),
            chars: built.chars,
            // The two block sizes and whether the stable half is byte-identical to
            // the last request's in this chat. Without these the cache-aware
            // layout is unfalsifiable, and a regression that quietly re-breaks the
            // prefix would be invisible.
            stableChars: built.systemPrompt.length,
            volatileChars: built.volatilePrompt.length,
            stableBlockUnchanged: trackStableBlock(built.systemPrompt),
        });
        // The assembled prompt in full, not just its shape. Every misbehaving
        // prompter gets diagnosed here first, and a truncated prompt hides
        // exactly the section that went wrong.
        debugLog("stable block (system message)\n", built.systemPrompt);
        debugLog("volatile block (user message)\n", built.volatilePrompt);

        let result;
        try {
            result = await runPrompter({
                messages: built.messages,
                signal,
                // Only reached when the backend refuses schema-constrained output
                // and the schema JSON was being left out of the prompt because of
                // it. The retried request carries the full rules.
                rebuild: async (structuredMode) =>
                    (await buildPrompterContext({ messageIndex, structuredMode })).messages,
            });
        } catch (err) {
            // An abort is a skip, not an error — no toast, no partial image.
            if (signal.aborted) {
                debugLog("prompter aborted", messageIndex);
                return;
            }
            warnLog("prompter request failed", getErrorChain(err));
            await writePrompterFailure(sendDate, messageIndex, () =>
                buildPrompterFailedTag({ error: getErrorChain(err).join(" | ") })
            );
            reportFailure(
                isTimeoutError(err)
                    ? "The prompter request timed out. Press Retry on the message."
                    : "The prompter request failed. Press Retry on the message.",
                manual
            );
            return;
        }

        if (signal.aborted) return;

        let parsed;
        try {
            parsed = parseDirective(result.payload);
        } catch (err) {
            warnLog("prompter reply could not be parsed", err?.message || err);
            await writePrompterFailure(sendDate, messageIndex, () =>
                buildPrompterFailedTag({ error: getErrorChain(err).join(" | ") })
            );
            reportFailure(
                `${err?.message || "The prompter's reply could not be parsed."} Press Retry on the message.`,
                manual
            );
            return;
        }

        const validated = validateDirective(parsed, {
            maxImages: settings.prompter_max_images_per_message,
            maxTags: settings.prompter_max_tags,
            bannedTags: settings.prompter_banned_tags,
            policy: settings.prompter_generate_policy,
            // Empty unless the registry-LoRA setting is on. When it is, a call the
            // user pinned to a character is put back if the reply dropped it.
            registryLoras: listRegistryLoraCalls(),
        });
        debugLog("validated directive", {
            transport: result.transport,
            structured: result.structured,
            generate: validated.generate,
            reason: validated.reason,
            images: validated.images,
            notes: validated.notes,
        });
        // Notes mean the reply broke the contract somewhere — a defaulted ar or
        // shot, a dropped or clamped image. Worth seeing without debug mode on.
        if (validated.notes.length) warnLog("directive was corrected:", validated.notes.join("; "));

        if (!validated.generate) {
            debugLog("decision: skip", { messageIndex, reason: validated.reason });
            // A retried message the prompter now declines is not broken any more;
            // leaving the placeholder would claim otherwise.
            await writePrompterFailure(sendDate, messageIndex, null);
            if (debugEnabled()) {
                toastr.info(
                    `Prompter skipped this message${validated.reason ? `: ${validated.reason}` : ""}`,
                    "ComfyInject"
                );
            }
            return;
        }

        debugLog("decision: generate", { messageIndex, images: validated.images.length, reason: validated.reason });

        // Grow the registry from the prompter's own belief about who it drew,
        // before generation rather than after: a ComfyUI failure should not cost
        // us a newly discovered character.
        growRegistry(validated.images);

        // Re-derived rather than carried out of the builder. The roll is a pure
        // function of the target's send_date, the pools and the stored previous
        // roll, and nothing between the context build and here writes any of the
        // three — so this is the same roll the request was sent with.
        const frameDirections = frameDirectionsFor(settings, message, settings.prompter_max_images_per_message);

        const landedSlots = new Set(await generateAndAppend({
            sendDate,
            fallbackIndex: messageIndex,
            images: validated.images,
            reason: validated.reason,
            signal,
            manual,
        }));

        // Only a frame that reached the screen advances the rotation. Recording a
        // roll that ComfyUI refused, or one whose chat has since been switched
        // away from, would make the next turn avoid values nothing was drawn from.
        //
        // Per slot, not all-or-nothing, and matched by position rather than by
        // count. A failed slot is skipped rather than ending the run, so the
        // images that land are not contiguous: with image 1 failing and image 2
        // landing, exactly one image exists and it is slot 1's. Anything derived
        // from a count reads that as slot 0 and stalls the rotation on the slot
        // that actually rendered.
        const drawn = frameDirections.filter(direction => landedSlots.has(direction.slot));
        if (drawn.length && !signal.aborted) recordFrameDirections(drawn);
    } finally {
        if (controller === runController) {
            inFlight = false;
            controller = null;
        }
        // persistMessageImages() re-renders the message, which drops the hover-row
        // wand this module injects; without this the button is gone until the next
        // unrelated render. The body retry is re-injected by src/dom.js instead.
        scheduleDirectButtons();
    }
}

/**
 * Generates each approved image and appends it to the message.
 *
 * Submissions go through generateImage(), which serializes them behind the
 * marker path and the retry button. The chat can shift while ComfyUI works, so
 * the message is re-found by send_date after every await.
 *
 * @param {object} params
 * @param {string} params.sendDate
 * @param {number} params.fallbackIndex
 * @param {Array<{prompt: string, ar: string, shot: string, characters: string[]}>} params.images
 * @param {string} params.reason
 * @param {AbortSignal} params.signal
 * @param {boolean} params.manual
 * @returns {Promise<number[]>} The slot indices that actually landed in the
 * message. Positions, not a count: a failed slot is skipped rather than
 * abandoning the rest of the request, so the images that land are not
 * contiguous from 0 and a count cannot say which slot a given one was.
 */
async function generateAndAppend({ sendDate, fallbackIndex, images, reason, signal, manual }) {
    const landed = [];

    for (let i = 0; i < images.length; i++) {
        if (signal.aborted) return landed;

        let index = findIndexBySendDate(sendDate);
        if (index === -1) index = fallbackIndex;
        let message = ctx().chat?.[index];
        if (!message || message.send_date !== sendDate) {
            debugLog("target message is gone, stopping");
            return landed;
        }

        const image = images[i];
        // Outside the prompter's sight: read here, at send time, and never stored
        // in the directive, the tag or the message.
        const prefix = registryPromptPrefix(image.characters);
        const position = images.length > 1 ? ` ${i + 1}/${images.length}` : "";
        renderMessageWithSuffix(
            index,
            message,
            `<span class="comfyinject-pending">[Generating image${position}...]</span>`
        );

        // The prompter never picks seeds — that is the extension's business, and
        // letting it choose would silently defeat the seed lock.
        const seed = resolveSeed("RANDOM", index);

        let result;
        try {
            result = await generateImage({
                prompt: image.prompt,
                ar: image.ar,
                shot: image.shot,
                seed,
                messageIndex: index,
                prefix,
            });
        } catch (err) {
            console.error("[ComfyInject] Dedicated-path image generation failed:", err);
            const currentIndex = findIndexBySendDate(sendDate);
            if (currentIndex !== -1) {
                // Keep the directive rather than the disappointment. A prompter
                // reply costs an LLM call and would come back different next
                // time, so the placeholder holds this one — prompt, framing and
                // seed — and a Retry button spends nothing but an HTTP request
                // once ComfyUI is reachable again.
                const currentMessage = ctx().chat[currentIndex];
                // The retried message must not keep the old failure text next to
                // the new outcome. Stripped here, at the persist that replaces the
                // message text, so an aborted run never loses it unsaved.
                currentMessage.mes = stripPrompterFailedTags(currentMessage.mes);
                appendImageToMessage(currentMessage, buildFailedTag({
                    prompt: image.prompt,
                    ar: image.ar,
                    shot: image.shot,
                    seed,
                    error: err,
                    // Without these the placeholder has no way to re-resolve the
                    // ComfyUI-only prefix, and the Retry that exists for exactly
                    // this failure would silently drop the character LoRA.
                    characters: image.characters,
                }));
                await persistMessageImages(currentIndex, currentMessage, [], { appendMetadata: true });
            }
            reportFailure(
                isFetchTimeout(err)
                    ? "ComfyUI did not answer in time. Press Retry on the message when it is back."
                    : "Image generation failed. Press Retry on the message to try again.",
                manual
            );
            // Keep going rather than abandoning the rest of this request's slots.
            // A failed first slot leaves a Retry-able placeholder holding its own
            // prompt, framing and seed; returning here would silently discard every
            // slot after it, and the message's failure placeholder is what stops the
            // auto-director re-running, so nothing would ever ask for them again.
            // The marker path already continues past a generation_error for the same
            // reason.
            continue;
        }

        if (signal.aborted) {
            debugLog("aborted after generation, discarding the image");
            return landed;
        }

        // Re-resolve after the await: messages may have been deleted or moved.
        index = findIndexBySendDate(sendDate);
        if (index === -1) {
            debugLog("target message vanished while generating, discarding the image");
            return landed;
        }
        message = ctx().chat[index];

        saveLastSeed(result.seed);

        // Same as the failure path: the placeholder goes only as the text that
        // replaces it is written.
        message.mes = stripPrompterFailedTags(message.mes);
        appendImageToMessage(message, buildImgTag(result.imageUrl, result.prompt, result.seed));
        await persistMessageImages(index, message, [{
            ar: image.ar,
            shot: image.shot,
            promptId: result.promptId,
            filename: result.filename,
            effectiveAr: result.effectiveAr,
            effectiveShot: result.effectiveShot,
            resolution: result.resolution,
            shotTags: result.shotTags,
            repairMeta: null,
            source: "dedicated",
            reason,
            characters: image.characters,
        }], { appendMetadata: true });

        landed.push(i);
        console.log(`[ComfyInject] Prompter image appended to message ${index}`);
    }

    return landed;
}

/**
 * Starts the prompter for one rendered message as a background task.
 *
 * Called from a synchronous listener, so it never awaits: ST awaits its event
 * listeners inside `Generate`, and on the non-streaming path that await is what
 * keeps `is_send_press` true until the whole prompter + ComfyUI pipeline is
 * done. In "both" mode the marker path has already started its own job under
 * this send_date; waiting for it here (not in the emit) preserves the rule that
 * a marker image wins, without holding ST's generation open.
 * @param {string} sendDate
 */
function scheduleAutoDirector(sendDate) {
    const runEpoch = epoch;

    enqueueDirector(async () => {
        const markerJob = markerJobFor(sendDate);
        if (markerJob) {
            try {
                await markerJob;
            } catch {
                // dom.js logs its own failure; the message text is the source of truth.
            }
        }
        if (runEpoch !== epoch) return;
        // Settings can change while a task waits in the queue.
        if (!dedicatedEnabled() || !getSettings()?.prompter_auto) return;

        const index = findIndexBySendDate(sendDate);
        if (index === -1) return;
        const message = ctx().chat?.[index];
        if (!message || message.is_user || message.is_system) return;
        if (!String(message.mes ?? "").trim()) return;

        // Checked now as well as in the listener: the marker path may have
        // written an image or a failure placeholder while this task waited.
        if (countComfyImages(message.mes) > 0 || countFailedTags(message.mes) > 0 || countPrompterFailedTags(message.mes) > 0) {
            debugLog("skipping: the message already has an image, failed image or failed prompter", index);
            return;
        }

        await runDirector(index, { manual: false });
    });
}

/**
 * CHARACTER_MESSAGE_RENDERED handler.
 *
 * Synchronous on purpose: it must return before the prompter runs. The actual
 * work is queued, and in both mode the dedicated task waits for the marker
 * path's job before deciding the message is unillustrated.
 * @param {number} index
 * @param {string} [type] - ST's own reason for the render, second argument of the
 * event. "first_message" is the greeting.
 */
function onCharacterMessage(index, type) {
    if (!dedicatedEnabled()) return;
    if (!getSettings()?.prompter_auto) return;

    // The greeting is not a turn. It is card text the roleplay model never wrote,
    // it is the same for every chat started on that card, and SillyTavern re-emits
    // it on every open of a chat that still holds nothing else (script.js:7643's
    // `chat.length === 1` branch, and again on a greeting swipe at script.js:9859).
    // Illustrating it spends a prompter call and an image before the story has a
    // first beat to illustrate. The per-message button still works on it, which
    // is the whole difference between "never" and "not on its own".
    if (type === "first_message") {
        debugLog("skipping: the greeting is not a turn", index);
        return;
    }

    const message = ctx().chat?.[index];
    if (!message || message.is_user || message.is_system) return;
    if (!String(message.mes ?? "").trim()) return;

    // A failure placeholder counts as an image here. It already holds a directive
    // this prompter wrote, and its Retry button is a cheaper and more faithful way
    // to get the picture than a second LLM call that would invent a new prompt.
    // A prompter-failure placeholder counts too: a re-render of that message must
    // not quietly spend another LLM call on it, and its own Retry is that call's
    // deliberate trigger. In both mode the marker path has not written its result
    // yet, so the queued task checks again after waiting for it.
    if (countComfyImages(message.mes) > 0 || countFailedTags(message.mes) > 0 || countPrompterFailedTags(message.mes) > 0) {
        debugLog("skipping: the message already has an image, failed image or failed prompter", index);
        return;
    }

    scheduleAutoDirector(message.send_date);
}

/**
 * Reading context must never outlive its chat: abort whatever is in flight and
 * drop the state, then re-mount the manual buttons for the new chat.
 */
function onChatChanged() {
    // Queued work belongs to the old chat. Bump the epoch so a task already
    // waiting on a marker job drops out, and empty the queue so nothing starts.
    epoch++;
    pending.length = 0;
    draining = false;

    if (controller) {
        controller.abort(new DOMException("Chat changed", "AbortError"));
        controller = null;
    }
    inFlight = false;
    lastStableBlock = null;
    resetAppearanceState();
    scheduleDirectButtons();
}

/**
 * Swaps the manual button between its icon and a spinner.
 * @param {HTMLElement} button
 * @param {boolean} busy
 */
function setButtonBusy(button, busy) {
    button.classList.toggle(DIRECT_ICON_CLASS, !busy);
    button.classList.toggle("fa-spinner", busy);
    button.classList.toggle("fa-spin", busy);
    button.style.pointerEvents = busy ? "none" : "";
}

/**
 * Swaps the icon inside the body retry button; the label stays put.
 * @param {HTMLElement} button
 * @param {boolean} busy
 */
function setRetryBusy(button, busy) {
    const icon = button.querySelector("i");
    if (icon) {
        icon.classList.toggle("fa-rotate", !busy);
        icon.classList.toggle("fa-spinner", busy);
        icon.classList.toggle("fa-spin", busy);
    }
    button.style.pointerEvents = busy ? "none" : "";
}

/**
 * Adds the manual trigger to every bot message's button row, and removes them
 * all again when the dedicated path is switched off.
 *
 * Like the retry buttons, these are pure DOM injection and never persisted —
 * ST's sanitizer strips anything custom out of a message's saved text.
 *
 * The prompter Retry beside a failure placeholder is injected by src/dom.js with
 * every other retry button, so it survives renders this module never sees.
 */
export function addDirectButtons() {
    const enabled = dedicatedEnabled();

    if (!enabled) {
        document.querySelectorAll(`.${DIRECT_BUTTON_CLASS}, .${DIRECT_NOTES_CLASS}`)
            .forEach(button => button.remove());
        return;
    }

    for (const node of document.querySelectorAll("#chat .mes")) {
        if (node.getAttribute("is_user") === "true") continue;
        if (node.getAttribute("is_system") === "true") continue;

        const row = node.querySelector(".extraMesButtons");
        if (!row) continue;

        if (!row.querySelector(`.${DIRECT_NOTES_CLASS}`)) {
            const notesButton = document.createElement("div");
            notesButton.className = `mes_button ${DIRECT_NOTES_CLASS} fa-solid ${NOTES_ICON_CLASS}`;
            notesButton.title = "ComfyInject: add a director note for this chat";
            row.prepend(notesButton);
        }

        if (row.querySelector(`.${DIRECT_BUTTON_CLASS}`)) continue;

        const button = document.createElement("div");
        button.className = `mes_button ${DIRECT_BUTTON_CLASS} fa-solid ${DIRECT_ICON_CLASS}`;
        button.title = "ComfyInject: ask the prompter to illustrate this message";
        row.prepend(button);
    }
}

/**
 * ST re-renders the message DOM after swipes and edits, so the buttons are
 * re-added on the same 100 ms delay the retry buttons use.
 */
function scheduleDirectButtons() {
    setTimeout(addDirectButtons, 100);
}

/**
 * Delegated click handler, bound once. The buttons themselves come and go with
 * every re-render.
 * @param {MouseEvent} event
 */
async function onDirectClick(event) {
    const target = /** @type {HTMLElement | null} */ (event.target);
    const retry = target?.closest?.(`.${PROMPTER_RETRY_CLASS}`);
    const button = target?.closest?.(`.${DIRECT_BUTTON_CLASS}`);
    const notesButton = target?.closest?.(`.${DIRECT_NOTES_CLASS}`);
    if (!(retry instanceof HTMLElement)
        && !(button instanceof HTMLElement)
        && !(notesButton instanceof HTMLElement)) return;

    event.preventDefault();
    event.stopPropagation();

    // Editing a note is always allowed, even while the prompter is busy: it is
    // the next request that reads it, not this one. Only the explicit "generate
    // now" path below has to respect the in-flight guard.
    if (notesButton instanceof HTMLElement) {
        const index = Number(notesButton.closest(".mes")?.getAttribute("mesid"));
        if (!Number.isInteger(index) || index < 0) return;
        const message = ctx().chat?.[index];
        if (!message) return;

        const sendDate = message.send_date || "";
        openDirectorNotes({
            sendDate,
            allowGenerateNow: true,
            onGenerateNow: async () => {
                if (busy()) {
                    toastr.info("The prompter is already working on a message.", "ComfyInject");
                    return;
                }
                // Re-resolved after the overlay, since the message may have moved.
                const fresh = findIndexBySendDate(sendDate);
                if (fresh !== -1) await runDirector(fresh, { manual: true });
            },
        });
        return;
    }

    if (busy()) {
        toastr.info("The prompter is already working on a message.", "ComfyInject");
        return;
    }

    if (retry instanceof HTMLElement) {
        // The placeholder is saved text and outlives a switch away from the
        // dedicated path, so say why this cannot run rather than doing nothing.
        if (!dedicatedEnabled()) {
            toastr.info("Switch the trigger mode back to Dedicated or Both to retry the prompter.", "ComfyInject");
            return;
        }
        // By send_date, not mesid: the placeholder outlives deletions above it.
        const sendDate = retry.dataset.senddate;
        const index = findIndexBySendDate(sendDate);
        if (index === -1) return;

        setRetryBusy(retry, true);
        try {
            await runDirector(index, { manual: true });
        } finally {
            setRetryBusy(retry, false);
        }
        return;
    }

    const index = Number(button.closest(".mes")?.getAttribute("mesid"));
    if (!Number.isInteger(index) || index < 0) return;

    setButtonBusy(button, true);
    try {
        await runDirector(index, { manual: true });
    } finally {
        setButtonBusy(button, false);
    }
}

/**
 * Registers the dedicated path's listeners.
 * Must be called after initDom(): the marker listener publishes its per-message
 * job under the send_date before this listener runs, and the queued dedicated
 * task is what waits for it in "both" mode. The wait must not happen inside
 * ST's event emit, so both listeners return immediately.
 */
export function initDirector() {
    const { eventSource, event_types } = ctx();

    eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, onCharacterMessage);
    eventSource.on(event_types.CHAT_CHANGED, onChatChanged);

    for (const type of [event_types.MESSAGE_SWIPED, event_types.MESSAGE_UPDATED, event_types.MESSAGE_EDITED]) {
        eventSource.on(type, scheduleDirectButtons);
    }
    eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, scheduleDirectButtons);
    eventSource.on(event_types.USER_MESSAGE_RENDERED, scheduleDirectButtons);

    document.addEventListener("click", onDirectClick, true);

    scheduleDirectButtons();

    console.log("[ComfyInject] Prompter director initialized");
}
