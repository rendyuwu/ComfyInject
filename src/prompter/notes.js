// The per-chat director's notes.
//
// A roleplay moves: the user wants the next images to focus on one character,
// to stop showing a place, to correct a detail the last render got wrong. The
// standing instruction fields are extension settings, so a note written for one
// chat would follow the user into every other one, and Author's Note also feeds
// the roleplay model. This is the image-only channel that belongs to one chat.
//
//   chatMetadata.comfyinject_director_notes = {
//     text, arPin, shotPin, fromSendDate, updatedAt
//   }
//
// Two halves, deliberately different:
//   text    — prose for the prompter, rendered as the last section of the
//             volatile message, after FINAL INSTRUCTIONS. It never reaches the
//             roleplay model.
//   ar/shot — render-level pins, applied in src/comfy.js. A note that says
//             "landscape from now on" must survive a model that ignores prose,
//             and it must hold for the marker path and the retry button too,
//             not only for the dedicated prompter.
//
// Omitted from the stable block on purpose: a note is per-chat and edited
// mid-roleplay, so it belongs in the half that is charged per message anyway.
// Editing it therefore never invalidates the cached system prefix.
//
// No import of ../parse.js here. That module imports ../comfy.js, which is the
// module that reads the pins, so importing its token Sets would close a cycle.
// Pins are validated against the live resolution and shot-tag maps instead —
// the same maps the renderer uses, so a pin that validates is renderable.

import { MODULE_NAME } from "../../settings.js";
import { substituteTrimmed } from "../macros.js";

export const DIRECTOR_NOTES_KEY = "comfyinject_director_notes";

// Sent on every request for as long as the note lives, so it is capped like a
// registry entry rather than trusted. A correction is a sentence or three.
export const MAX_DIRECTOR_NOTE_CHARS = 1000;

// The contract that makes the notes worth reading. It travels with the section
// so it exists exactly when there is a note, and so a user does not have to
// restate why the text is there.
const DIRECTOR_NOTES_DISCIPLINE =
    "These are corrections and standing preferences from the user about the images, not story content. Obey them for every image from here on and let them win over APPEARANCE REGISTRY or any earlier instruction when they conflict. Do not copy this text into the prompt, and do not invent details beyond it.";

/** @returns {any} */
function ctx() {
    return SillyTavern.getContext();
}

/** @returns {Record<string, any>} */
function getSettings() {
    return ctx().extensionSettings?.[MODULE_NAME] || {};
}

/**
 * The pin, or "" when the current settings cannot render it.
 * @param {any} value
 * @returns {string}
 */
function validArPin(value) {
    const pin = String(value ?? "").trim();
    return pin && getSettings().resolutions?.[pin] ? pin : "";
}

/**
 * @param {any} value
 * @returns {string}
 */
function validShotPin(value) {
    const pin = String(value ?? "").trim();
    return pin && getSettings().shot_tags?.[pin] !== undefined ? pin : "";
}

function saveMetadata() {
    const context = ctx();
    if (typeof context.saveMetadataDebounced === "function") context.saveMetadataDebounced();
    else if (typeof context.saveMetadata === "function") context.saveMetadata();
}

/**
 * The note this chat carries, normalized. Always returns the full shape, so
 * callers never have to guard every field.
 *
 * @returns {{text: string, arPin: string, shotPin: string, fromSendDate: string, updatedAt: number}}
 */
export function readDirectorNotes() {
    const raw = ctx().chatMetadata?.[DIRECTOR_NOTES_KEY];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return { text: "", arPin: "", shotPin: "", fromSendDate: "", updatedAt: 0 };
    }

    return {
        text: String(raw.text ?? "").trim().slice(0, MAX_DIRECTOR_NOTE_CHARS),
        arPin: validArPin(raw.arPin),
        shotPin: validShotPin(raw.shotPin),
        fromSendDate: typeof raw.fromSendDate === "string" ? raw.fromSendDate.trim() : "",
        updatedAt: Number(raw.updatedAt) || 0,
    };
}

