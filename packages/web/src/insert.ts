/** A field text can be typed into: an input, a textarea, or a contenteditable element. */
export type TextTarget = HTMLInputElement | HTMLTextAreaElement | HTMLElement;

/** Input types whose value is free text. */
const TEXT_INPUTS = new Set(["text", "search", "url", "tel", "email", ""]);

function isField(el: Element): el is HTMLInputElement | HTMLTextAreaElement {
  return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
}

/** Whether `el` is something a person types text into (and not a password, a checkbox, …). */
export function isTextTarget(el: Element | null): el is TextTarget {
  if (!el) return false;
  if (el instanceof HTMLTextAreaElement) return !el.readOnly && !el.disabled;
  if (el instanceof HTMLInputElement) return TEXT_INPUTS.has(el.type) && !el.readOnly && !el.disabled;
  return el instanceof HTMLElement && el.isContentEditable;
}

/** Text that was put into a field, so that it can be corrected or taken out again. */
export interface InsertedText {
  /** the text now in the field (without the space that may have been put before it) */
  readonly text: string;
  /**
   * Put other text in its place. Returns false — and changes nothing — when the field no longer
   * holds the text where it was put (the user has edited there since).
   */
  replace(text: string): boolean;
  /** Take it out again, with the space that was put before it. False as for `replace`. */
  undo(): boolean;
  /**
   * Stop following the text through the user's edits. Call it when it will not be corrected any
   * more: until then every edit of the field is compared with it. `replace` and `undo` refuse after.
   */
  release(): void;
}

export interface InsertOptions {
  /**
   * Where to insert in a contenteditable element when it has lost the selection (it does as soon
   * as the user clicks elsewhere): a range saved while it had it, see {@link rememberCaret}.
   */
  range?: Range | null;
}

const needsSpace = (before: string) => before.length > 0 && !/\s$/.test(before);
/** a word dropped right in front of another word needs a space after it too (not before punctuation) */
const needsSpaceAfter = (after: string) => /^[^\s.,;:!?)\]}'"’”]/.test(after);
/** editors put non-breaking spaces where a plain one would collapse, and take them back later */
const plainSpaces = (text: string) => text.replace(/\u00a0/g, " ");

/** `document.execCommand`, where there is one: the one way to type into a field that keeps its undo history. */
function exec(target: Element, command: "insertText" | "delete", value?: string): boolean {
  const doc = target.ownerDocument;
  if (typeof doc.execCommand !== "function") return false;
  try {
    return doc.execCommand(command, false, value);
  } catch {
    return false;
  }
}

/**
 * Offer an edit to the editor as the browser announces one; true when it took it upon itself.
 * Lexical has to be asked: it puts back a word that is taken out of its page without asking.
 */
function offer(target: HTMLElement, text: string): boolean {
  const event = new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: text ? "insertText" : "deleteContentBackward", data: text || null });
  return !target.dispatchEvent(event);
}

function setValue(field: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  // set through the prototype so that React-style value tracking notices
  const proto = field instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(field, value);
  else field.value = value;
}

/** Replace `[start, end)` of a field's value with `text`, as typing would; returns the caret after it. */
function typeIntoField(field: HTMLInputElement | HTMLTextAreaElement, start: number, end: number, text: string): number {
  const before = field.value;
  const expected = before.slice(0, start) + text + before.slice(end);
  let typed = false;
  try {
    field.focus({ preventScroll: true });
    field.setSelectionRange(start, end);
    // typing through the editing command keeps Ctrl+Z working and tells frameworks by itself
    typed = field.ownerDocument.activeElement === field && exec(field, text ? "insertText" : "delete", text) && field.value === expected;
  } catch {
    // input types without a text selection (email, number)
  }
  if (!typed) {
    setValue(field, expected);
    try {
      field.setSelectionRange(start + text.length, start + text.length);
    } catch {
      // no text selection on this input type
    }
    field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: text ? "insertText" : "deleteContentBackward", data: text || null }));
  }
  return start + text.length;
}

/**
 * Where a stretch of a field's text is, through the edits made around it: `start` moves with text
 * typed before it and is null for good once an edit has touched the stretch itself. The same word
 * standing somewhere else in the field is then never taken for it.
 */
