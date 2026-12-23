import { deleteWord, insertText, isTextTarget, pressEnter, rememberCaret, type InsertedText, type TextTarget } from "@opensli/web/insert";
import type { FieldCommand, FieldFocused, FieldResult, TabPressed } from "./messages.js";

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

function take(el: TextTarget): void {
  if (el === target) return;
  caret?.stop();
  caret = el instanceof HTMLElement && el.isContentEditable ? rememberCaret(el) : null;
  target = el;
  last?.release();
  last = null;
}

/** `keyboard`: the field is taken only once the service worker confirms a Tab was just pressed */
async function remember(el: TextTarget, keyboard = false): Promise<void> {
  if (!keyboard) take(el);
  const message: FieldFocused = { type: "opensli:field", label: labelOf(el), keyboard };
  // the extension may have been reloaded under this page; then there is no one to tell
  const taken = await chrome.runtime.sendMessage(message).catch(() => false);
  if (keyboard && taken === true && hasFocus(el)) take(el);
}

/** whether focus is still in `el`, looking through shadow roots (where activeElement is the host) */
function hasFocus(el: Element): boolean {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active !== null && (active === el || el.contains(active));
}

/**
 * An embedded frame (an ad, a widget) may take the typing target only for the field the user
 * themselves clicked, or reached by its label or by Tab while it is visible. Any click in the frame
 * is not enough: its script could focus a hidden field from the click and receive what is signed.
 */
const topFrame = window === window.top;
const RECENT_MS = 1000;
let pressed: { path: EventTarget[]; at: number } | null = null;
let tabbed = -Infinity;
// capture phase, and only events the browser made: the page cannot fake isTrusted
window.addEventListener("pointerdown", (e) => void (e.isTrusted && (pressed = { path: e.composedPath(), at: e.timeStamp })), true);
window.addEventListener(
  "keydown",
  (e) => {
    if (!e.isTrusted || e.key !== "Tab") return;
    tabbed = e.timeStamp;
    // Tab can carry focus into another frame, which cannot see this key: tell the service worker
    const message: TabPressed = { type: "opensli:tab" };
    chrome.runtime.sendMessage(message).catch(() => {});
  },
  true,
);

/**
 * Whether the user can actually see `el`: at least half of it on the screen, through every frame
 * it is in, and not covered or see-through. Geometry inside a frame cannot tell (the frame itself
 * may be off-screen), so this asks the browser (IntersectionObserver v2, built against
 * clickjacking); a browser without it answers no.
 */
function seen(el: Element): Promise<boolean> {
  return new Promise((resolve) => {
    const io = new IntersectionObserver(
      ([entry]) => {
        io.disconnect();
        const isVisible = (entry as IntersectionObserverEntry & { isVisible?: boolean }).isVisible;
        resolve(isVisible === true && entry!.intersectionRatio >= 0.5);
      },
      { threshold: [0.5], trackVisibility: true, delay: 100 } as IntersectionObserverInit,
    );
    io.observe(el);
  });
}

/** yes; only if a Tab was pressed in another frame of this tab (the service worker knows); or no */
async function userChose(el: TextTarget, e: Event): Promise<"yes" | "if-tabbed" | "no"> {
  if (topFrame) return "yes";
  const clicked = pressed !== null && e.timeStamp - pressed.at < RECENT_MS;
  if (clicked && pressed!.path.includes(el)) return "yes";
  // read before waiting on the browser below
  const byLabel = clicked && pressed!.path.some((n) => n instanceof HTMLLabelElement && n.control === el);
  const tabbedHere = e.timeStamp - tabbed < RECENT_MS;
  // the frame writes its own labels and could move focus at any time: only a field the user can see
  if (!(await seen(el))) return "no";
  return byLabel || tabbedHere ? "yes" : "if-tabbed";
}

document.addEventListener("focusin", (e) => {
  const el = editableOf(e);
  if (!el) return;
  void userChose(el, e).then((chose) => {
    if (chose !== "no" && hasFocus(el)) void remember(el, chose === "if-tabbed");
  });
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
    last?.release();
    last = insertText(target, command.text, { range: caret?.range() });
    respond(last ? { ok: true } : { ok: false, reason: "That field did not take the text." });
  } else if (command.type === "opensli:replace") {
    respond(last?.replace(command.text) ? { ok: true } : { ok: false, reason: "The field has changed there — correct it by hand." });
  } else if (command.type === "opensli:key") {
    const range = caret?.range();
    const ok = command.key === "delete-word" ? deleteWord(target, { range }) : pressEnter(target, { range, newLine: command.key === "new-line" });
    respond(ok ? { ok } : { ok, reason: command.key === "delete-word" ? "There is no word before the caret." : "That field has only one line." });
  } else if (command.type === "opensli:undo") {
    const ok = last?.undo() ?? false;
    if (ok) last = null;
    respond(ok ? { ok: true } : { ok: false, reason: "The field has changed there — remove it by hand." });
  }
});
