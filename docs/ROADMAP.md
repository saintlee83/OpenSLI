# Roadmap

What is missing, most important first. "Unverified" below means exactly that: it has not been
measured, not that it is believed to work.

## Before anyone should rely on it

1. **Review by Deaf signers.** The ASL handshape table, the fingerspelling rhythm, the gloss
   labels shown to users and the interaction itself were made without one. This comes first.
2. **Measure with real cameras.** The fingerspelling recognizer has only been checked on one
   signer's reference recordings (22/26, tuned on the same clips) and on its own synthetic output.
   The endpointing rule was validated by replay in SignGPT, never on a live webcam. Needed: a
   small consented set of webcam recordings per language and an evaluation script in this repository.
3. **Models that may be shared.** Every sign model the server runs today is research- or
   internal-only ([ASSETS.md](ASSETS.md)). An openly licensed ASL model (candidates for training
   data: YouTube-ASL keypoints, CC BY 4.0) would make the server usable in public.

## Recognition

- Fingerspelling: H, M, N are confused; J and Z rely on a crude travel threshold; a doubled
  traced letter reads as one. A small learned classifier over the same hand descriptor would
  likely beat the hand-tuned table and could still ship in the page.
- ASL beyond isolated signs: the WLASL checkpoints read one sign at a time. Continuous ASL
  recognition does not exist in the model family yet.
- Mixed input: signers switch between signs and fingerspelling inside one utterance. Engines
  should be composable so a single utterance can use both.
- Streaming for server engines (tokens while signing), over WebSocket; the session interface
  already allows it.
- Non-manual markers (questions, negation on the face) are not represented in tokens.
- KSL fingerspelling (지문자) in the page.

## Synthesis

- An ASL sign lexicon, so ASL output is more than fingerspelling.
- Written language → signing order. Today the KSL engine keeps Korean word order; the SignGPT
  work on grammar-guided reordering has not been brought over.
- An avatar renderer. The renderer interface is one method; the stick figure is the only
  implementation.

## The interface layer

- A browser extension that offers `<sli-input>` on any page's text fields.
- An MCP server, so an AI agent can take signed input and answer in sign without bespoke glue.
- An OS-level input method (macOS / Windows / mobile).
- `.pose` import and export for clips.
