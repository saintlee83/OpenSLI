# What was measured

The numbers behind [What works today](../README.md#what-works-today), and how far each can be
trusted. All of them come from recordings: no person has yet used OpenSLI in front of a live
camera, and no Deaf signer has reviewed it. What is missing is in [ROADMAP.md](ROADMAP.md).

## Fingerspelling in (ASL, in the page)

- On recordings of 12 signers forming single letters (150 clips, 21 letters; no C, L, X, Y, Z
  among them), played through the recognizer as a camera would deliver them, **79% of the letters
  are read**. The handshapes were calibrated on those same signers.
- For a signer left out of the calibration the handshape matcher alone reads about 78% (57%
  before the calibration). [ASSETS.md](ASSETS.md#the-fingerspelling-alphabet-and-the-recordings-it-was-measured-on)
  says how it was calibrated.
- A to F, H, I, K, R to W are read reliably; M, N, O, P and Q about half the time; J in 4 of 7 clips.
- Whole words have only been read back from the synthesizer's own spelling.

## Signs in (server)

**ASL**: isolated signs, 2,000 WLASL glosses.

- On the WLASL2000 test split (2,878 clips) sent through the server as a browser would: **56.2%
  top-1, 81.0% top-5**. [ASSETS.md](ASSETS.md#measuring-a-recognition-engine) has the command.
- Played through the whole client path (utterance detection, the auto engine, the server) on 40
  other clips: the sign read was the right one in 55%, and the right one was **among the readings
  offered to pick from in 88%**.

**KSL**: continuous signing, about 3,000 glosses.

- Synthesized signing was read back exactly in a round-trip check.
- 12 of 15 real webcam captures produce a reading. They are unlabelled, so not scored.

## Sign out (server)

- **ASL**: synthesized single signs sent back to the recognizer were read as the same sign in 96%
  of 200 once the resting hands the engine draws by default are left out (`rest_hands = false`),
  67% with them. This checks that joining does not damage the signs, not how they look. A
  sentence takes under 0.1 s.
- **KSL**: only the round trip above.

## Glosses to a sentence

- **Claude, on the server**: the request and what happens when it fails were checked with the SDK
  against a local stand-in for the API; not exercised against the live API.
- **Models that need no key** (`@opensli/llm`): measured in
  [its README](../packages/llm/README.md#what-a-signer-gets-today).

## Typing

Checked in Chromium on plain fields, on ProseMirror (tiptap), Quill and Lexical editors, and
through the extension, whose README lists
[what was not checked](../apps/extension/README.md#checked-and-not).

## Webcam speed

Real webcams are slower than one might assume: the 43 webcam captures this was checked against
run at 7 to 22 frames per second, and the hand tracker loses a moving hand for up to a second
and a half. Utterance detection is written for that.
