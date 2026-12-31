# Design

## Experience

A person using Pi should be able to keep working with the usual compaction controls, see what left the machine and understand whether a record actually landed. Say what happened, what it means and what to do next. Do not imply that a smaller record kept everything.

## Interaction and visual language

Use Pi's existing command, notification and status surfaces in [extension.ts](../src/extension.ts); no custom panel, colors or key bindings. Keep routine summaries short. Put the latest report and recovery choices within reach of `/hybrid-compaction`. Keep destination, failure and loss warnings visible without asking for details. [Usage](../README.md#use) is the user reference.

## Accessibility and platform behavior

Prefer plain text with explicit actions, not color, icons or animation alone. Keep commands keyboard accessible, avoid taking focus and put the outcome before long diagnostics so wrapped text remains useful. Pi controls typography, contrast and layout. Respect `ctx.hasUI`: print and JSON runs stay native; RPC can carry notifications. No independent accessibility or narrow-terminal audit is established.

## UI states

| State | Expected feedback |
| --- | --- |
| Off or no previous report | No unsolicited off notice. The command explains setup or shows current state without inventing a result. |
| Enabled or blocked at startup | Name the destinations when active. Explain missing model, unusable auth or why the extension stands down. |
| Automatic retrieval | Disclose the partial view and earlier excerpts. Warn on scan failure and leave the full saved summary in the request. |
| Experimental list formatting | Disclose each enabled list setting on startup and status. Keep reporting the full saved record size, not estimated provider savings. |
| In progress or user cancelled | Let Pi own progress and cancellation. Don't announce a result from a pending attempt. |
| Recorded | After `session_compact`, show elapsed time, model, changes and size. Warn if another extension supplied the saved summary. |
| Degraded | Name missed checks, skipped scanning or budget pressure. A transient outage is not a permanent refusal. |
| Failed or stopped | Say that nothing was recorded and why. Show retry and native choices; keep the stopped status until recovery. A manual no-gain result is informational. |

## Verification and open questions

Use the [offline drills](../CONTRIBUTING.md#full-validation-sequence) for start, replacement, failure, recovery and native-once behavior. Review notification text without color and at narrow widths. The report currently waits for a redraw; if reports still disappear, investigate a persistent Pi surface. How clients present RPC notices is not tested here.
