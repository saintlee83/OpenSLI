import { fetchServerInfo, type ServerInfo, type SignRecognitionResult, type Transcript } from "@opensli/core";
import { defineElements } from "@opensli/web";
import { msg } from "./i18n.js";
import { DEFAULT_SETTINGS, TASK_MS, pendingKey, type FieldCommand, type FieldResult, type PanelRequest, type PanelTask, type Settings, type SignThis, type Target } from "./messages.js";

const RETRY_MS = 5000;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

document.documentElement.lang = msg("lang"); // <sli-input> and <sli-output> go by it
for (const el of document.querySelectorAll<HTMLElement>("[data-i18n]")) el.textContent = msg(el.dataset.i18n as Parameters<typeof msg>[0]);
for (const el of document.querySelectorAll<HTMLElement>("[data-i18n-label]")) el.ariaLabel = msg(el.dataset.i18nLabel as Parameters<typeof msg>[0]);

if (new URLSearchParams(location.search).has("grant")) {
  // Chrome does not show the camera prompt inside a side panel; this page, opened as a tab, asks once
  $("app").hidden = true;
  $("grant-page").hidden = false;
  const status = $("grant-status");
  navigator.mediaDevices
    .getUserMedia({ video: true })
    .then((stream) => {
      stream.getTracks().forEach((t) => t.stop());
      status.textContent = msg("grantDone");
    })
    .catch(() => {
      status.textContent = msg("grantDenied");
    });
} else {
  defineElements();
  void main();
}

