# Cancel a failed hybrid compaction

Status: current behavior, documented from [the hook](../../src/extension.ts) and [its drills](../../test/extension.drill.ts) at `baffeb1`.

## Problem

A hybrid record carries item IDs, sources and user ownership outside the prose. Falling through to Pi on a damaged record or provider failure can replace that state with a native summary before anyone sees the error.

## Choice and alternatives

Once hybrid processing owns the attempt, return cancellation on failure. Do not throw out of the hook or return an empty result as a fallback. Automatic native recovery would make room sooner, but could lose provenance. Choosing native once is an explicit trade-off. Standing down **before** an attempt, for example without a UI, is separate.

## Consequences and verification

Repeated failures can stall work. Keep the visible reason, bounded retries and native handover of safe file names. Check the damaged-record, stopped-session and native-once drills, including that a failed attempt adds no compaction. See [the flow](../architecture.md#representative-flows).

## Revisit when

Reassess the return paths on a Pi hook contract change or if Pi gains a recovery mechanism that preserves the structured record and makes the choice visible.
