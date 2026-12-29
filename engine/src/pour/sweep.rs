//! Certify a planar arrangement and extract its directed boundary in the same sweep.
//! The events are ordered by (x, y), equivalent to an infinitesimal shear of x.
//! Vertical segments therefore have the same rules as every other segment.
use super::{Directed, Edges, Stats};
use std::cmp::Ordering;

pub(super) type Point = (i32, i32);

#[inline]
fn cross(a: Point, b: Point, p: Point) -> i64 {
    i64::from(b.0 - a.0) * i64::from(p.1 - a.1) - i64::from(b.1 - a.1) * i64::from(p.0 - a.0)
}

const NO_SLOT: u32 = u32::MAX;

struct Active {
    a: Point,
    b: Point,
    above: Vec<i32>,
    component: usize,
    filled: bool,
    live: bool,
    left: u32,
    right: u32,
    parent: u32,
    prev: u32,
    next: u32,
    height: u8,
}

impl Active {
    // Two new neighbors are in order here. They stay in order throughout their
    // common lifetime precisely when they also have this order at its far end.
    fn below(&self, upper: &Self) -> bool {
        match self.b.cmp(&upper.b) {
            Ordering::Less => cross(upper.a, upper.b, self.b) < 0,
            Ordering::Greater => cross(self.a, self.b, upper.b) > 0,
            Ordering::Equal => true,
        }
    }
}

/// Arena-allocated threaded AVL tree over `slots`: O(log K) search, insert, and delete,
/// with O(1) in-order predecessor/successor links and zero per-node heap allocations.
struct ActiveTree {
    root: u32,
    first: u32,
    last: u32,
}

impl ActiveTree {
    fn new() -> Self {
        Self { root: NO_SLOT, first: NO_SLOT, last: NO_SLOT }
    }

    #[inline]
    fn height(slots: &[Active], x: u32) -> u8 {
        if x == NO_SLOT { 0 } else { slots[x as usize].height }
    }

    #[inline]
    fn update_height(slots: &mut [Active], x: u32) {
        let s = &slots[x as usize];
        let h = 1 + Self::height(slots, s.left).max(Self::height(slots, s.right));
        slots[x as usize].height = h;
    }

    #[inline]
    fn replace_child(&mut self, slots: &mut [Active], parent: u32, old: u32, new: u32) {
        if parent == NO_SLOT {
            self.root = new;
        } else if slots[parent as usize].left == old {
            slots[parent as usize].left = new;
        } else {
            slots[parent as usize].right = new;
        }
        if new != NO_SLOT {
            slots[new as usize].parent = parent;
        }
    }

    fn rotate_left(&mut self, slots: &mut [Active], x: u32) -> u32 {
        let y = slots[x as usize].right;
        let b = slots[y as usize].left;
        let p = slots[x as usize].parent;
        self.replace_child(slots, p, x, y);
        slots[y as usize].left = x;
        slots[x as usize].parent = y;
        slots[x as usize].right = b;
        if b != NO_SLOT {
            slots[b as usize].parent = x;
        }
        Self::update_height(slots, x);
        Self::update_height(slots, y);
        y
    }

    fn rotate_right(&mut self, slots: &mut [Active], y: u32) -> u32 {
        let x = slots[y as usize].left;
        let b = slots[x as usize].right;
        let p = slots[y as usize].parent;
        self.replace_child(slots, p, y, x);
        slots[x as usize].right = y;
        slots[y as usize].parent = x;
        slots[y as usize].left = b;
        if b != NO_SLOT {
            slots[b as usize].parent = y;
        }
        Self::update_height(slots, y);
        Self::update_height(slots, x);
        x
    }

    fn rebalance(&mut self, slots: &mut [Active], mut cur: u32) {
        while cur != NO_SLOT {
            let l = slots[cur as usize].left;
            let r = slots[cur as usize].right;
            let hl = Self::height(slots, l);
            let hr = Self::height(slots, r);
            let bf = hl as i8 - hr as i8;
            if bf > 1 {
                if Self::height(slots, slots[l as usize].right) > Self::height(slots, slots[l as usize].left) {
                    self.rotate_left(slots, l);
                }
                cur = self.rotate_right(slots, cur);
                cur = slots[cur as usize].parent;
            } else if bf < -1 {
                if Self::height(slots, slots[r as usize].left) > Self::height(slots, slots[r as usize].right) {
                    self.rotate_right(slots, r);
                }
                cur = self.rotate_left(slots, cur);
                cur = slots[cur as usize].parent;
            } else {
                let new_h = 1 + hl.max(hr);
                if slots[cur as usize].height == new_h {
                    break;
                }
                slots[cur as usize].height = new_h;
                cur = slots[cur as usize].parent;
            }
        }
    }

