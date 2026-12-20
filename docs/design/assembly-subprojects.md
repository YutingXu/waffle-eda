# Reusable PCB subprojects in a product assembly

**Feature request for discussion.** This document describes proposed behaviour. It makes no change to the native format or release plan.

## The missing relationship

An instrument contains one main board and four copies of a removable contact card. The main board has six layers. The two-layer card has a different finish and its own revision. The engineer should edit that card once, see all four affected positions and release two manufacturing jobs.

The [workspace](../mcp-and-cli.md) can open multiple designs. A [native project](../format-2.md) can have several PCB documents, and [rules can be scoped to boards](unified-rules-and-checks.md). A product also needs to express which revision of a child goes where, how it connects and how many to buy. Opening a tab or adding a second layout cannot express those facts on its own.

## A small first version

Let an assembly reference existing Waffle projects. Start with one level of children. Keep each child's schematic, layout, libraries, revisions, variant definitions, rules and output jobs in its own project. The parent records its selection of project, PCB document, revision, population and placed instance. A relative project reference locates the source. The project and document identities tell the user when that path resolves to the wrong design.

Use an instance ID distinct from the display name. Moving or renaming a bay should preserve its mates. Keep the placement relative to a named datum on the child. Two occurrences may point at the same document and still have different positions, rotations and connections.

| Child definition | Installed instances | Population | Manufacturing quantity per product |
|---|---|---|---:|
| Main board B | Host | Instrumented | 1 |
| Card C | Left, Centre left, Centre right, Right | Passive | 4 |

Each child publishes an interface by selecting existing contacts. A contact can be a connector pin, a spring or an exposed PCB land. Record the owning object and pin, the signal role and the pin's fitted state. Derive its net and position from the child. Support a pin map for opposing faces and non-sequential wire order. Keep a harness or jumper explicit when it connects two endpoints.

For example, the card has a signal on P1, return on P2 and identification on P3. On the host, Left.P3 meets J10.2 and Right.P3 meets J40.2. Left.P3 and Right.P3 both have the local name ID. They remain distinct in the product until a real connection joins them. Both returns can reach the same host ground. Selecting Left.P3 should show that complete path and open the correct child object. A trace inside the card must never be mistaken for host copper.

## Change and release workflow

1. Place one host and the four card instances. Pair the interfaces once and reuse the mapping on the remaining bays. Show a connector face view with pin one, orientation and unfitted pins.
2. Change P3 in a new card revision. Show the four affected mates, including old and new roles. Let the engineer keep the released selection or review an update. If the selected child is missing or a required contact is unfitted, identify the affected path before release.
3. Generate a system connection report from the child netlists and the accepted mates. Run each board's own checks in its own scope. Report an open required connection or conflicting connection at the assembly level with links to both ends.
4. Roll up purchasing quantities by installed occurrence and fitted population. Keep identical jobs grouped by child revision, PCB, population, stack and finish. Keep host and card Gerbers, drill, netlist, BOM and placement files in separate destinations. A bare card can have no placements.
5. Preserve each child's release record and the selected instances in a parent build record. A later board edit should not silently change the meaning of an earlier build.

The editor and MCP should read the same assembly relationships. An agent should be able to ask which instances use a child, trace a contact across a mate, preview a revision change and obtain the grouped output plan without switching the active project four times. Keep board edits with their existing owners.

## How to demonstrate it

Use two synthetic projects. Give the host three spring contacts per bay, the card three copper lands and the harness one resistor per card. Five instruments require five host boards, twenty cards, sixty host springs and twenty harness resistors. The output plan contains two PCB jobs. Reordering the instances must leave all quantities and connections unchanged.

Then remove the ID spring from one host bay in a second population. Selecting it must identify that specific open connection. Flip two wires in a single harness and check that only its bay changes. Rename a bay, save, reopen and confirm that its mate still resolves. Revert the selections and compare the resulting connection report with the original.

## Decision for maintainers

Would a separate assembly document referencing existing projects fit the workbench better than a new top-level project type? A separate document could deliver a read-only connection and quantity report first. Physical interference, insertion motion and live MCAD exchange can be reviewed separately.
