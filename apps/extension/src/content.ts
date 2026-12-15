import { insertText, isTextTarget, rememberCaret, type InsertedText, type TextTarget } from "@opensli/web/insert";
import type { FieldCommand, FieldFocused, FieldResult } from "./messages.js";

/**
 * Runs in every page (and frame). It remembers which text field the user was last in and where
 * the caret was — both are lost the moment they click into the side panel — and types what the
 * panel sends into it. It reads nothing from the page beyond that field's label.
 */
let target: TextTarget | null = null;
let caret: ReturnType<typeof rememberCaret> | null = null;
let last: InsertedText | null = null;

/** the editable element an event started in, through shadow roots */
function editableOf(event: Event): TextTarget | null {
  for (const node of event.composedPath()) {
    if (node instanceof Element && isTextTarget(node)) {
      // inside an editor, the element to type into is the editor itself, not the paragraph clicked
      let el: Element = node;
      while (el.parentElement && isTextTarget(el.parentElement)) el = el.parentElement;
      return el as TextTarget;
    }
  }
  return null;
}

function labelOf(el: TextTarget): string {
  const text =
    el.getAttribute("aria-label") ||
    (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.labels?.[0]?.textContent || el.placeholder || el.name : "") ||
    el.getAttribute("data-placeholder") ||
    el.getAttribute("title") ||
    (el instanceof HTMLTextAreaElement ? "text area" : el instanceof HTMLInputElement ? "text field" : "editor");
  return text.trim().replace(/\s+/g, " ").slice(0, 60);
}

function remember(el: TextTarget): void {
  if (el !== target) {
    caret?.stop();
    caret = el instanceof HTMLElement && el.isContentEditable ? rememberCaret(el) : null;
    target = el;
    last = null;
  }
  const message: FieldFocused = { type: "opensli:field", label: labelOf(el) };
  // the extension may have been reloaded under this page; then there is no one to tell
  chrome.runtime.sendMessage(message).catch(() => {});
}

/**
 * An embedded frame (an ad, a widget) may take the typing target only when the user just clicked
 * or typed in it: otherwise its script could focus a hidden field and receive what is signed.
 */
const topFrame = window === window.top;
const userChose = () => topFrame || navigator.userActivation.isActive;

document.addEventListener("focusin", (e) => {
  const el = editableOf(e);
  if (el && userChose()) remember(el);
});
// a field that already had focus when the script arrived
if (topFrame && document.activeElement && isTextTarget(document.activeElement)) remember(document.activeElement);

chrome.runtime.onMessage.addListener((command: FieldCommand, _sender, respond: (r: FieldResult) => void) => {
  if (!command || typeof command.type !== "string" || !command.type.startsWith("opensli:")) return;
  if (!target || !target.isConnected) {
    respond({ ok: false, reason: "Click a text field on the page first." });
    return;
  }
  if (command.type === "opensli:insert") {
    last = insertText(target, command.text, { range: caret?.range() });
    respond(last ? { ok: true } : { ok: false, reason: "That field did not take the text." });
  } else if (command.type === "opensli:replace") {
    respond(last?.replace(command.text) ? { ok: true } : { ok: false, reason: "The field has changed there — correct it by hand." });
  } else if (command.type === "opensli:undo") {
    const ok = last?.undo() ?? false;
    if (ok) last = null;
    respond(ok ? { ok: true } : { ok: false, reason: "The field has changed there — remove it by hand." });
  }
});
