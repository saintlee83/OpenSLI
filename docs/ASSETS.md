# Models and lexicons

OpenSLI's code is Apache-2.0 and this repository contains no model weights, no lexicon and no
recorded signing. `.gitignore` refuses `*.pt`, `*.onnx`, `*.pose` and `*.kpk` so that none is
committed by accident. The server reads models from paths in `server/models.local.toml`.

What the engines here have been run with, and what each one's licence allows:

| Asset | Used for | Source | Terms |
|---|---|---|---|
| ksl-sign2text (code) | the `sign2text` recognition engine | Digital Alchemist Labs | Apache-2.0 |
| `wlasl_*` checkpoints | ASL isolated signs, 2,000 glosses | trained by the ksl-sign2text project on WLASL2000; some (`*cit*`) also on ASL Citizen | **Research only.** WLASL is C-UDA ("academic and computational use only"); ASL Citizen is under the Microsoft Research License (non-commercial research, no redistribution). Do not deploy or redistribute. |
| KSL checkpoints (`release16_pb`, `rw_webcam_neg`, …) | KSL continuous recognition | trained on AI Hub dataset 103 「수어 영상」 | **Internal use only.** AI Hub forbids redistributing the data; whether derived weights may be published is unresolved. |
| ksl-text2sign lexicon | KSL sign output | clips cut from AI Hub dataset 103 | **Not redistributable.** |
| ASL lexicon for the `lexicon` engine | ASL sign output, 2,000 glosses | one clip per gloss cut from WLASL2000 pose clips by `server/scripts/build_lexicon.py` | **Research only, not redistributable** (WLASL: C-UDA, "academic and computational use only"; the clips are other people's signing). |
| Fingerspelling handshape table | ASL fingerspelling in the page and on the server | this repository; measured on recordings ([below](#the-fingerspelling-alphabet-and-the-recordings-it-was-measured-on)) | Apache-2.0 |
| MediaPipe Holistic | landmarks in the browser | Google | Apache-2.0; loaded from a CDN by default, or self-hosted |

So today a public deployment can use the in-page ASL fingerspelling freely, and everything
behind the server only for research or internal demonstration. Changing that needs models and
a lexicon made from data that permits it — see [ROADMAP.md](ROADMAP.md).

## Building the ASL lexicon

The `lexicon` synthesis engine joins recorded signs from a directory you build yourself
([server/README.md](../server/README.md#the-lexicon-engine) has the format). From the WLASL pose
clips and manifests of the `wlasl_poses` set:

```bash
python scripts/build_lexicon.py manifest.wlasl.train.jsonl manifest.wlasl.dev.jsonl manifest.wlasl.test.jsonl \
    --root /data/tta/wlasl=$HOME/models/wlasl/data --out $HOME/models/ase-wlasl-lexicon --language ase \
    --source "WLASL2000" --server http://127.0.0.1:8200
```

It keeps one clip per gloss, puts every clip on one body so that signs from different signers
join, and cuts each to the sign itself. The result is a derivative of WLASL and stays out of
this repository like the checkpoints.

## Getting the ASL checkpoints

For members of the D-ALabs organization: the WLASL runs are in the private `ksl-keypoints`
repository (Git LFS), packed with its `kpack.py`.

```bash
GIT_LFS_SKIP_SMUDGE=1 git clone https://github.com/D-ALabs/ksl-keypoints.git && cd ksl-keypoints
git lfs pull --include "sets/wlasl_ckpt/*"          # 8.4 GB: seven full checkpoints
python3 kpack.py unpack sets/wlasl_ckpt  ~/models/wlasl/runs
```

A full checkpoint is 2.3 GB because it carries a text decoder the recognizer does not need.
`python -m ksl_sign2text.tools.export_slim RUN/best.pt OUT --vocab GLOSS_VOCAB.json` writes the
80 MB encoder + CTC part, which is what the server loads. The run's `gloss_vocab` and the list of
ASL glosses (`wlasl_glosses.json`) are in the `wlasl_poses` set under `work/manifests/`.

A jointly trained checkpoint outputs Korean and American glosses from one head. In
`models.local.toml`, `vocab_language = "ASL"` (read from the checkpoint's `vocab.tsv`) or
`vocab_file = "wlasl_glosses.json"` keeps decoding to the ASL ones.

## Measuring a recognition engine

`server/scripts/eval_words.py` sends labelled pose clips to a running server and reports top-1
and top-5, so the number covers the whole deployed path (wire rounding, face subset, resampling,
rejection thresholds) and not only the model.

```bash
python scripts/eval_words.py manifest.wlasl.test.jsonl --language ase --root /data/tta/wlasl=$HOME/models/wlasl/data
# {"clips": 2878, "top1": 56.15, "top5": 81.03, "no_sign_read": 325, "request_failed": 0}   (wlasl_citspot3kd, 2026-11-11)
```

The recognizer declines to name a sign when its best candidate is weak (`min_p`, default 0.15),
the hands barely moved, or "no sign" scores higher. That is what an input method wants in live
use, and it is why this number sits below the checkpoint's own 62.96%. Any option of
ksl-sign2text's `Options` can be set per model in `models.local.toml` (for example `min_p = 0.05`).

## The fingerspelling alphabet and the recordings it was measured on

The ASL handshape table (`packages/core/src/fingerspelling/ase.ts`) and the proportions of the
model hand are numbers in this repository; the recordings they were measured on are not.

- **What was measured.** MediaPipe hand landmarks of thirteen signers forming single letters:
  the 26 letter clips bundled with the MIT-licensed `spoken-to-signed-translation` package (one
  signer) and the 150 single-letter clips of WLASL2000 (twelve signers, 21 letters; it has no
  C, L, X, Y or Z). For each letter the held part of every clip was put into the palm's own frame
  and the model hand's joint angles were set to fit the signers' landmarks; the way each letter
  is held is the signers' median. B, Q, X and Z were then set by hand.
- **Digits.** Measured the same way on WLASL's 94 clips of the signs zero to nine (7 to 11 signers
  a digit). 0, 1, 2, 6 and 9 came out as the hands of O, Z, V, W and F and reuse them; 3, 7 and 8
  were fitted to the signers' median hand; 4 and 5 were fitted, then straightened by hand. The
  nearest of the ten shapes is the right digit in 90 of the 94 clips. They are only used for output.
- **What is in the repository.** The resulting table: about twenty angles per letter or digit. No
  landmark, clip or model fitted to them.
- **Licence note.** WLASL is published under C-UDA, which as we read it lets the results of
  computation on the data be used and shared, and its authors add that the dataset is for
  academic and computational use only. A table of how the letters of the manual alphabet are
  formed is a small thing next to a model trained on the videos, and we believe it is fine to
  publish. This has not been checked by a lawyer; if you would rather not rely on it, the earlier
  table (authored from descriptions and one MIT-licensed signer) is in the history of `ase.ts`,
  and reads worse.
- **What the numbers mean.** Because the table was fitted to those signers, reading their clips
  back (79% of letters) is not a held-out measurement. Leaving one signer out of the fitting and
  reading that signer gives about 78% for the handshape matcher alone; the table before this
  calibration scored 57% on the same clips. None of it is a person spelling words to a camera.

`packages/core/test/ase-reference.eval.test.ts` still compares the alphabet with a file of hand
landmarks per letter when `OPENSLI_ASE_REF` points at one.
