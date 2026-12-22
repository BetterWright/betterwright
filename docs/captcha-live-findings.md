# Live CAPTCHA findings — welib.gl (2026-12-22)

Source: PR #248 (`feat/captcha-pair-drag`), Greptile review, and live tests
against `https://welib.gl/search?q=9780300230124` (the site that failed in
the previous pi session). Raw artifacts: `~/.betterwright/artifacts/85b42e1702877c85/`.

## Observed challenge sequence (hCaptcha, sitekey `782afb82-…`)

1. Checkbox (`#frame=checkbox`) → `click_checkbox` auto-solves.
2. Escalation is random per session; observed in order:
   - **image_grid** — "Select all the cats", "Click on the TWO icons that
     break the pattern", "Select TWO objects that do not follow the pattern",
     "Click on the letter that is part of this group: ZAP". All render on a
     **single `<canvas>`** (500×470, frame 520×570 at x 377.5, y 26).
     `capture_tiles` returns **0 tiles** — no numbered grid; the solver must
     hand the crop to host vision and click regions, then Next/Verify.
   - **motion** — "Find the icon with a different pattern of movement":
     4×4 star icons, all rotating; one rotates differently. `MOTION_TEXT`
     did not match ("pattern of movement"), so it fell through to
     `image_grid` and `click_growing` never ran.
   - **pair_drag** — "Drag each character to its matching character":
     also **canvas-only** (one `<canvas>`, no DOM sources/slots). DOM pair
     collection finds nothing; `drag_pairs` ran 8 rounds, token stayed null.
3. After a correct pick, a **Next** (then Verify) button appears in-frame;
   `captcha.solve()` alone does not click it after `capture_tiles`.

## Review findings (Greptile, PR #248) — fixed in `3c79a04`

- Iframe pair rects need the frame element's page offset.
- Label/reading-order pairing could send two sources to one slot.
- Bare "matching pair" hijacked checkbox/Turnstile stages.

## Still open

- Canvas pair-drag: `pairDragBlobs` (shape-IoU) added in `40a2925`, unit
  tested, but **live canvas drag unproven** — pair-drag was only served
  after image-grid stages were solved by hand.
- Motion: `click_growing` picks the blob whose dark area *grew*; rotating
  stars have constant area. Needs a rotation/movement diff.
- Canvas image-grid: no tiles → vision click + Next/Verify automation.

## Improvements to make from this data

1. Motion: classify "different pattern of movement" (done, `ebaa3f6`);
   pick the blob whose mask *changed most* between frames, not grew.
2. Pair-drag canvas: split sources/slots by the largest horizontal gap in
   blob centroids, not a fixed 0.55 height fraction.
3. Canvas image-grid: after vision picks, click Next/Verify automatically
   in the same `solve()` call.
