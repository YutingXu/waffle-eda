# Mechanical change review with Autodesk® Fusion®

**Feature request for discussion.** This is a design proposal. The initial workflow uses one PCB, its enclosure and a removable part. It can be tried without introducing a parent PCB project.

## The workflow

An engineer exports a board, creates an enclosure around it, then moves a connector to clear a rib. On the next exchange, the mechanical designer needs the existing occurrence to stay identifiable and their enclosure work to survive. The electrical designer needs to decide whether the proposed move is compatible with routing. Both need to see the same datum and displacement.

Waffle already has [MCAD exchange and review](../mcad.md), including STEP export, enclosure checks, IDX identities, baseline comparison and accept or reject. Reuse those owners. The request is a repeatable handoff between the design open in Fusion and those existing operations.

## First exchange

1. Select the PCB, population and mechanical datum in Waffle. Publish a named STEP assembly with the board, physical component bodies and mounting features. Distinguish real models, simplified envelopes and missing geometry in the report.
2. Let the Fusion user place the board in a mechanical assembly and explicitly associate that occurrence with the Waffle source. Keep a stable mapping from a Waffle project, document and object to the selected occurrence. Preserve the occurrence path separately when identical parts or boards repeat.
3. Send back a selected placement, hole, board profile or keep-out change. Include the reference state, object identity, frame and old and new geometry. Resolve the change against the existing MCAD baseline and preview it in Waffle. Show affected nets and nearby copper for a connector move.
4. Apply an accepted change through Waffle's existing undoable edit path. Keep rejected objects unchanged. Return the decision to the originating occurrence. Treat a board edit made since export as a conflict to review. Repeating a completed exchange should yield no pending change.

Begin with an explicit file exchange and user-initiated updates. An optional Fusion add-in could select occurrences and carry identity and transform information. Keep the geometry and comparison logic in Waffle. The adapter should not require both applications to remain open or synchronize on every save.

## Frames and identity

Use Waffle's STEP frame as the interchange datum and specify millimetres, axis directions, rotation convention, placement side and the physical surface used for Z. Resolve the full occurrence transform in assembly context. Distinguish a contact face from a substrate boundary. A rotation that puts a board face down also changes which way its in-plane axes point.

Autodesk documents [occurrence transforms](https://help.autodesk.com/cloudhelp/ENU/Fusion-360-API/files/fusion_Occurrence_transform2.htm), [attributes](https://help.autodesk.com/cloudhelp/ENU/Fusion-360-API/files/Attributes.htm) and [units](https://help.autodesk.com/cloudhelp/ENU/Fusion-360-API/files/Units_UM.htm). Convert the design API's centimetres at the boundary. Keep an explicit association across revisions. If neutral-file reimport loses the association, ask for a remap before proposing a move. Designator text alone cannot distinguish two instances of the same board.

A synthetic frame test puts a contact at local (3, 4, 0) mm. Rotate 180° about local X, then translate by (20, 30, 5) mm. Its assembly result must be (23, 26, 5) mm, or (2.3, 2.6, 0.5) cm. Give the model three separately selectable surfaces for the laminate, the finished board and a plated land. Select the land as the mating datum. Changing the substrate representation must preserve the finished contact height. Repeat with a second occurrence translated another 40 mm in X. Editing only that occurrence must leave the first one in place.

## A second test for moving contacts

A removable card can be clear at rest and touch the wrong conductor in transit. Let the assembly owner select the moving body, guide axis, end stops, intended contact pairs and tolerance envelope. Treat supported travel and intended spring compression separately from rigid interference.

Use two circular lands on the same travel line, 3 mm apart. Slide the leading land across a fixed spring on its way to the final position. Report the first possible wrong pair and interval of travel in both directions. Compare with a path that holds the card above maximum spring reach, reaches the stop, then descends vertically. Show the XY overlap but suppress the contact finding until the Z ranges meet. Classify an envelope overlap as a possible encounter. Geometry alone cannot prove electrical continuity.

## Review criteria

- Move one connector 0.5 mm in a case with a nearby rib. The preview identifies the right object, displacement and affected area. Reject leaves the board untouched. Accept and undo restore the original placement and subsequent check results.
- Rename a component, reopen both files and repeat the exchange. Preserve the association and avoid duplicate occurrences. Preserve the housing sketch and a joint attached to a named mounting reference when pulling a board revision. Moving the enclosure alone must leave PCB part placements unchanged.
- Verify that a live comparison and the existing headless MCAD review report the same objects, frames and pending decisions. A reviewer should be able to inspect a proposed change before granting any write.
- Round-trip the synthetic pair through a real Fusion installation before claiming compatibility. Record application versions, which identities survive and whether references to mounting geometry remain usable.

The first decision is how to carry the occurrence association across successive exports. Testing a small file-based exchange with an asymmetric part would settle that before work on continuous synchronization or motion analysis.