interface Stretch {
  start(): number | null;
  /** the stretch is about to become `next`, by our own hand */
  rewrite(next: string): void;
  release(): void;
}

/** `watch` calls back after each edit; edits are told apart by comparing the text before and after one. */
function follow(read: () => string, before: string, start: number, text: string, after: string, watch: (onEdit: () => void) => () => void): Stretch {
  let known = plainSpaces(before + text + after);
  let at: number | null = start;
  let length = text.length;
  const sync = (): void => {
    const now = plainSpaces(read());
    if (at === null || now === known) return;
    let same = 0;
    while (same < at + length && now[same] === known[same]) same++;
    if (same < at + length) {
      // not an edit after the stretch; it was before it if everything from the stretch on is unchanged
      const rest = known.length - at;
      at = now.length >= rest && now.slice(now.length - rest) === known.slice(at) ? now.length - rest : null;
      if (at === null) release();
    }
    known = now;
  };
  const stop = watch(sync);
  const release = (): void => {
    at = null;
    stop();
  };
  return {
    release,
    start: () => (sync(), at),
    rewrite: (next) => {
      if (at === null) return;
      known = known.slice(0, at) + plainSpaces(next) + known.slice(at + length);
      length = next.length;
    },
  };
}

function insertIntoField(field: HTMLInputElement | HTMLTextAreaElement, text: string): InsertedText {
  const value = field.value;
  const start = field.selectionStart ?? value.length;
  const end = field.selectionEnd ?? value.length;
  const glue = needsSpace(value.slice(0, start)) ? " " : "";
  const tail = needsSpaceAfter(value.slice(end)) ? " " : "";
  let current = glue + text + tail;
  typeIntoField(field, start, end, current);
  const stretch = follow(() => field.value, value.slice(0, start), start, current, value.slice(end), (onEdit) => {
    field.addEventListener("input", onEdit);
    return () => field.removeEventListener("input", onEdit);
  });
  const put = (next: string): boolean => {
    const at = stretch.start();
    if (at === null) return false;
    const length = current.length;
    stretch.rewrite(next);
    typeIntoField(field, at, at + length, next);
    current = next;
    return true;
  };
  return {
    get text() {
      return current.slice(glue.length, current.length - tail.length);
    },
    replace: (next) => put(glue + next + tail),
    undo: () => put("") && (stretch.release(), true),
    release: stretch.release,
  };
}

/** The text of `target` up to the start of `range`. */
function textBefore(target: HTMLElement, range: Range): string {
  const probe = range.cloneRange();
  probe.selectNodeContents(target);
  probe.setEnd(range.startContainer, range.startOffset);
  return probe.toString();
}

/** The text of `target` from the end of `range` on. */
function textAfter(target: HTMLElement, range: Range): string {
  const probe = range.cloneRange();
  probe.selectNodeContents(target);
  probe.setStart(range.endContainer, range.endOffset);
  return probe.toString();
}

/** What stands right beside `range` in its line; at the edge of a paragraph that is a line break, or nothing. */
function beside(selection: Selection, range: Range, side: "backward" | "forward"): string {
  const caret = range.cloneRange();
  caret.collapse(side === "backward");
  selection.removeAllRanges();
  selection.addRange(caret);
  selection.modify("extend", side, "character");
  return selection.toString();
}

