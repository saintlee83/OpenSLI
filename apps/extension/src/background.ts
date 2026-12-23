import { TASK_MS, pendingKey, type FieldFocused, type FieldResult, type PanelRequest, type PanelTask, type SignThis, type TabPressed, type Target, type ToggleSigning } from "./messages.js";

/**
 * The service worker: keeps track of which field in which frame the user was last in, passes
 * the panel's typing to it, and offers "sign this" on selected text.
 */
interface Field {
  tabId: number;
  frameId: number;
  label: string;
  frame?: string;
}

const SESSION_KEY = "field";
// a service worker is stopped when idle; what it knows is kept in session storage
const getField = async (): Promise<Field | null> => ((await chrome.storage.session.get(SESSION_KEY))[SESSION_KEY] as Field | undefined) ?? null;
const setField = (field: Field) => chrome.storage.session.set({ [SESSION_KEY]: field });
/** where the last result was typed: corrections and undo go there, wherever the user is now */
const INSERTED_KEY = "inserted";
const getInserted = async (): Promise<Field | null> => ((await chrome.storage.session.get(INSERTED_KEY))[INSERTED_KEY] as Field | undefined) ?? null;

// the settings hold the server's access token; by default the content scripts in every page could read them
void chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });

/** what a server signs in one request (docs/PROTOCOL.md) */
const MAX_SIGN = 500;

chrome.runtime.onInstalled.addListener(() => {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  chrome.contextMenus.create({ id: "opensli-sign", title: "Sign this", contexts: ["selection"] });
});

/** Open the side panel (that needs the user gesture, so it comes first and is not awaited) and tell it what to do. */
function askPanel(windowId: number | undefined, what: SignThis | ToggleSigning): void {
  if (windowId !== undefined) void chrome.sidePanel.open({ windowId });
  const task: PanelTask = { ...what, windowId, at: Date.now() };
  // one after the other, so that none is lost from the list; one that fails does not hold up the next
  asking = asking
    .then(async () => {
      if (windowId === undefined) return;
      // the panel may still be loading: it looks here when it is ready
      const key = pendingKey(windowId);
      const pending = ((await chrome.storage.session.get(key))[key] as PanelTask[] | undefined) ?? [];
      await chrome.storage.session.set({ [key]: [...pending.filter((p) => task.at - p.at < TASK_MS), task] });
    })
    .catch(() => {})
    .then(() => void chrome.runtime.sendMessage(task).catch(() => {}));
}
let asking = Promise.resolve();

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === "toggle-signing" && tab) askPanel(tab.windowId, { type: "opensli:toggle" });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== "opensli-sign" || !info.selectionText) return;
  const all = info.selectionText.trim();
  const cut = all.length > MAX_SIGN;
  // cut between words: part of a word would be signed as another one. The character after the limit
  // is looked at too, because a word that ends right there is whole
  const text = cut ? all.slice(0, MAX_SIGN + 1).replace(/\s+\S*$/, "").slice(0, MAX_SIGN) : all;
  askPanel(tab?.windowId, { type: "opensli:sign", text, cut });
});

function hostOf(url: string | undefined): string {
  try {
    return new URL(url ?? "").host || (url ?? "an embedded frame");
  } catch {
    return "an embedded frame";
  }
}

/** `panelIsTab`: the panel was opened as a tab of its own, so the "active tab" is the panel, not the page. */
async function currentTarget(panelIsTab: boolean): Promise<Target | null> {
  const field = await getField();
  if (!field) return null;
  if (!panelIsTab) {
    // typing goes to the tab the user is looking at; a field in a tab they left is not a target
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (active && active.id !== field.tabId) return null;
  }
  const tab = await chrome.tabs.get(field.tabId).catch(() => null);
  return tab ? { tabId: field.tabId, title: tab.title ?? "", label: field.label, frame: field.frame } : null;
}

/** when Tab was last pressed in each tab; only needed for the second it takes focus to land */
const tabPressed = new Map<number, number>();
const TAB_MS = 1000;

chrome.runtime.onMessage.addListener((message: FieldFocused | TabPressed | PanelRequest, sender, respond) => {
  const tabId = sender.tab?.id;
  if (message.type === "opensli:tab") {
    if (tabId !== undefined) tabPressed.set(tabId, Date.now());
    return;
  }
  if (message.type === "opensli:field") {
    if (tabId === undefined) return;
    const frameId = sender.frameId ?? 0;
    // the frame's site comes from the browser, not from the page, so a frame cannot pose as the page
    const frame = frameId === 0 ? undefined : hostOf(sender.origin ?? sender.url);
    void (async () => {
      if (message.keyboard) {
        const tabbed = () => Date.now() - (tabPressed.get(tabId) ?? -Infinity) < TAB_MS;
        // the Tab and the focus come from different frames; give the Tab's message a moment to arrive
        if (!tabbed()) await new Promise((r) => setTimeout(r, 200));
        if (!tabbed()) return false;
      }
      await setField({ tabId, frameId, label: message.label, frame });
      return true;
    })().then(respond);
    return true; // answered asynchronously
  }
  const panelIsTab = sender.tab !== undefined;
  if (message.type === "opensli:target") {
    void currentTarget(panelIsTab).then(respond);
    return true; // answered asynchronously
  }
  if (message.type === "opensli:field-command") {
    const { command } = message;
    const send = async (field: Field): Promise<FieldResult> => {
      try {
        return (await chrome.tabs.sendMessage(field.tabId, command, { frameId: field.frameId })) as FieldResult;
      } catch {
        return { ok: false, reason: "That page cannot be typed into (reload it if it was open before the extension was installed)." };
      }
    };
    void (async (): Promise<FieldResult> => {
      if (command.type === "opensli:replace" || command.type === "opensli:undo") {
        // the panel only ever corrects its last result, so this goes where that one went
        const inserted = await getInserted();
        return inserted ? send(inserted) : { ok: false, reason: "That result was not typed anywhere." };
      }
      const [field, target] = await Promise.all([getField(), currentTarget(panelIsTab)]);
      const result: FieldResult = field && target ? await send(field) : { ok: false, reason: "Click a text field on the page first." };
      if (command.type !== "opensli:insert") return result;
      // a result that went nowhere must not let its correction reach an older one
      if (result.ok && field) await chrome.storage.session.set({ [INSERTED_KEY]: field });
      else await chrome.storage.session.remove(INSERTED_KEY);
      return result;
    })().then(respond);
    return true;
  }
});