    /// First live slot with `cross(a, b, p) <= 0`, or `NO_SLOT` if all are strictly below `p`.
    fn lower_bound(&self, slots: &[Active], p: Point) -> u32 {
        let mut cur = self.root;
        let mut ans = NO_SLOT;
        while cur != NO_SLOT {
            let s = &slots[cur as usize];
            if cross(s.a, s.b, p) > 0 {
                cur = s.right;
            } else {
                ans = cur;
                cur = s.left;
            }
        }
        ans
    }

    /// Insert detached slot `x` immediately after `pred` in sweep order (or first if `pred == NO_SLOT`).
    fn insert_after(&mut self, slots: &mut [Active], pred: u32, x: u32) {
        let succ = if pred == NO_SLOT { self.first } else { slots[pred as usize].next };
        let node = &mut slots[x as usize];
        node.live = true;
        node.left = NO_SLOT;
        node.right = NO_SLOT;
        node.parent = NO_SLOT;
        node.height = 1;
        node.prev = pred;
        node.next = succ;
        if pred != NO_SLOT {
            slots[pred as usize].next = x;
        } else {
            self.first = x;
        }
        if succ != NO_SLOT {
            slots[succ as usize].prev = x;
        } else {
            self.last = x;
        }
        if self.root == NO_SLOT {
            self.root = x;
            return;
        }
        let parent = if pred == NO_SLOT {
            slots[succ as usize].left = x;
            succ
        } else if slots[pred as usize].right == NO_SLOT {
            slots[pred as usize].right = x;
            pred
        } else {
            slots[succ as usize].left = x;
            succ
        };
        slots[x as usize].parent = parent;
        self.rebalance(slots, parent);
    }

    /// Remove live slot `u` from the tree and in-order list without changing other slot IDs.
    fn remove(&mut self, slots: &mut [Active], u: u32) {
        let p_in = slots[u as usize].prev;
        let n_in = slots[u as usize].next;
        if p_in != NO_SLOT {
            slots[p_in as usize].next = n_in;
        } else {
            self.first = n_in;
        }
        if n_in != NO_SLOT {
            slots[n_in as usize].prev = p_in;
        } else {
            self.last = p_in;
        }
        slots[u as usize].prev = NO_SLOT;
        slots[u as usize].next = NO_SLOT;
        slots[u as usize].live = false;

        if slots[u as usize].left != NO_SLOT && slots[u as usize].right != NO_SLOT {
            // Swap tree position with in-order successor `s = n_in` (which has `s.left == NO_SLOT`).
            let s = n_in;
            let (u_p, u_l, u_r, u_h) = (
                slots[u as usize].parent,
                slots[u as usize].left,
                slots[u as usize].right,
                slots[u as usize].height,
            );
            let (s_p, s_r, s_h) = (
                slots[s as usize].parent,
                slots[s as usize].right,
                slots[s as usize].height,
            );
            self.replace_child(slots, u_p, u, s);
            slots[s as usize].left = u_l;
            slots[u_l as usize].parent = s;
            slots[s as usize].height = u_h;
            if u_r == s {
                slots[s as usize].right = u;
                slots[u as usize].parent = s;
            } else {
                slots[s as usize].right = u_r;
                slots[u_r as usize].parent = s;
                slots[s_p as usize].left = u;
                slots[u as usize].parent = s_p;
            }
            slots[u as usize].left = NO_SLOT;
            slots[u as usize].right = s_r;
            if s_r != NO_SLOT {
                slots[s_r as usize].parent = u;
            }
            slots[u as usize].height = s_h;
        }
        let parent = slots[u as usize].parent;
        let child = if slots[u as usize].left != NO_SLOT {
            slots[u as usize].left
        } else {
            slots[u as usize].right
        };
        self.replace_child(slots, parent, u, child);
        let node = &mut slots[u as usize];
        node.left = NO_SLOT;
        node.right = NO_SLOT;
        node.parent = NO_SLOT;
        node.height = 0;
        if parent != NO_SLOT {
            self.rebalance(slots, parent);
        }
    }
}

