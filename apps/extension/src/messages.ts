/** Messages between the side panel, the service worker and the content script in each page. */

/** content script → service worker: a text field in this frame has the user's attention */
export interface FieldFocused {
  type: "opensli:field";
  /** what to call the field in the panel: its label, placeholder or kind */
  label: string;
  /** an embedded frame's field that keyboard focus may have reached: taken only if a Tab was just pressed in this tab */
  keyboard?: boolean;
}

/** content script → service worker: the user pressed Tab in this tab (focus may move into another frame) */
export interface TabPressed {
  type: "opensli:tab";
}

/** panel → service worker → the content script that owns the field */
export type FieldCommand =
  | { type: "opensli:insert"; text: string }
  | { type: "opensli:replace"; text: string }
  | { type: "opensli:undo" }
  | { type: "opensli:key"; key: "enter" | "new-line" | "delete-word" };

/** content script's answer to a FieldCommand */
export interface FieldResult {
  ok: boolean;
  /** why not, in words for the user */
  reason?: string;
}

/** panel → service worker */
export type PanelRequest = { type: "opensli:target" } | { type: "opensli:field-command"; command: FieldCommand };

/** service worker → panel: where typing will go */
export interface Target {
  tabId: number;
  title: string;
  label: string;
  /** the site of the embedded frame the field is in, as the browser reports it; absent for the page itself */
  frame?: string;
}

/** sign this text (from the context menu) */
export interface SignThis {
  type: "opensli:sign";
  text: string;
  /** the selection was longer than can be signed at once; `text` is its beginning */
  cut: boolean;
}

/** start or stop signing (from the keyboard shortcut) */
export interface ToggleSigning {
  type: "opensli:toggle";
}

/**
 * service worker → panel: something to do. Every window has a panel of its own, which may not be
 * open yet, so the tasks of each window are also kept in session storage, as a list.
 */
export type PanelTask = (SignThis | ToggleSigning) & {
  /** the window it was asked in; absent when it was not asked in one: any panel then does it */
  windowId?: number;
  /** when it was asked: tells an old task from a new one, and one that arrives both ways counts once */
  at: number;
};
export const pendingKey = (windowId: number): string => `pending-${windowId}`;
/** a task older than this is not carried out any more: it must not turn the camera on later */
export const TASK_MS = 10_000;

export interface Settings {
  language: string;
  /** OpenSLI server URL; empty for none (fingerspelling in the panel only) */
  server: string;
  /** sent to the server as a bearer token; empty for none */
  token: string;
  interpret: boolean;
  continuous: boolean;
  /** how fast text is signed back, 1 = as synthesized */
  rate: number;
}

export const DEFAULT_SETTINGS: Settings = { language: "ase", server: "", token: "", interpret: false, continuous: true, rate: 1 };
