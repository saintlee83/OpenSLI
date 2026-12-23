/** What the elements say, in the language of the page they are in (`<html lang>`): Korean, else English. */
const EN = {
  cameraOff: "Camera off",
  starting: "Starting camera…",
  ready: "Ready — sign, then lower your hands",
  signing: "Signing…",
  reading: "Reading…",
  rewriting: "Rewriting…",
  nothingRead: "Nothing read — try again",
  signToType: "Sign to type",
  start: "Start signing",
  stop: "Stop",
  undo: "Undo",
  whatWasRead: "What was read",
  otherReadings: "Other readings",
  or: "Or:",
  showOthers: "Show other readings of this sign",
  noOthers: "No other readings",
  replace: 'Replace "$1" with "$2"',
  notReplaced: "The field has changed — not replaced there",
  notRemoved: "The field has changed — remove it there",
  cameraDenied: "Camera permission was denied. Allow the camera for this page and try again.",
  noCamera: "No camera was found.",
  cameraBusy: "The camera is in use by another application.",
  cameraLost: "The camera was disconnected.",
  trackingLost: "Hand tracking stopped working. Start again to reload it.",
  timeout: "The server did not answer in time.",
  unreachable: "Could not reach the server.",
  output: "Sign language output",
  aslOnly: "Fingerspelling in the page is available for ASL (ase), not $1.",
};

const KO: typeof EN = {
  cameraOff: "카메라 꺼짐",
  starting: "카메라를 켜는 중…",
  ready: "준비됨 — 수어를 한 뒤 손을 내리세요",
  signing: "수어 중…",
  reading: "읽는 중…",
  rewriting: "문장을 다시 쓰는 중…",
  nothingRead: "읽지 못했습니다 — 다시 해 보세요",
  signToType: "수어로 입력",
  start: "수어 시작",
  stop: "중지",
  undo: "되돌리기",
  whatWasRead: "읽은 내용",
  otherReadings: "다른 후보",
  or: "또는:",
  showOthers: "이 수어의 다른 후보 보기",
  noOthers: "다른 후보 없음",
  replace: "“$1” 대신 “$2” 넣기",
  notReplaced: "입력란이 바뀌어 고치지 못했습니다",
  notRemoved: "입력란이 바뀌었습니다 — 직접 지워 주세요",
  cameraDenied: "카메라 권한이 거부되었습니다. 이 페이지에 카메라를 허용하고 다시 시도하세요.",
  noCamera: "카메라를 찾을 수 없습니다.",
  cameraBusy: "다른 앱이 카메라를 쓰고 있습니다.",
  cameraLost: "카메라 연결이 끊겼습니다.",
  trackingLost: "손 인식이 멈췄습니다. 다시 시작하면 새로 불러옵니다.",
  timeout: "서버가 제때 응답하지 않았습니다.",
  unreachable: "서버에 연결할 수 없습니다.",
  output: "수어 출력",
  aslOnly: "서버 없이 쓰는 지문자는 미국수어(ase)만 됩니다. 지금 언어: $1",
};

export type Text = keyof typeof EN;

/** `$1`, `$2` in the text stand for `values`. */
export function t(text: Text, ...values: string[]): string {
  const strings = document.documentElement.lang.startsWith("ko") ? KO : EN;
  return strings[text].replace(/\$(\d)/g, (_, i: string) => values[Number(i) - 1] ?? "");
}

const ERRORS: Record<string, Text> = {
  NotAllowedError: "cameraDenied",
  NotFoundError: "noCamera",
  NotReadableError: "cameraBusy",
  CameraLostError: "cameraLost",
  LandmarkError: "trackingLost",
  TimeoutError: "timeout",
  NetworkError: "unreachable",
};

/** An error in words for the user: ours for the kinds we know by name, else its own. */
export function errorText(error: Error): string {
  const text = ERRORS[error.name];
  return text ? t(text) : error.message;
}