const NONE: usize = usize::MAX;
#[derive(Default)]
struct Components {
    parent: Vec<usize>,
    count: u32,
}
impl Components {
    fn new_label(&mut self) -> usize {
        let i = self.parent.len();
        self.parent.push(i);
        self.count += 1;
        i
    }
    fn root(&mut self, mut i: usize) -> usize {
        while self.parent[i] != i {
            self.parent[i] = self.parent[self.parent[i]];
            i = self.parent[i];
        }
        i
    }
    fn join(&mut self, a: usize, b: usize) -> usize {
        if b == NONE || a == b {
            return a;
        }
        let b = self.root(b);
        if a == NONE {
            return b;
        }
        let a = self.root(a);
        if a != b {
            self.parent[a] = b;
            self.count -= 1;
        }
        b
    }
}

#[derive(Copy, Clone)]
struct Start {
    other: Point,
    id: u64,
    tag: i32,
    class: u16,
    sign: i8,
}

struct Frontier<'a> {
    exterior: &'a [i32],
    components: Components,
    merged: u32,
    vertices: u32,
    tree: ActiveTree,
    positions: Vec<u32>,
    slots: Vec<Active>,
    free: Vec<u32>,
    ending: Vec<u32>,
    w: Vec<i32>,
    boundary: Vec<(u64, Point, Point, i32)>,
}
impl<'a> Frontier<'a> {
    fn new(k: usize, exterior: &'a [i32], sources: usize) -> Self {
        Self {
            exterior,
            components: Components::default(),
            merged: 0,
            vertices: 0,
            tree: ActiveTree::new(),
            positions: vec![NO_SLOT; sources],
            slots: vec![],
            free: vec![],
            ending: vec![],
            w: vec![0; k],
            boundary: vec![],
        }
    }
    fn vertex(&mut self, p: Point, outgoing: &mut [Start], inside: &dyn Fn(&[i32]) -> bool) -> bool {
        let Self { exterior, components, merged, vertices, tree, positions, slots, free, ending, w, boundary } = self;
        // Incident edges are neighbors at this event. A line continuing
        // through an endpoint without ending there is an unsplit T-junction.
        // Consecutive pieces of a source usually meet at the same active slot.
        // Validate that hint against the live endpoint before using it.
        let start = outgoing.first().and_then(|e| {
            let mut s = positions[(e.id >> 32) as usize];
            if s == NO_SLOT || !slots[s as usize].live || slots[s as usize].b != p { return None; }
            while slots[s as usize].prev != NO_SLOT && slots[slots[s as usize].prev as usize].b == p {
                s = slots[s as usize].prev;
            }
            let prev = slots[s as usize].prev;
            (prev == NO_SLOT || cross(slots[prev as usize].a, slots[prev as usize].b, p) > 0).then_some(s)
        }).unwrap_or_else(|| tree.lower_bound(slots, p));
        let lower_slot = if start != NO_SLOT { slots[start as usize].prev } else { tree.last };
        ending.clear();
        let mut cur = start;
        let mut component = NONE;
        while cur != NO_SLOT && slots[cur as usize].b == p {
            component = components.join(component, slots[cur as usize].component);
            ending.push(cur);
            cur = slots[cur as usize].next;
        }
        let upper = cur;
        if upper != NO_SLOT && cross(slots[upper as usize].a, slots[upper as usize].b, p) == 0 {
            return false;
        }

        // Walk out from the lower neighbor. Each group of coincident edges
        // changes the winding once; emit only a change in copper membership.
        outgoing.sort_unstable_by(|a, b| {
            0.cmp(&cross(p, a.other, b.other)).then_with(|| a.other.cmp(&b.other)).then_with(|| a.class.cmp(&b.class))
        });
        let mut lower = (lower_slot != NO_SLOT).then_some(lower_slot);
        if let Some(s) = lower {
            w.copy_from_slice(&slots[s as usize].above);
        } else if exterior.is_empty() {
            w.fill(0);
        } else {
            w.copy_from_slice(exterior);
        }
        let mut filled = lower.map_or_else(|| inside(w), |s| slots[s as usize].filled);
        let mut reused = 0usize;
        let mut pred = lower_slot;
        for group in outgoing.chunk_by(|a, b| a.other == b.other) {
            let first = &group[0];
            let other = first.other;
            let (mut id, mut tag, mut live) = (first.id, first.tag, false);
            for class in group.chunk_by(|a, b| a.class == b.class) {
                let mut delta = 0;
                for edge in class {
                    delta += i32::from(edge.sign);
                    id = id.min(edge.id);
                    if edge.tag != tag { tag = -1; }
                }
                live |= delta != 0;
                w[class[0].class as usize] += delta;
            }
            if live {
                *merged += 1;
                if component == NONE {
                    component = components.new_label();
                }
                let left = inside(w);
                if left != filled {
                    let (a, b) = if left { (p, other) } else { (other, p) };
                    boundary.push((id, a, b, tag));
                }
                filled = left;
            }
            let (s, needs_insert) = if reused < ending.len() {
                let s = ending[reused];
                reused += 1;
                (s, false)
            } else {
                let s = free.pop().unwrap_or_else(|| {
                    let idx = slots.len() as u32;
                    slots.push(Active {
                        a: p, b: other, above: vec![0; w.len()], component: NONE, filled: false,
                        live: false, left: NO_SLOT, right: NO_SLOT, parent: NO_SLOT,
                        prev: NO_SLOT, next: NO_SLOT, height: 0,
                    });
                    idx
                });
                (s, true)
            };
            let line = &mut slots[s as usize];
            line.a = p;
            line.b = other;
            line.above.copy_from_slice(w);
            line.filled = filled;
            line.component = if live { component } else { NONE };
            if needs_insert {
                tree.insert_after(slots, pred, s);
            }
            if lower.is_some_and(|prev| !slots[prev as usize].below(&slots[s as usize])) {
                return false;
            }
            lower = Some(s);
            pred = s;
            positions[(first.id >> 32) as usize] = s;
        }
        for &s in &ending[reused..] {
            tree.remove(slots, s);
            free.push(s);
        }
        if upper != NO_SLOT && lower.is_some_and(|s| !slots[s as usize].below(&slots[upper as usize])) {
            return false;
        }
        if component != NONE {
            *vertices += 1;
        }
        true
    }
    fn finish(self, n: usize, stats: &mut Stats) -> Directed {
        let Self { components, merged, vertices, mut boundary, .. } = self;
        stats.edges = n as u32;
        stats.merged = merged;
        if merged != 0 {
            // Euler's formula on each connected component counts the face cycles
            // the reference reports, including one exterior cycle per component.
            stats.faces = Some(merged + 2 * components.count - vertices);
            stats.rays = Some(components.count);
        }
        boundary.sort_unstable_by_key(|b| b.0);
        boundary.into_iter().map(|(rank, a, b, tag)| [(rank >> 32) as i32, a.0, a.1, b.0, b.1, tag]).collect()
    }
}

