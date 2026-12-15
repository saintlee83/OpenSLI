import type { FieldFocused, FieldResult, PanelRequest, SignThis, Target } from "./messages.js";

/**
 * The service worker: keeps track of which field in which frame the user was last in, passes
 * the panel's typing to it, and offers "sign this" on selected text.
 */
interface Field {
  tabId: number;
  frameId: number;
  label: string;
}

const SESSION_KEY = "field";
// a service worker is stopped when idle; what it knows is kept in session storage
const getField = async (): Promise<Field | null> => ((await chrome.storage.session.get(SESSION_KEY))[SESSION_KEY] as Field | undefined) ?? null;
const setField = (field: Field) => chrome.storage.session.set({ [SESSION_KEY]: field });

chrome.runtime.onInstalled.addListener(() => {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  chrome.contextMenus.create({ id: "opensli-sign", title: "Sign this", contexts: ["selection"] });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== "opensli-sign" || !info.selectionText) return;
  const text = info.selectionText.trim().slice(0, 500);
  // opening the panel needs the user gesture, so it comes first and is not awaited
  if (tab?.windowId !== undefined) void chrome.sidePanel.open({ windowId: tab.windowId });
  // the panel may still be loading: it asks for this when it is ready
  void chrome.storage.session.set({ pendingSign: text });
  const message: SignThis = { type: "opensli:sign", text };
  chrome.runtime.sendMessage(message).catch(() => {});
});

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
  return tab ? { tabId: field.tabId, title: tab.title ?? "", label: field.label } : null;
}

chrome.runtime.onMessage.addListener((message: FieldFocused | PanelRequest, sender, respond) => {
  if (message.type === "opensli:field") {
    if (sender.tab?.id !== undefined) void setField({ tabId: sender.tab.id, frameId: sender.frameId ?? 0, label: message.label });
    return;
  }
  const panelIsTab = sender.tab !== undefined;
  if (message.type === "opensli:target") {
    void currentTarget(panelIsTab).then(respond);
    return true; // answered asynchronously
  }
  if (message.type === "opensli:field-command") {
    void (async (): Promise<FieldResult> => {
      const [field, target] = await Promise.all([getField(), currentTarget(panelIsTab)]);
      if (!field || !target) return { ok: false, reason: "Click a text field on the page first." };
      try {
        return (await chrome.tabs.sendMessage(field.tabId, message.command, { frameId: field.frameId })) as FieldResult;
      } catch {
        return { ok: false, reason: "That page cannot be typed into (reload it if it was open before the extension was installed)." };
      }
    })().then(respond);
    return true;
  }
});
