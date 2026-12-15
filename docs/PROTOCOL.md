# The OpenSLI protocol (0.1)

Everything that crosses a boundary in OpenSLI — camera to engine, engine to application, page to
server — is one of a few JSON shapes. The TypeScript definitions are in
[`packages/core/src/types.ts`](../packages/core/src/types.ts).

## Data model

### Frame

One moment of signing as MediaPipe Holistic landmarks.

```json
{
  "t": 1533,
  "pose": [[0.52, 0.31, -0.4, 0.99], "… 33 points: x, y, z, visibility"],
  "leftHand": [[0.61, 0.55], "… 21 points"],
  "rightHand": [[0.40, 0.52], "… 21 points"],
  "face": [[0.50, 0.21], "… 132 or 468 points"]
}
```

- `t` is the capture time in milliseconds. Only differences matter. Frames need not be evenly
  spaced: a server resamples them to 30 fps by these times, so send the camera's real capture
  time, not the time the frame was processed.
- `x` and `y` are normalized to the camera frame, origin top-left. `z` is optional on hands and
  face: engines in the page use the hands' depth (the fingerspelling recognizer needs it), while
  frames sent to a server are packed without it.
- A part that was not detected is left out.
- `leftHand` and `rightHand` are the signer's own left and right.

### Capture

```json
{ "frames": ["…"], "width": 1280, "height": 720, "faceLayout": "v2-132" }
```

`width` and `height` are the camera frame in pixels; models normalize in pixel space, so the
aspect ratio matters. `faceLayout` is `v2-132` (the default: the 132 FaceMesh points listed in
`FACE_V2_INDICES`, in that order) or `mesh468`. A capture holds at most 3,600 frames and must
average 5–60 frames per second.

### Token

One sign, or one fingerspelled word.

```json
{
  "gloss": "store", "kind": "sign", "confidence": 0.91,
  "startMs": 420, "endMs": 980,
  "alternatives": [{ "gloss": "shop", "confidence": 0.04 }]
}
```

A gloss is a label for a sign in a written language, not a translation of it. `kind` is `sign`
or `fingerspell`. Times are measured from the first frame of the utterance. `alternatives` are
the other things this token could have been, best first, for the user to choose from: other
glosses for a sign, other whole words for a fingerspelled one.

### Transcript

```json
{ "language": "ase", "tokens": ["…"], "text": "store go" }
```

`text` is the glosses joined by spaces, unless the reading was interpreted (below), in which case
the transcript also carries `"interpreted": true`.

### Clip

Sign output: frames to draw and which token each stretch belongs to.

```json
{
  "language": "kvk", "fps": 30, "aspect": 1,
  "frames": ["…"],
  "tokens": [{ "gloss": "버스", "kind": "sign", "confidence": 1, "startFrame": 20, "endFrame": 36 }]
}
```

`aspect` is the width / height of the coordinate space. Points may lie outside 0–1 (resting hands
hang below the frame). `[startFrame, endFrame)` is where a token is being signed; the frames
between tokens are transitions.

## Server API

All bodies are JSON, sent as `application/json`. Errors are `{ "detail": "…" }` with the status
saying whose fault it is: 400 malformed request, 403 a browser page from an origin the server
does not allow, 404 no engine for that language, 413 too large, 415 not sent as JSON, 422
well-formed but unusable (the detail says which frame and part), 503 a dependency is unavailable
or the engine already has as many requests as it will queue (`Retry-After` says when to try again).

### `GET /v1/info`

What this server can do.

```json
{
  "protocol": "opensli/0.1",
  "recognition": [{ "language": "ase", "model": "wlasl_citksl", "kinds": ["sign"], "glosses": 2000, "modes": ["word", "continuous"] }],
  "synthesis": [{ "language": "kvk", "engine": "ksl-text2sign", "kinds": ["sign", "fingerspell"], "glosses": 4271 }],
  "interpretation": true
}
```

### `POST /v1/recognize`

```json
{ "language": "ase", "mode": "continuous", "top_k": 5, "interpret": false, "context": null, "capture": { "…": "…" } }
```

`mode` is `word` (the utterance is one sign) or `continuous` (a sequence; the default). Returns a
transcript. No tokens means the model read the capture and found no sign.

With `"interpret": true` the server also turns the glosses into a sentence and returns it as
`text`, with `"interpreted": true`. `context` is an optional sentence telling the language model
where the input is going ("a search box on a transit site"). If interpretation fails the reading
is still returned: `text` is the joined glosses, `"interpreted": false`, and `interpretError`
says why.

### `POST /v1/synthesize`

```json
{ "language": "kvk", "text": "버스 도착 시간을 알려주세요" }
```

or `"glosses": ["버스", "도착", "시간"]` when they are already in signing order. Returns a clip.
`text` is limited to 500 characters and `glosses` to 64.

### `POST /v1/interpret`

```json
{ "language": "ase", "tokens": ["…"], "context": null }
```

Returns `{ "text": "…" }`. Use it when the tokens come from an engine in the page.