async function main(): Promise<void> {
  const signIn = $("sign-in") as HTMLElementTagNameMap["sli-input"];
  const signOut = $("sign-out") as HTMLElementTagNameMap["sli-output"];
  const targetLine = $("target");
  const notice = $("notice");
  const grant = $<HTMLButtonElement>("grant");
  const language = $<HTMLSelectElement>("language");
  const serverField = $<HTMLInputElement>("server");
  const tokenField = $<HTMLInputElement>("token");
  const serverStatus = $("server-status");
  const interpret = $<HTMLInputElement>("interpret");
  const continuous = $<HTMLInputElement>("continuous");
  const rate = $<HTMLSelectElement>("rate");

  // the landmark model ships inside the extension
  signIn.cameraOptions = { locateFile: (file) => chrome.runtime.getURL(`mediapipe/${file}`) };

  const settings: Settings = { ...DEFAULT_SETTINGS, ...((await chrome.storage.local.get("settings")).settings as Partial<Settings> | undefined) };
  let server: ServerInfo | null = null;
  /** why there is none, in words for the user */
  let serverError = "";
  const headers = (): Record<string, string> => (settings.token ? { authorization: `Bearer ${settings.token}` } : {});

  const say = (text: string) => {
    notice.textContent = text;
    notice.hidden = !text;
  };

  /** a status line is read out when it is set, so not again for the same words */
  const tell = (text: string) => {
    if (serverStatus.textContent !== text) serverStatus.textContent = text;
  };

  /** Reflect the settings (and what the server can do) onto the two elements. */
  function apply(): void {
    const lang = settings.language;
    const base = settings.server.replace(/\/$/, "");
    const recognizes = server?.recognition.some((r) => r.language === lang) ?? false;
    const synthesizes = server?.synthesis.some((s) => s.language === lang) ?? false;
    for (const el of [signIn, signOut]) {
      el.setAttribute("lang", lang);
      el.headers = headers();
    }
    signIn.toggleAttribute("continuous", settings.continuous);
    signIn.toggleAttribute("interpret", settings.interpret && !!server?.interpretation && recognizes);
    interpret.disabled = !server?.interpretation || !recognizes;
    signOut.setAttribute("rate", String(settings.rate));
    if (recognizes) {
      signIn.setAttribute("engine", "auto");
      signIn.setAttribute("server", base);
    } else {
      signIn.setAttribute("engine", "fingerspell");
      signIn.removeAttribute("server");
    }
    if (synthesizes) {
      signOut.setAttribute("engine", "remote");
      signOut.setAttribute("server", base);
    } else {
      signOut.setAttribute("engine", "fingerspell");
      signOut.removeAttribute("server");
    }
    if (!base) tell(msg(lang === "ase" ? "noServer" : "needsServer"));
    else if (!server) tell(serverError);
    else {
      const parts = [recognizes ? msg("readsSigns") : "", synthesizes ? msg("signsBack") : "", server.interpretation ? msg("writesSentences") : ""].filter(Boolean);
      tell(parts.length ? msg("connected", parts.join(", ")) : msg("connectedNothing"));
    }
  }

  let connection = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  /** `again`: nobody asked for this attempt, so it neither says "Connecting…" nor interrupts someone signing. */
  async function connect(again = false): Promise<void> {
    const mine = ++connection;
    clearTimeout(retry);
    const later = () => (retry = setTimeout(() => void connect(true), RETRY_MS));
    // a new engine would stop someone who is signing: wait until they are done
    const signing = () => again && signIn.listening;
    if (signing()) return void later();
    server = null;
    const base = settings.server.replace(/\/$/, "");
    if (base) {
      if (!again) tell(msg("connecting"));
      let info: ServerInfo | null = null;
      let mayPass = false;
      try {
        info = await fetchServerInfo({ baseUrl: base, headers: headers(), timeoutMs: 5000 });
      } catch (e) {
        const { status, message } = e as Error & { status?: number };
        // the server's own refusal (a missing token, say) is for the user to fix
        mayPass = status === undefined || status >= 500;
        serverError = mayPass ? msg("unreachable") : message;
      }
      if (mine !== connection) return; // the setting changed while this was on its way
      if (mayPass || signing()) later();
      if (signing()) return;
      server = info;
    }
    apply();
  }

  language.value = settings.language;
  serverField.value = settings.server;
  tokenField.value = settings.token;
  interpret.checked = settings.interpret;
  continuous.checked = settings.continuous;
  rate.value = String(settings.rate);
  const save = async (reconnect: boolean) => {
    settings.language = language.value;
    settings.server = serverField.value.trim();
    settings.token = tokenField.value.trim();
    settings.interpret = interpret.checked;
    settings.continuous = continuous.checked;
    settings.rate = Number(rate.value);
    await chrome.storage.local.set({ settings });
    if (reconnect) {
      signIn.stop(); // it would go on asking the old server
      await connect();
    } else apply();
  };
  language.addEventListener("change", () => void save(false));
  serverField.addEventListener("change", () => void save(true));
  tokenField.addEventListener("change", () => void save(true));
  interpret.addEventListener("change", () => void save(false));
  continuous.addEventListener("change", () => void save(false));

  // --- where the typing goes ---
  const keys = document.querySelectorAll<HTMLButtonElement>("button.key");
  const ask = <T>(request: PanelRequest) => chrome.runtime.sendMessage(request) as Promise<T>;
  async function showTarget(): Promise<void> {
    const target = await ask<Target | null>({ type: "opensli:target" }).catch(() => null);
    targetLine.classList.toggle("ready", !!target);
    for (const key of keys) key.disabled = !target;
    // helps write the sentence; the field's label only, not the page: a title can say whose mail is open
    if (target) signIn.setAttribute("context", `a field labelled "${target.label}"`);
    else signIn.removeAttribute("context");
    const where = target?.frame ? msg("inFrame", target.frame) : "";
    targetLine.textContent = target ? `${msg("typingInto", target.label)}${where}${target.title ? ` — ${target.title}` : ""}` : msg("noField");
  }
  chrome.storage.session.onChanged.addListener(() => void showTarget());
  chrome.tabs.onActivated.addListener(() => void showTarget());
  chrome.tabs.onUpdated.addListener((_id, change) => {
    if (change.status === "complete") void showTarget();
  });

  async function field(command: FieldCommand): Promise<void> {
    const result = await ask<FieldResult>({ type: "opensli:field-command", command }).catch((): FieldResult => ({ ok: false, reason: msg("reloaded") }));
    say(result.ok ? "" : (result.reason ?? msg("failed")));
  }
  signIn.addEventListener("result", (e) => {
    const result = (e as CustomEvent<SignRecognitionResult>).detail;
    if (result.isFinal && result.transcript.text) void field({ type: "opensli:insert", text: result.transcript.text });
  });
  signIn.addEventListener("correct", (e) => void field({ type: "opensli:replace", text: (e as CustomEvent<Transcript>).detail.text }));
  signIn.addEventListener("undo", () => void field({ type: "opensli:undo" }));
  for (const key of keys) key.addEventListener("click", () => void field({ type: "opensli:key", key: key.dataset.key } as FieldCommand));
  signIn.addEventListener("error", (e) => {
    // a side panel cannot show the camera prompt: send the user to a tab that can
    grant.hidden = (e as unknown as CustomEvent<Error>).detail?.name !== "NotAllowedError";
  });
  signIn.addEventListener("end", () => say(""));
  grant.addEventListener("click", () => {
    grant.hidden = true;
    void chrome.tabs.create({ url: chrome.runtime.getURL("panel.html?grant") });
  });

  // --- "Sign this" from the page's context menu ---
  const out = $("out");
  const outText = $("out-text");
  const pause = $<HTMLButtonElement>("pause");
  function play(): void {
    signOut.cancel();
    signOut.speak(outText.textContent ?? "");
    showPlayback();
  }
  function sign({ text, cut }: SignThis): void {
    out.hidden = false;
    outText.textContent = text;
    $("out-cut").hidden = !cut;
    play();
  }
  function showPlayback(): void {
    pause.disabled = !signOut.speaking;
    pause.textContent = msg(signOut.paused ? "continue" : "pause");
  }
  for (const type of ["start", "end", "error"]) signOut.addEventListener(type, showPlayback);
  $("again").addEventListener("click", play);
  pause.addEventListener("click", () => {
    if (signOut.paused) signOut.resume();
    else signOut.pause();
    showPlayback();
  });
  rate.addEventListener("change", async () => {
    await save(false);
    if (signOut.speaking) play(); // from the start: a new speed is chosen because something was missed
  });

  // --- what the service worker asks for: "Sign this", and the keyboard shortcut ---
  const { id: windowId } = await chrome.windows.getCurrent();
  /** what was asked for before the settings and the server's engines are in place; null once they are */
  let waiting: PanelTask[] | null = [];
  /** a task comes as a message and from the list, in either order: it is known by when it was asked */
  const seen = new Set<number>();
  const key = pendingKey(windowId!);
  function obey(task: PanelTask): void {
    if ((task?.type !== "opensli:sign" && task?.type !== "opensli:toggle") || (task.windowId ?? windowId) !== windowId) return;
    if (seen.has(task.at)) return;
    seen.add(task.at);
    if (waiting) return void waiting.push(task);
    void chrome.storage.session.remove(key); // whatever is in the list comes as a message too
    if (task.type === "opensli:sign") sign(task);
    else signIn.toggle();
  }
  chrome.runtime.onMessage.addListener(obey);
  const shortcut = (await chrome.commands.getAll()).find((c) => c.name === "toggle-signing")?.shortcut;
  $("shortcut").hidden = !shortcut;
  $("shortcut").textContent = msg("shortcut", shortcut ?? "");

  // how old they are shows now, not after waiting for the server
  const pending = ((await chrome.storage.session.get(key))[key] as PanelTask[] | undefined) ?? [];
  for (const task of pending) if (Date.now() - task.at < TASK_MS) obey(task);
  await Promise.all([connect(), showTarget()]);
  const asked = waiting;
  waiting = null;
  void chrome.storage.session.remove(key);
  for (const task of asked) if (task.type === "opensli:sign") sign(task);
  // pressed twice is started and stopped again: the camera then stays off
  if (asked.filter((task) => task.type === "opensli:toggle").length % 2) signIn.toggle();
}