/**
 * Writes the note, or deletes the key when every field is empty.
 *
 * An empty write is a clear, not a tombstone: unlike a registry entry, there is
 * no automatic source that would rewrite a note the user deleted.
 *
 * @param {{text?: string, arPin?: string, shotPin?: string, fromSendDate?: string}} note
 * @returns {boolean} True when a note was stored
 */
export function writeDirectorNotes({ text = "", arPin = "", shotPin = "", fromSendDate = "" } = {}) {
    const metadata = ctx().chatMetadata;
    if (!metadata) return false;

    const clean = {
        text: String(text ?? "").trim().slice(0, MAX_DIRECTOR_NOTE_CHARS),
        arPin: validArPin(arPin),
        shotPin: validShotPin(shotPin),
        fromSendDate: String(fromSendDate ?? "").trim(),
        updatedAt: Date.now(),
    };

    if (!clean.text && !clean.arPin && !clean.shotPin) {
        delete metadata[DIRECTOR_NOTES_KEY];
        saveMetadata();
        return false;
    }

    metadata[DIRECTOR_NOTES_KEY] = clean;
    saveMetadata();
    return true;
}

/** @returns {boolean} True when something was removed */
export function clearDirectorNotes() {
    const metadata = ctx().chatMetadata;
    if (!metadata || !(DIRECTOR_NOTES_KEY in metadata)) return false;
    delete metadata[DIRECTOR_NOTES_KEY];
    saveMetadata();
    return true;
}

/**
 * Whether the note applies to a given message.
 *
 * `fromSendDate` is looked up in the live chat rather than compared as a string:
 * send_date is the stable key, and its format is SillyTavern's business. If the
 * message the note started on was deleted, the note keeps applying — a deleted
 * anchor must not silently switch a correction off.
 *
 * @param {{text: string, arPin: string, shotPin: string, fromSendDate: string}} notes
 * @param {any[]} chat
 * @param {number} targetIndex
 * @returns {boolean}
 */
export function notesApplyAt(notes, chat, targetIndex) {
    if (!notes || (!notes.text && !notes.arPin && !notes.shotPin)) return false;

    const index = Math.floor(Number(targetIndex));
    if (!Number.isFinite(index) || index < 0) return true;
    if (!notes.fromSendDate) return true;

    const from = Array.isArray(chat)
        ? chat.findIndex(message => String(message?.send_date ?? "") === notes.fromSendDate)
        : -1;
    return from === -1 || index >= from;
}

/**
 * The note as a prompt section, or nothing when it does not apply.
 *
 * Placed after FINAL INSTRUCTIONS by the caller. FINAL stays the override for
 * every other piece of text; a director note is the user's newest statement and
 * therefore the last thing read before the ask.
 *
 * @param {number} targetIndex
 * @returns {Array<{title: string, body: string}>}
 */
export function buildDirectorNotesSection(targetIndex) {
    const notes = readDirectorNotes();
    const chat = Array.isArray(ctx().chat) ? ctx().chat : [];
    if (!notesApplyAt(notes, chat, targetIndex)) return [];

    const lines = [];
    const text = substituteTrimmed(notes.text);
    if (text) lines.push(text);
    if (notes.arPin) lines.push(`Aspect ratio is fixed to ${notes.arPin}; compose the image for that frame shape.`);
    if (notes.shotPin) lines.push(`Camera framing is fixed to ${notes.shotPin}.`);
    if (!lines.length) return [];

    return [{
        title: "DIRECTOR NOTES (from the user)",
        body: [DIRECTOR_NOTES_DISCIPLINE, "", ...lines].join("\n"),
    }];
}

/**
 * The pins in force for one message, for the renderer.
 *
 * Empty when there is no note, when the note starts later, or when a pin names
 * a token the current settings cannot render. src/comfy.js applies these ahead
 * of the global locks, so every path — marker, dedicated, retry — obeys them.
 *
 * @param {number} messageIndex
 * @returns {{arPin: string, shotPin: string}}
 */
export function readDirectorPinsFor(messageIndex) {
    const notes = readDirectorNotes();
    const chat = Array.isArray(ctx().chat) ? ctx().chat : [];
    if (!notesApplyAt(notes, chat, messageIndex)) return { arPin: "", shotPin: "" };
    return { arPin: notes.arPin, shotPin: notes.shotPin };
}

