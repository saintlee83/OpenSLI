# Roadmap

What is missing, most important first. "Unverified" below means exactly that: it has not been
measured, not that it is believed to work.

## Before anyone should rely on it

1. **Review by Deaf signers.** The ASL handshape table, the fingerspelling rhythm, the way a J is
   drawn, the gloss labels shown to users, the convention that lowering the hands ends an
   utterance, and the interaction itself were made without one. This comes first.
2. **Use by a person on a live camera.** Everything measured so far is recordings played back as
   a camera would deliver them: letters formed by 12 signers, isolated signs, and 43 webcam
   captures of Korean signing. No one has yet sat in front of a webcam and typed with it. What is
   needed is a small consented set of people doing exactly that, with what they meant written
   down, so the whole loop — including picking another reading — can be scored.
3. **Models that may be shared.** Every sign model and lexicon the server runs today is research-
   or internal-only ([ASSETS.md](ASSETS.md)). An openly licensed ASL model (candidates for
   training data: YouTube-ASL keypoints, CC BY 4.0) would make the server usable in public.

## Recognition

- **Fingerspelling needs a trained model.** The handshape matcher reads about four letters in
  five, one letter at a time, held. That is as far as matching handshapes goes: M, N, S, T, A
  and E differ by where the thumb is tucked, which landmarks barely show, and fluent spelling
  runs letters together. Google's ASL Fingerspelling dataset (MediaPipe landmarks of more than
  100 Deaf signers spelling some three million characters; published under CC BY 4.0 as far as
  we know — confirm before training) is the data to train a small sequence model on that could
  still run in the page; the engine interface is ready for it.
- Fingerspelling limits today: one word per utterance; a doubled traced letter (the ZZ of JAZZ)
  is read back from the synthesizer but unchecked on real hands; I followed by J reads as J;
  doubled letters are read by the slide to the side, not by a bounce.
- **Speed.** MediaPipe Holistic gave 7 to 22 frames per second on the real webcam captures.
  Fingerspelling only needs the hands: a hands-only landmark model would run several times
  faster and the utterance detection already works from a hand alone.
- Signs and fingerspelling in one utterance. Today an utterance is one or the other; a sentence
  with a spelled name in it has to be signed as separate utterances.
- ASL beyond isolated signs: the WLASL checkpoints read one sign at a time (an utterance is cut
  at pauses and each piece read). Continuous ASL recognition does not exist in the model family.
- Hands in view before the signing starts. The WLASL checkpoints read the same synthesized sign
  far worse when a hand is already in the first frame (67% against 96% of 200 signs read back)
  — their training clips start with the hands out of sight. Whether a signer whose resting
  hands are in the picture is read worse in live use is unverified; it probably is.
- Streaming for server engines (tokens while signing), over WebSocket; the session interface
  already allows it.
- Non-manual markers (questions, negation on the face) are not represented in tokens.
- KSL fingerspelling (지문자) in the page.
- Numbers: the page reads letters only. 0, 2, 6 and 9 are the hands of O, V, W and F, so reading
  them takes knowing that a number is being spelled.
- A word list behind the fingerspelling candidates, so that the other readings offered are words.
  Far cheaper than the trained model above, and worth having before it: M, N, O, P and Q are read
  right only about half the time.

## Synthesis

- Written language → signing order. ASL output signs English text word for word and the KSL
  engine keeps Korean word order; neither is the signed language's grammar. The SignGPT work on
  grammar-guided reordering has not been brought over, and the inverse of `interpret` (Claude
  writing glosses in signing order from a sentence, limited to the lexicon) is not built.
- ASL's own number signs. Numbers are spelled digit by digit, as a phone number is; a signer has
  signs for 11 to 19, tens, hundreds, prices and times.
- An ASL lexicon that may be redistributed. The one that works today is cut from WLASL: 2,000
  dictionary-form signs by 64 signers, so the tempo is slow (about 1.4 s a sign), the head and
  build change a little where the signer changes, and nobody has checked that the variant chosen
  for each gloss is the common sign. Two entries are left-handed and are not mirrored.
- An avatar renderer. The renderer interface is one method; the stick figure is the only
  implementation.

## The interface layer

- The browser extension: try it on the editors people actually type into (chat prompts, mail,
  documents), in a real side panel; Firefox and Safari.
- An MCP server, so an AI agent can take signed input and answer in sign without bespoke glue.
- An OS-level input method (macOS / Windows / mobile).
- Signed commands for the things a keyboard has keys for: delete the last word, new line, send.
  The extension's panel has buttons for them; which signs should do it is for Deaf signers to say.
- In the extension, a Tab press lets an embedded frame's field become the one typed into if focus
  lands there within a second. The field has to be visible, but not that the Tab led to it (left
  open by the security review of PR #2).
- `.pose` import and export for clips.

## The repository

- **CI.** Nothing runs the type checks, the tests or the extension build on a pull request.
- **Publishing.** `@opensli/core` and `@opensli/web` are not on npm, the server is not on PyPI and
  the extension is not in the Chrome Web Store, so every user has to build from source.
- **The server's lock file.** `uv run` writes `server/uv.lock` and `opensli_server.egg-info`; the
  first should be committed and the second ignored.
