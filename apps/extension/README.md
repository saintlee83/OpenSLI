# OpenSLI browser extension

Sign into any text field on any site, and have selected text signed back.

- Click a text field on a page — a search box, a chat prompt, a mail editor — open the OpenSLI
  side panel and sign. When you lower your hands, what you signed is typed into that field at
  its caret. Under the camera the panel offers other readings and an undo; picking one replaces
  the text in the page.
- **Delete word**, **New line** and **Enter** in the panel press those keys in the field, so a
  message can be sent without going back to the page. Alt+Shift+S starts and stops signing from
  any page (`chrome://extensions/shortcuts` changes it).
- Select text on a page, right-click, **Sign this**: the panel signs it. **Again**, **Pause** and
  the speed are under it. Of a selection over 500 characters the beginning is signed, and the
  panel says so.

Without a server the panel reads and produces ASL fingerspelling on its own. With an
[OpenSLI server](../../server) set in the panel's settings it also reads whole signs (ASL or
Korean Sign Language, whatever the server has models for) and signs back from the server's
lexicon; which of the two an utterance is, it works out by itself. A server that is not running
yet is found once it is, and one that asks for a token gets the **Access token** of the settings,
which is kept where web pages and the extension's scripts in them cannot read it.

The panel speaks Korean or English, whichever the browser is in; its texts are in
`public/_locales`.

## Build and load

```bash
pnpm install
pnpm --filter @opensli/extension build      # → apps/extension/dist (about 39 MB: the landmark model is bundled)
```

Chrome → `chrome://extensions` → turn on **Developer mode** → **Load unpacked** → choose
`apps/extension/dist`. Click the extension's icon to open the side panel. Chrome 116 or later.

The first time you press **Start signing** Chrome has to be allowed to use the camera. A side
panel cannot show that prompt, so the panel offers an **Allow the camera** button that opens a
tab which can; allow it there once and return to the panel.

Pages that were already open when the extension was installed have to be reloaded once.

## How it is put together

| Part | Runs in | Does |
|---|---|---|
| `src/panel.ts` | the side panel (an extension page) | the camera, MediaPipe Holistic and `<sli-input>` / `<sli-output>`; sends what was read to the page |
| `src/content.ts` | every page and frame | remembers the text field you were last in and its caret, and types into it (`@opensli/web`'s `insertText`) |
| `src/background.ts` | the service worker | knows which tab and frame that field is in; the **Sign this** menu |

Typing goes through the browser's own editing command, so the page's undo (Ctrl/Cmd+Z) still
works and editors built on `contenteditable` see it as typing. Inserting at a remembered caret,
replacing and undoing were checked against ProseMirror (tiptap), Quill and Lexical — the editors'
own documents changed accordingly. Slate and Draft.js were not tried.

## What it can see

- **The camera** only while you have pressed **Start signing**, and the video never leaves the
  panel: it is turned into landmarks there. Only with a server configured are landmarks (not
  video) sent to that server.
- **Pages**: the content script runs on every page, which is what lets it type where you
  clicked. It reads nothing from the page except the label of the field you focused, to show
  "Typing into …" in the panel. The label leaves the browser only with **Turn glosses into a
  sentence** on: it is then sent to your server, and by it to the language model, to help write
  the sentence. The text you select is read only when you choose **Sign this**.
- It asks for no host permissions; the landmark model is bundled rather than fetched.

## Checked, and not

Checked in Chromium with the extension loaded: a field focused on a page is found; a word
spelled in the panel lands in that field (a textarea, and a `contenteditable` editor at its
caret); choosing another reading replaces it and undo removes it; the bundled landmark model
loads under the extension's content security policy and the camera starts; a **Sign this**
message makes the panel sign.

Not checked: the panel opened as a real side panel rather than as a tab (the automated check
opens `panel.html` in a tab), the camera prompt flow on a fresh profile, the context-menu click
itself, other Chromium browsers, and real sites (the editors were tried on a test page, not on
the sites that use them).
Firefox and Safari are not supported (no side panel API).
