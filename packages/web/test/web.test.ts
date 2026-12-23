// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { insertText, isTextTarget, resultsToFrame } from "../src/index.js";

describe("insertText", () => {
  it("types at the caret, replacing the selection, and fires an input event", () => {
    const field = document.createElement("textarea");
    field.value = "I want  today";
    field.setSelectionRange(7, 7);
    const events: string[] = [];
    field.addEventListener("input", (e) => events.push((e as InputEvent).data ?? ""));
    insertText(field, "coffee");
    expect(field.value).toBe("I want coffee today");
    expect(field.selectionStart).toBe(13);
    expect(events).toEqual(["coffee"]);
  });

  it("adds a space when the text would run into the word before it", () => {
    const field = document.createElement("input");
    field.value = "hello";
    field.setSelectionRange(5, 5);
    insertText(field, "world");
    expect(field.value).toBe("hello world");
    const empty = document.createElement("input");
    insertText(empty, "first");
    expect(empty.value).toBe("first");
  });

  it("appends to editable elements", () => {
    const div = document.createElement("div");
    div.textContent = "note:";
    insertText(div, "OK");
    expect(div.textContent).toBe("note: OK");
  });
});

describe("correcting what was inserted", () => {
  it("replaces and removes the text it put into a field, leaving the rest alone", () => {
    const field = document.createElement("textarea");
    field.value = "meet me at the  tomorrow";
    field.setSelectionRange(15, 15);
    const inserted = insertText(field, "store")!;
    expect(field.value).toBe("meet me at the store tomorrow");
    expect(inserted.text).toBe("store");
    expect(inserted.replace("shop")).toBe(true);
    expect(field.value).toBe("meet me at the shop tomorrow");
    expect(field.selectionStart).toBe(19);
    expect(inserted.undo()).toBe(true);
    expect(field.value).toBe("meet me at the  tomorrow");
  });

  it("keeps a word dropped in front of another word apart from it", () => {
    const field = document.createElement("input");
    field.value = "see you";
    field.setSelectionRange(0, 0);
    const inserted = insertText(field, "ANNA")!;
    expect(field.value).toBe("ANNA see you");
    expect(inserted.text).toBe("ANNA");
    expect(inserted.replace("ANNE")).toBe(true);
    expect(field.value).toBe("ANNE see you");
    const before = document.createElement("input");
    before.value = "Hi !";
    before.setSelectionRange(3, 3);
    insertText(before, "ANNA");
    expect(before.value).toBe("Hi ANNA!");
  });

  it("takes the space it added out with the text", () => {
    const field = document.createElement("input");
    field.value = "hello";
    field.setSelectionRange(5, 5);
    const inserted = insertText(field, "world")!;
    expect(field.value).toBe("hello world");
    expect(inserted.undo()).toBe(true);
    expect(field.value).toBe("hello");
  });

  it("refuses to touch a field that was edited there since", () => {
    const field = document.createElement("input");
    const inserted = insertText(field, "store")!;
    field.value = "something else";
    field.setSelectionRange(3, 3);
    expect(inserted.replace("shop")).toBe(false);
    expect(field.value).toBe("something else");
  });

  it("still finds its text after the user typed before it", () => {
    const field = document.createElement("input");
    field.value = "to the ";
    field.setSelectionRange(7, 7);
    const inserted = insertText(field, "store")!;
    field.value = "go " + field.value;
    field.setSelectionRange(field.value.length, field.value.length);
    expect(inserted.replace("shop")).toBe(true);
    expect(field.value).toBe("go to the shop");
  });

  it("does not take the same word typed again for the one it put in", () => {
    const field = document.createElement("textarea");
    const type = (value: string) => {
      field.value = value;
      field.setSelectionRange(value.length, value.length);
      field.dispatchEvent(new InputEvent("input", { bubbles: true }));
    };
    const inserted = insertText(field, "store")!;
    type("store is");
    type("so store is"); // edits after it and before it leave it where it is
    expect(inserted.replace("shop")).toBe(true);
    expect(field.value).toBe("so shop is");
    type("so  is");
    type("so  is my shop");
    expect(inserted.replace("mall")).toBe(false);
    expect(inserted.undo()).toBe(false);
    expect(field.value).toBe("so  is my shop");
  });

  it("stops following the text once it is undone or released", () => {
    const field = document.createElement("textarea");
    let following = 0;
    const [add, remove] = [field.addEventListener.bind(field), field.removeEventListener.bind(field)];
    field.addEventListener = ((type: string, l: EventListener) => (following++, add(type, l))) as never;
    field.removeEventListener = ((type: string, l: EventListener) => (following--, remove(type, l))) as never;
    const first = insertText(field, "one")!;
    const second = insertText(field, "two")!;
    expect(following).toBe(2);
    first.release();
    expect(first.replace("ONE")).toBe(false);
    expect(second.undo()).toBe(true);
    expect([following, field.value]).toEqual([0, "one"]);
  });

  it("does not take a non-breaking space in the text for an edit of it", () => {
    const editor = document.createElement("div");
    editor.contentEditable = "true";
    document.body.append(editor);
    const inserted = insertText(editor, "New\u00a0York")!;
    expect(editor.textContent).toBe("New\u00a0York");
    let extended = 0;
    Object.assign(document.getSelection()!, { modify: () => void extended++ });
    inserted.replace("Boston");
    expect(extended).toBe(8); // it went for the text; happy-dom's selection cannot do the rest
    editor.remove();
  });

  it("does not take the same word elsewhere in an editor for the one it put in", async () => {
    const editor = document.createElement("div");
    editor.contentEditable = "true";
    editor.append("a store and ");
    document.body.append(editor);
    const caret = (node: Node, offset: number) => {
      const range = document.createRange();
      range.setStart(node, offset);
      document.getSelection()!.removeAllRanges();
      document.getSelection()!.addRange(range);
    };
    caret(editor.firstChild!, 12);
    const inserted = insertText(editor, "store")!;
    expect(editor.textContent).toBe("a store and store");
    // happy-dom's selection has no modify(), which stands between this and a whole replacement
    const selection = document.getSelection()! as Selection & { modify: unknown };
    let extended = 0;
    selection.modify = () => void extended++;
    caret(editor.firstChild!, 7); // behind the other "store"
    expect(inserted.replace("shop")).toBe(false);
    expect(extended).toBe(0);
    caret(editor.lastChild!, editor.lastChild!.textContent!.length);
    inserted.replace("shop");
    expect(extended).toBe(5); // here it did go for it
    editor.remove();
  });

  it("types into an editor at the caret it had before focus left", () => {
    const editor = document.createElement("div");
    editor.contentEditable = "true";
    editor.textContent = "Dear , thanks";
    document.body.append(editor);
    const range = document.createRange();
    range.setStart(editor.firstChild!, 5);
    range.collapse(true);
    document.getSelection()!.removeAllRanges();
    insertText(editor, "ANNA", { range });
    expect(editor.textContent).toBe("Dear ANNA, thanks");
    editor.remove();
  });

  it("knows what a person types text into", () => {
    const make = (html: string) => Object.assign(document.createElement("div"), { innerHTML: html }).firstElementChild!;
    expect(isTextTarget(make("<textarea></textarea>"))).toBe(true);
    expect(isTextTarget(make('<input type="search">'))).toBe(true);
    expect(isTextTarget(make('<input type="password">'))).toBe(false);
    expect(isTextTarget(make('<input type="checkbox">'))).toBe(false);
    expect(isTextTarget(make("<input readonly>"))).toBe(false);
    expect(isTextTarget(make("<p>text</p>"))).toBe(false);
  });
});

describe("resultsToFrame", () => {
  it("keeps what was detected and leaves out what was not", () => {
    const frame = resultsToFrame(
      { poseLandmarks: [{ x: 0.1, y: 0.2, z: 0.3, visibility: 0.9 }], rightHandLandmarks: [{ x: 0.4, y: 0.5, z: 0 }], leftHandLandmarks: [] },
      42,
    );
    expect(frame).toEqual({ t: 42, pose: [[0.1, 0.2, 0.3, 0.9]], rightHand: [[0.4, 0.5, 0]] });
  });
});
