// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { insertText, resultsToFrame } from "../src/index.js";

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

describe("resultsToFrame", () => {
  it("keeps what was detected and leaves out what was not", () => {
    const frame = resultsToFrame(
      { poseLandmarks: [{ x: 0.1, y: 0.2, z: 0.3, visibility: 0.9 }], rightHandLandmarks: [{ x: 0.4, y: 0.5, z: 0 }], leftHandLandmarks: [] },
      42,
    );
    expect(frame).toEqual({ t: 42, pose: [[0.1, 0.2, 0.3, 0.9]], rightHand: [[0.4, 0.5, 0]] });
  });
});
