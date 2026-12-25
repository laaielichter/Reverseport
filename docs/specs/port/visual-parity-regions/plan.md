# Implementation plan

Use the existing PNG decoder and comparison owner in port/src/visual.mjs. Validate requested regions against decoded image dimensions; accumulate changed pixel counts only for matching rectangles in the existing comparison pass. Keep original global metrics, add bounded region summaries, and combine verdicts conjunctively. Register optional schema on the shared screenshots contract in port/src/tools.mjs so direct port_visual and port_autopilot share it. No provider or execution authority changes.

Verify using synthetic PNG fixtures, public callTool dispatch and CLI JSON args. Run npm run test:port and relevant generated catalog/documentation checks before integration. No benchmark or superiority claim without measurements.
