/** A field text can be typed into: an input, a textarea, or a contenteditable element. */
export type TextTarget = HTMLInputElement | HTMLTextAreaElement | HTMLElement;

function isField(el: Element): el is HTMLInputElement | HTMLTextAreaElement {
  return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
}

/**
 * Put `text` into `target` at its caret, the way typing would: the selection is replaced, a
 * space is added when the text would otherwise run into the word before it, and an `input`
 * event is dispatched so frameworks watching the field see the change.
 */
export function insertText(target: TextTarget, text: string): void {
  if (!text) return;
  if (isField(target)) {
    const value = target.value;
    const start = target.selectionStart ?? value.length;
    const end = target.selectionEnd ?? value.length;
    const before = value.slice(0, start);
    const glue = before.length > 0 && !/\s$/.test(before) ? " " : "";
    const next = before + glue + text + value.slice(end);
    // set through the prototype so that React-style value tracking notices
    const proto = target instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(target, next);
    else target.value = next;
    const caret = before.length + glue.length + text.length;
    try {
      target.setSelectionRange(caret, caret);
    } catch {
      // input types without a text selection (email, number)
    }
    target.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
    return;
  }
  const existing = target.textContent ?? "";
  const glue = existing.length > 0 && !/\s$/.test(existing) ? " " : "";
  target.append(document.createTextNode(glue + text));
  target.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
}