// Process original edges when their leftmost x first enters the sweep.
// A rounded vertex stays inside its source edge's integer bounding box, so
// all events in a slab are known before that slab is visited. A new crossing
// terminates the split before generating fragments for the rest of the board.
pub(super) fn split<const LIMIT: usize>(
    e: &Edges,
    hits: &super::Found,
    exterior: &[i32],
    k: usize,
    inside: &dyn Fn(&[i32]) -> bool,
    stats: &mut Stats,
) -> Result<Option<Directed>, super::Error> {
    let n = e.len();
    if n == 0 {
        return Ok(Some(Directed::default()));
    }
    let (mut xmin, mut xmax) = (i32::MAX, i32::MIN);
    for (&a, &b) in e.x1.iter().zip(&e.x2) {
        xmin = xmin.min(a).min(b);
        xmax = xmax.max(a).max(b);
    }
    let extent = (xmax - xmin) as usize + 1;
    let width = extent.div_ceil((n as f64).sqrt().ceil() as usize).next_power_of_two();
    let slab = |x: i32| ((x - xmin) as usize) / width;
    #[derive(Default)]
    struct Slab {
        input: Vec<u32>,
        events: Vec<Event>,
    }
    // An ending event only identifies its vertex. At a start, the other end
    // and its original path position recover the signed class and arc tag.
    #[derive(Clone, Copy)]
    struct Event {
        p: Point,
        other: Point,
        rank: u64,
        sign: i8,
    }
    let mut slabs: Vec<Slab> = (0..=slab(xmax)).map(|_| Slab::default()).collect();
    for (i, (&a, &b)) in e.x1.iter().zip(&e.x2).enumerate() {
        slabs[slab(a.min(b))].input.push(i as u32);
    }
    let mut sweep = Frontier::new(k, exterior, n);
    let mut cuts = Vec::new();
    let mut outgoing = Vec::new();
    let mut count = 0;
    let mut pending = 0;
    for s in 0..slabs.len() {
        for owner in std::mem::take(&mut slabs[s].input) {
            let i = owner as usize;
            let start = (e.x1[i], e.y1[i]);
            let end = (e.x2[i], e.y2[i]);
            let (dx, dy) = (i64::from(end.0 - start.0), i64::from(end.1 - start.1));
            let length = dx * dx + dy * dy;
            cuts.clear();
            let mut at = hits.head[i];
            while at != u32::MAX {
                let id = (at >> 1) as usize;
                let point = hits.points[id];
                let projection = i64::from(point.0 - start.0) * dx + i64::from(point.1 - start.1) * dy;
                if projection > 0 && projection < length {
                    cuts.push((projection, at));
                }
                at = hits.links[id][(at & 1) as usize];
            }
            cuts.sort_unstable(); // original hit ID breaks ties in discovery order
            // An independent grid can discover equal projections in another order. Only
            // distinct coordinates at a tie could change the reference polyline.
            if !exterior.is_empty() && cuts.windows(2).any(|v| v[0].0 == v[1].0 &&
                hits.points[(v[0].1 >> 1) as usize] != hits.points[(v[1].1 >> 1) as usize]) {
                return Err(super::Error::Fallback);
            }
            let mut prev = start;
            let mut rank = u64::from(owner) << 32;
            for next in cuts.iter().map(|&(_, j)| hits.points[(j >> 1) as usize]).chain(std::iter::once(end)) {
                if next == prev {
                    continue;
                }
                // Each fragment contributes two endpoint events. Limit live
                // event storage independently of the number processed so far.
                if count == LIMIT || pending + 2 > super::SCRATCH_BYTES / std::mem::size_of::<Event>() {
                    return Err(super::Error::Fallback);
                }
                pending += 2;
                let (a, b, sign) = if prev < next { (prev, next, e.s[i]) } else { (next, prev, -e.s[i]) };
                slabs[slab(a.0)].events.push(Event { p: a, other: b, rank, sign });
                slabs[slab(b.0)].events.push(Event { p: b, other: a, rank, sign: 0 });
                count += 1;
                rank += 1;
                prev = next;
            }
        }
        let mut events = std::mem::take(&mut slabs[s].events);
        pending -= events.len();
        events.sort_unstable_by_key(|a| a.p);
        for group in events.chunk_by(|a, b| a.p == b.p) {
            outgoing.clear();
            for ev in group {
                if ev.sign == 0 {
                    continue;
                }
                let i = (ev.rank >> 32) as usize;
                outgoing.push(Start { other: ev.other, id: ev.rank, tag: e.t[i], class: e.c[i], sign: ev.sign });
            }
            if !sweep.vertex(group[0].p, &mut outgoing, inside) {
                stats.stuck = Some(group[0].p);
                return Ok(None);
            }
        }
    }
    Ok(Some(sweep.finish(count, stats)))
}

