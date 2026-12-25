# Visual parity regions

Agents reconstructing or porting an authorized target need to detect small but important differences in HUDs, menus and controls even when a whole-image pixel allowance is large. Existing port_visual reports global differences but has no region-specific acceptance criteria. Playwright visual comparisons (https://playwright.dev/docs/test-snapshots) motivate explicit tolerances; this proposal uses named critical regions on retained PNGs rather than hiding differences.

## Requirements

- R1: Optional named rectangles in original image pixel coordinates, positive dimensions, at most 16, unique names, fully inside the image. Each rectangle has its own allowed changed-pixel count (default zero).
- R2: Retain the existing full-image comparison and output when regions are absent. When present, report each region's examined pixels, changed count, fraction and pass status. Global and every region must pass; overlapping regions are independent and never change global totals.
- R3: Expose through existing CLI/MCP/HTTP tool contract and the nested autopilot screenshot option. No execution, renderer, writes, masks, or external dependencies.
- R4: Reject malformed or out-of-bounds regions rather than silently clipping. Different image dimensions never pass.

Acceptance: identical and changed fixtures, critical-region failure despite global allowance, overlap, boundary and invalid cases, CLI/tool dispatch. Full behavioral parity remains outside this check.
