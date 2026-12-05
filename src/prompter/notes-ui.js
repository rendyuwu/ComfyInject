// The editor for this chat's director note.
//
// Deliberately not a row in the settings table: a note belongs to one chat, and
// the panel is global. Same overlay as the registry editor, opened from the
// pencil button on a message so it is reachable without leaving the chat.
//
// The token Sets come from ../parse.js, which owns them. That import is safe
// here: this module is never imported by comfy.js, so it cannot close the
// parse → comfy → notes cycle notes.js avoids.

import { VALID_AR, VALID_SHOT } from "../parse.js";
import {
    MAX_DIRECTOR_NOTE_CHARS,
    clearDirectorNotes,
    readDirectorNotes,
    writeDirectorNotes,
} from "./notes.js";
import { closePrompterOverlay, openOverlay } from "./overlay.js";

/**
 * @param {HTMLSelectElement} select
 * @param {Set<string>} values
 */
function fillSelect(select, values) {
    select.appendChild(new Option("Auto — follow the prompt", ""));
    for (const value of values) select.appendChild(new Option(value, value));
}

/**
 * @param {string} label
 * @param {HTMLElement} control
 * @returns {HTMLElement}
 */
function labelled(label, control) {
    const wrap = document.createElement("label");
    wrap.style.cssText = "display: flex; flex-direction: column; gap: 4px; font-size: 13px;";
    const span = document.createElement("span");
    span.textContent = label;
    wrap.appendChild(span);
    wrap.appendChild(control);
    return wrap;
}

/**
 * Opens the editor.
 *
 * @param {object} [options]
 * @param {string} [options.sendDate] - Message a new note starts from; "" for the whole chat
 * @param {boolean} [options.allowGenerateNow] - Offer a button that runs the prompter after saving
 * @param {(() => void) | null} [options.onGenerateNow] - Called after save when the user asked to generate
 */
export function openDirectorNotes({ sendDate = "", allowGenerateNow = false, onGenerateNow = null } = {}) {
    const existing = readDirectorNotes();
    const hasExisting = !!(existing.text || existing.arPin || existing.shotPin);
    // Editing keeps the note's existing starting point. To move it, clear the
    // note and create a new one from the message that should start it.
    const scopeSendDate = hasExisting ? existing.fromSendDate : String(sendDate || "");
    const context = SillyTavern.getContext();
    const chat = Array.isArray(context.chat) ? context.chat : [];

    const body = openOverlay("Director Notes", [
        { label: "Save", icon: "fa-floppy-disk", onClick: () => save(false) },
        {
            label: "Clear",
            icon: "fa-trash",
            onClick: () => {
                clearDirectorNotes();
                closePrompterOverlay();
            },
        },
    ]);

    const intro = document.createElement("div");
    intro.style.cssText = "margin-bottom: 12px; font-size: 13px; line-height: 1.6; opacity: 0.9;";
    intro.innerHTML = [
        "One note for this chat, stored with the chat and never sent to the roleplay model.",
        "It is rendered as the <b>last</b> section of the prompter's request, after <b>Final Instructions</b>, so a correction here wins over every other instruction.",
        `The aspect-ratio and framing pins override the prompter, the marker's own values and the global locks. ${MAX_DIRECTOR_NOTE_CHARS} characters max.`,
        "The note text is read only by the dedicated prompter; the two pins apply to marker mode and Retry as well.",
    ].join("<br />");
    body.appendChild(intro);

    const label = document.createElement("label");
    label.textContent = "Note";
    label.style.cssText = "display:block; margin: 8px 0 4px; font-weight:bold;";
    body.appendChild(label);

    const textarea = document.createElement("textarea");
    textarea.className = "text_pole";
    textarea.rows = 5;
    textarea.maxLength = MAX_DIRECTOR_NOTE_CHARS;
    textarea.placeholder = "e.g. Focus only on Shiori. Her hair is short and black, her eyes brown — not silver. Do not show anyone else unless the message names them.";
    textarea.value = existing.text;
    textarea.style.cssText = "width: 100%; box-sizing: border-box;";
    body.appendChild(textarea);

    const row = document.createElement("div");
    row.style.cssText = "display: flex; gap: 16px; flex-wrap: wrap; margin-top: 12px;";
    body.appendChild(row);

    const arSelect = document.createElement("select");
    arSelect.className = "text_pole";
    fillSelect(arSelect, VALID_AR);
    arSelect.value = existing.arPin;
    row.appendChild(labelled("Aspect ratio", arSelect));

    const shotSelect = document.createElement("select");
    shotSelect.className = "text_pole";
    fillSelect(shotSelect, VALID_SHOT);
    shotSelect.value = existing.shotPin;
    row.appendChild(labelled("Camera framing", shotSelect));

    const scope = document.createElement("label");
    scope.className = "checkbox_label";
    scope.style.cssText = "margin-top: 12px;";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = !scopeSendDate;
    scope.appendChild(checkbox);
    const scopeText = document.createElement("span");
    scope.appendChild(scopeText);
    body.appendChild(scope);

    const scopeHint = document.createElement("div");
    scopeHint.style.cssText = "font-size: 12px; opacity: 0.75; margin-top: 4px;";
    body.appendChild(scopeHint);

    const updateScope = () => {
        if (checkbox.checked) {
            scopeText.textContent = "Apply to the whole chat";
            scopeHint.textContent = "The note is sent for every message, including older ones you re-illustrate.";
            return;
        }

        scopeText.textContent = "Apply from this message onward";
        const index = scopeSendDate
            ? chat.findIndex(message => String(message?.send_date ?? "") === scopeSendDate)
            : -1;
        if (!scopeSendDate) {
            scopeHint.textContent = "No starting message was captured; without one the note applies to the whole chat.";
        } else if (index === -1) {
            scopeHint.textContent = "The starting message no longer exists; the note keeps applying.";
        } else {
            scopeHint.textContent = `Starts at message ${index + 1} and applies to everything after it.`;
        }
    };
    checkbox.addEventListener("change", updateScope);
    updateScope();

    if (allowGenerateNow) {
        const generate = document.createElement("div");
        generate.className = "menu_button menu_button_icon";
        generate.style.cssText = "margin-top: 16px; display: inline-flex;";
        generate.innerHTML = '<i class="fa-solid fa-wand-magic-sparkles"></i><span>Save and illustrate this message now</span>';
        generate.addEventListener("click", () => save(true));
        body.appendChild(generate);
    }

    /**
     * @param {boolean} generateNow
     */
    function save(generateNow) {
        const fromSendDate = checkbox.checked ? "" : scopeSendDate;
        const written = writeDirectorNotes({
            text: textarea.value,
            arPin: arSelect.value,
            shotPin: shotSelect.value,
            fromSendDate,
        });

        if (!written) {
            // Two different false cases: no chat to write to, or every field
            // empty. An empty save is a clear, not an error.
            if (!SillyTavern.getContext().chatMetadata) {
                toastr.warning("Open a chat first.", "ComfyInject");
                return;
            }
            if (hasExisting) toastr.info("Director notes cleared.", "ComfyInject");
        }

        closePrompterOverlay();
        if (generateNow) onGenerateNow?.();
    }
}