function insertIntoEditable(target: HTMLElement, text: string, saved?: Range | null): InsertedText | null {
  const doc = target.ownerDocument;
  const selection = doc.getSelection();
  if (!selection) return null;
  const inside = (r: Range | null | undefined): r is Range => !!r && target.contains(r.commonAncestorContainer);
  const live = selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
  let range: Range;
  if (inside(live)) range = live;
  else if (inside(saved)) range = saved.cloneRange();
  else {
    range = doc.createRange();
    range.selectNodeContents(target);
    range.collapse(false);
  }
  const before = textBefore(target, range);
  const after = textAfter(target, range);
  target.focus({ preventScroll: true });
  // the text before the caret says nothing of where a line starts
  const seen = typeof selection.modify === "function";
  const glue = needsSpace(seen ? beside(selection, range, "backward") : before) ? " " : "";
  const tail = needsSpaceAfter(seen ? beside(selection, range, "forward") : after) ? " " : "";
  let current = glue + text + tail;

  /** type `next` over the current selection, through the editor if it will take it */
  const type = (next: string): void => {
    if (!next && offer(target, next)) return;
    // editors (ProseMirror, Lexical, Slate, Draft) handle the editing command as they do typing; the
    // text itself does not tell whether one did: Lexical may put it in a moment later
    let edited = false;
    const onInput = () => (edited = true);
    target.addEventListener("input", onInput, true);
    const done = exec(target, next ? "insertText" : "delete", next);
    target.removeEventListener("input", onInput, true);
    if (done && edited) return;
    const sel = doc.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const r = sel.getRangeAt(0);
    if (next && offer(target, next)) return;
    r.deleteContents();
    if (next) {
      const node = doc.createTextNode(next);
      r.insertNode(node);
      r.setStartAfter(node);
    }
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
    target.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: next ? "insertText" : "deleteContentBackward", data: next || null }));
  };

  selection.removeAllRanges();
  selection.addRange(range);
  type(current);
  const stretch = follow(() => target.textContent ?? "", before, before.length, current, after, (onEdit) => {
    // editors that do their own typing fire no input event
    const observer = new MutationObserver(onEdit);
    observer.observe(target, { subtree: true, childList: true, characterData: true });
    return () => observer.disconnect();
  });

  /** select what was inserted, if it still stands just before the caret */
  const select = (): boolean => {
    const at = stretch.start();
    const sel = doc.getSelection();
    if (at === null || !sel || sel.rangeCount === 0 || !sel.isCollapsed || !target.contains(sel.anchorNode)) return false;
    // the caret may stand behind the same word elsewhere
    if (textBefore(target, sel.getRangeAt(0)).length !== at + current.length) return false;
    if (current.length === 0) return true;
    if (typeof sel.modify !== "function") return false;
    const caret = sel.getRangeAt(0).cloneRange();
    for (let i = 0; i < current.length; i++) sel.modify("extend", "backward", "character");
    if (plainSpaces(sel.toString()) === plainSpaces(current)) return true;
    sel.removeAllRanges();
    sel.addRange(caret);
    return false;
  };
  const put = (next: string): boolean => {
    target.focus({ preventScroll: true });
    if (!select()) return false;
    stretch.rewrite(next);
    type(next);
    current = next;
    return true;
  };
  return {
    get text() {
      return current.slice(glue.length, current.length - tail.length);
    },
    replace: (next) => put(glue + next + tail),
    undo: () => put("") && (stretch.release(), true),
    release: stretch.release,
  };
}

/**
 * Put `text` into `target` at its caret, the way typing a word would: the selection is replaced,
 * a space is added where the text would otherwise run into the word before or after it, the field's own undo
 * history is kept where the browser allows, and editors and frameworks watching the field see
 * the change. Works on inputs, textareas and contenteditable editors.
 *
 * Returns a handle to correct or remove what was inserted, or null when nothing was.
 */
export function insertText(target: TextTarget, text: string, options: InsertOptions = {}): InsertedText | null {
  if (!text) return null;
  return isField(target) ? insertIntoField(target, text) : insertIntoEditable(target, text, options.range);
}

/**
 * Keep track of the caret in a contenteditable element, which forgets it when focus goes
 * elsewhere (to a "start signing" button, say). Returns a getter for the last caret seen inside
 * `target` and a function to stop watching.
 */
export function rememberCaret(target: HTMLElement): { range: () => Range | null; stop: () => void } {
  const doc = target.ownerDocument;
  let last: Range | null = null;
  const onChange = () => {
    const sel = doc.getSelection();
    if (sel && sel.rangeCount > 0 && target.contains(sel.anchorNode)) last = sel.getRangeAt(0).cloneRange();
  };
  onChange();
  doc.addEventListener("selectionchange", onChange);
  return { range: () => last, stop: () => doc.removeEventListener("selectionchange", onChange) };
}