// Route edges when the sweep reaches their leftmost x. Fragments attach to
// hot pixels in the strip that consumes them. A long source can reach ahead,
// while completed strips release all of their interior edges immediately.
pub(super) fn snapped<const LIMIT: usize>(
    pixels: &super::HotPixels, source: &Edges, exterior: &[i32], k: usize,
    inside: &dyn Fn(&[i32]) -> bool, stats: &mut Stats,
) -> Result<Option<Directed>, super::Error> {
    #[derive(Default)]
    struct Slab { input: Vec<u32>, arcs: Vec<Arc> }
    struct Arc { to: u32, next: u32, source: u32, ordinal: u32 }

    const UNUSED: u32 = u32::MAX - 1;
    let points = &pixels.points;
    let Some(&(xmin, _)) = points.first() else { return Ok(Some(Directed::new())); };
    let extent = (points.last().unwrap().0 - xmin) as usize + 1;
    let width = extent.div_ceil((source.len() as f64).sqrt().ceil() as usize).next_power_of_two();
    let shift = width.ilog2();
    let slab = |x: i32| ((x - xmin) as usize) >> shift;
    let mut slabs: Vec<Slab> = (0..extent.div_ceil(width)).map(|_| Slab::default()).collect();
    for (i, (&x1, &x2)) in source.x1.iter().zip(&source.x2).enumerate() {
        slabs[slab(x1.min(x2))].input.push(i as u32);
    }
    let mut head = vec![UNUSED; points.len()];
    let mut active = Frontier::new(k, exterior, source.len());
    let (mut path, mut outgoing) = (Vec::new(), Vec::new());
    let (mut at, mut count, mut pending) = (0, 0, 0);
    let live_limit = super::SCRATCH_BYTES / std::mem::size_of::<Arc>();
    for s in 0..slabs.len() {
        for owner in std::mem::take(&mut slabs[s].input) {
            let mut ordinal = 0;
            let added = pixels.route(source, owner as usize, &mut path, |start, end| {
                if count + ordinal as usize >= LIMIT || pending + ordinal as usize >= live_limit { return; }
                let reverse = start > end;
                let (a, b) = if reverse { (end, start) } else { (start, end) };
                if head[b as usize] == UNUSED { head[b as usize] = u32::MAX; }
                let arcs = &mut slabs[slab(points[a as usize].0)].arcs;
                let next = std::mem::replace(&mut head[a as usize], arcs.len() as u32);
                arcs.push(Arc { to: b, next, source: (owner << 1) | u32::from(reverse), ordinal });
                ordinal += 1;
            });
            if added != ordinal as usize { return Err(super::Error::Fallback); }
            count += added;
            pending += added;
        }
        let arcs = std::mem::take(&mut slabs[s].arcs);
        pending -= arcs.len();
        while at < points.len() && slab(points[at].0) == s {
            let mut j = head[at];
            if j != UNUSED {
                outgoing.clear();
                while j < UNUSED {
                    let arc = &arcs[j as usize];
                    let i = (arc.source >> 1) as usize;
                    outgoing.push(Start {
                        other: points[arc.to as usize],
                        id: (i as u64) << 32 | u64::from(arc.ordinal),
                        tag: source.t[i],
                        class: source.c[i],
                        sign: if arc.source & 1 == 0 { source.s[i] } else { -source.s[i] },
                    });
                    j = arc.next;
                }
                if !active.vertex(points[at], &mut outgoing, inside) { return Ok(None); }
            }
            at += 1;
        }
    }
    Ok(Some(active.finish(count, stats)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dummy_slot(y: i32) -> Active {
        Active {
            a: (0, y), b: (100, y), above: vec![], component: NONE, filled: false,
            live: false, left: NO_SLOT, right: NO_SLOT, parent: NO_SLOT,
            prev: NO_SLOT, next: NO_SLOT, height: 0,
        }
    }

    fn check_tree(tree: &ActiveTree, slots: &[Active], want: &[u32]) {
        // Verify doubly-linked in-order chain matches `want`.
        let mut chain = Vec::with_capacity(want.len());
        let mut cur = tree.first;
        let mut prev = NO_SLOT;
        while cur != NO_SLOT {
            assert_eq!(slots[cur as usize].prev, prev);
            assert!(slots[cur as usize].live);
            chain.push(cur);
            prev = cur;
            cur = slots[cur as usize].next;
        }
        assert_eq!(prev, tree.last);
        assert_eq!(chain, want);

        // Verify BST in-order, parent pointers, heights, and AVL balance factors.
        fn walk(slots: &[Active], u: u32, parent: u32, out: &mut Vec<u32>) -> u8 {
            if u == NO_SLOT { return 0; }
            let s = &slots[u as usize];
            assert!(s.live);
            assert_eq!(s.parent, parent);
            let hl = walk(slots, s.left, u, out);
            out.push(u);
            let hr = walk(slots, s.right, u, out);
            assert!((hl as i8 - hr as i8).abs() <= 1, "unbalanced at {u}: {hl} vs {hr}");
            let h = 1 + hl.max(hr);
            assert_eq!(s.height, h, "stale height at {u}");
            h
        }
        let mut bst = Vec::with_capacity(want.len());
        walk(slots, tree.root, NO_SLOT, &mut bst);
        assert_eq!(bst, want);
    }

    #[test]
    fn active_tree_matches_vec_and_preserves_avl_invariants() {
        let mut tree = ActiveTree::new();
        let mut slots: Vec<Active> = Vec::new();
        let mut free = Vec::new();
        let mut want: Vec<u32> = Vec::new();
        let mut seed = 0x1234_5678u32;
        let mut rnd = || { seed = seed.wrapping_mul(1664525).wrapping_add(1013904223); seed >> 8 };

        for step in 0..2500 {
            let do_insert = want.is_empty() || (want.len() < 80 && rnd() % 100 < 55);
            if do_insert {
                let pos = rnd() as usize % (want.len() + 1);
                let y_lo = if pos == 0 { -1_000_000 } else { slots[want[pos - 1] as usize].a.1 };
                let y_hi = if pos == want.len() { 1_000_000 } else { slots[want[pos] as usize].a.1 };
                let y = y_lo + (y_hi - y_lo) / 2;
                let s = free.pop().unwrap_or_else(|| {
                    let id = slots.len() as u32;
                    slots.push(dummy_slot(y));
                    id
                });
                slots[s as usize].a = (0, y);
                slots[s as usize].b = (100, y);
                let pred = if pos == 0 { NO_SLOT } else { want[pos - 1] };
                tree.insert_after(&mut slots, pred, s);
                want.insert(pos, s);
            } else {
                let pos = rnd() as usize % want.len();
                let u = want.remove(pos);
                tree.remove(&mut slots, u);
                assert!(!slots[u as usize].live);
                free.push(u);
            }
            if step % 5 == 0 || want.len() <= 8 {
                check_tree(&tree, &slots, &want);
            }
            // Check lower_bound against Vec::partition_point on horizontal segments.
            if !want.is_empty() {
                let qy = slots[want[rnd() as usize % want.len()] as usize].a.1 + (rnd() % 3) as i32 - 1;
                let p = (50, qy);
                let got = tree.lower_bound(&slots, p);
                let idx = want.partition_point(|&s| cross(slots[s as usize].a, slots[s as usize].b, p) > 0);
                let exp = want.get(idx).copied().unwrap_or(NO_SLOT);
                assert_eq!(got, exp);
            }
        }
        // Drain completely and check empty state.
        while let Some(u) = want.pop() {
            tree.remove(&mut slots, u);
        }
        check_tree(&tree, &slots, &want);
        assert_eq!((tree.root, tree.first, tree.last), (NO_SLOT, NO_SLOT, NO_SLOT));
    }

    #[test]
    fn sweep_parallel_strips_exact_and_subquadratic() {
        // N horizontal strips interleaved across a common x-span force O(N) simultaneously
        // active edges in the sweep line; verify exact output for N = 600.
        let n = 600i32;
        let mut e = Edges::default();
        for i in 0..n {
            let (x0, x1, y0, y1) = (i, 10_000 - i, 4 * i, 4 * i + 2);
            e.push(x0, y0, x1, y0, 0, 1, -1);
            e.push(x1, y0, x1, y1, 0, 1, -1);
            e.push(x1, y1, x0, y1, 0, 1, -1);
            e.push(x0, y1, x0, y0, 0, 1, -1);
        }
        let hits = super::super::Found::new(e.len());
        let mut stats = Stats::default();
        let out = split::<100_000>(&e, &hits, &[], 1, &|w| w[0] > 0, &mut stats).unwrap().unwrap();
        assert_eq!(out.len(), (4 * n) as usize);
        assert_eq!(stats.merged, (4 * n) as u32);
        assert_eq!(stats.rays, Some(n as u32));
    }
}
