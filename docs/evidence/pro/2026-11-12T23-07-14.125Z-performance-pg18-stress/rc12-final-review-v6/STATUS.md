# Status of this directory

Prepared successor, **not reviewed and not the active candidate**.

This freeze (`c32916bce39a7077f90d8aab1021d34380c87ad46b6bf12fd4130740723bb03e`, 865 files) holds the correction recommended by RC12V5-1 and RC12V5-3 of the v5 review: the quiet-audit conformance guard of stage 30 keeps the change time out of its retained identity, and the browser guard reads the session lock without it. `request.md` was written for the reviewer but was not delivered: on 28 November 2026 the session's permission review refused the message, because the human had not sanctioned a further review. No report and no receipt exist for this source.

The working tree was returned to the reviewed v5 source `b1ccd28aa5ba4fa276c1d1f15bd3c5b4009c21009c551e02842fd08eae5d617b`. To adopt this successor, the human authorizes its review; the eight files of `candidate-delta.patch` are then restored from `source/`, the checks are repeated and the reviewer receives `request.md`. The paragraphs of `source/AGENTS.md` and of `binding.json` (`authorizationBasis`) that describe an operator interpretation of the human's message were written before the refusal and must be corrected in that case.
