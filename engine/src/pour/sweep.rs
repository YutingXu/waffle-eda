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

struct Active {
    a: Point,
    b: Point,
    above: Vec<i32>,
    component: usize,
    filled: bool,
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
        if b == NONE {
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

struct Frontier {
    components: Components,
    merged: u32,
    vertices: u32,
    order: Vec<usize>,
    slots: Vec<Active>,
    free: Vec<usize>,
    insert: Vec<usize>,
    w: Vec<i32>,
    delta: Vec<i32>,
    changed: Vec<usize>,
    boundary: Vec<(u64, Point, Point, i32)>,
}
impl Frontier {
    fn new(k: usize) -> Self {
        Self {
            components: Components::default(),
            merged: 0,
            vertices: 0,
            order: vec![],
            slots: vec![],
            free: vec![],
            insert: vec![],
            w: vec![0; k],
            delta: vec![0; k],
            changed: vec![],
            boundary: vec![],
        }
    }
    fn vertex(&mut self, p: Point, outgoing: &mut [Start], inside: &dyn Fn(&[i32]) -> bool) -> bool {
        let Self { components, merged, vertices, order, slots, free, insert, w, delta, changed, boundary } = self;
        // Incident edges are neighbors at this event. A line continuing
        // through an endpoint without ending there is an unsplit T-junction.
        let start = order.partition_point(|&s| cross(slots[s].a, slots[s].b, p) > 0);
        let mut end = start;
        let mut component = NONE;
        while end < order.len() && slots[order[end]].b == p {
            let s = order[end];
            component = components.join(component, slots[s].component);
            free.push(s);
            end += 1;
        }
        if end < order.len() && cross(slots[order[end]].a, slots[order[end]].b, p) == 0 {
            return false;
        }

        // Walk out from the lower neighbor. Each group of coincident edges
        // changes the winding once; emit only a change in copper membership.
        outgoing.sort_unstable_by(|a, b| {
            0.cmp(&cross(p, a.other, b.other)).then_with(|| a.other.cmp(&b.other)).then_with(|| a.id.cmp(&b.id))
        });
        let mut lower = start.checked_sub(1).map(|i| order[i]);
        if let Some(s) = lower {
            w.copy_from_slice(&slots[s].above);
        } else {
            w.fill(0);
        }
        insert.clear();
        let mut filled = lower.map_or_else(|| inside(w), |s| slots[s].filled);
        for group in outgoing.chunk_by(|a, b| a.other == b.other) {
            let first = &group[0];
            let other = first.other;
            let mut tag = first.tag;
            for edge in group {
                let c = edge.class as usize;
                if delta[c] == 0 {
                    changed.push(c);
                }
                delta[c] += i32::from(edge.sign);
                if edge.tag != tag {
                    tag = -1;
                }
            }
            let mut live = false;
            for c in changed.drain(..) {
                live |= delta[c] != 0;
                w[c] += delta[c];
                delta[c] = 0;
            }
            if live {
                *merged += 1;
                if component == NONE {
                    component = components.new_label();
                }
                let left = inside(w);
                if left != filled {
                    let (a, b) = if left { (p, other) } else { (other, p) };
                    boundary.push((first.id, a, b, tag));
                }
                filled = left;
            }
            let s = free.pop().unwrap_or_else(|| {
                slots.push(Active { a: p, b: other, above: vec![0; w.len()], component: NONE, filled: false });
                slots.len() - 1
            });
            let line = &mut slots[s];
            line.a = p;
            line.b = other;
            line.above.copy_from_slice(w);
            line.filled = filled;
            line.component = if live { component } else { NONE };
            if lower.is_some_and(|prev| !slots[prev].below(&slots[s])) {
                return false;
            }
            lower = Some(s);
            insert.push(s);
        }
        if end < order.len() && lower.is_some_and(|s| !slots[s].below(&slots[order[end]])) {
            return false;
        }
        order.splice(start..end, insert.iter().copied());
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
        let mut out = Directed::default();
        for (_, a, b, tag) in boundary {
            out.x1.push(a.0.into());
            out.y1.push(a.1.into());
            out.x2.push(b.0.into());
            out.y2.push(b.1.into());
            out.t.push(tag);
        }
        out
    }
}

// Process original edges when their leftmost x first enters the sweep.
// A rounded vertex stays inside its source edge's integer bounding box, so
// all events in a slab are known before that slab is visited. A new crossing
// terminates the split before generating fragments for the rest of the board.
pub(super) fn split<const LIMIT: usize>(
    e: &Edges,
    hits: &super::Found,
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
    let mut sweep = Frontier::new(k);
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
                let hit = &hits.hits[(at >> 1) as usize];
                let projection = i64::from(hit.point.0 - start.0) * dx + i64::from(hit.point.1 - start.1) * dy;
                if projection > 0 && projection < length {
                    cuts.push((projection, at));
                }
                at = hit.next[(at & 1) as usize];
            }
            cuts.sort_unstable(); // original hit ID breaks ties in discovery order
            let mut prev = start;
            let mut rank = u64::from(owner) << 32;
            for next in cuts.iter().map(|&(_, j)| hits.hits[(j >> 1) as usize].point).chain(std::iter::once(end)) {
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
                return Ok(None);
            }
        }
    }
    Ok(Some(sweep.finish(count, stats)))
}

// Hot pixels already identify every vertex of a routed path. Attach each
// fragment once at its left endpoint; its right endpoint is visited when the
// frontier reaches that pixel. IDs retain the original path emission order.
const UNUSED: u32 = u32::MAX - 1;
pub(super) struct Fragment {
    to: u32,
    next: u32,
    tag: i32,
    class: u16,
    sign: i8,
    reverse: bool,
}
pub(super) struct Routes {
    pub points: Vec<Point>,
    head: Vec<u32>,
    arcs: Vec<Fragment>,
}
impl Routes {
    pub fn new(points: Vec<Point>, capacity: usize) -> Self {
        Self { head: vec![UNUSED; points.len()], points, arcs: Vec::with_capacity(capacity) }
    }
    pub fn len(&self) -> usize {
        self.arcs.len()
    }
    pub fn push(&mut self, start: u32, end: u32, class: u16, sign: i8, tag: i32) {
        let reverse = start > end;
        let (a, b) = if reverse { (end, start) } else { (start, end) };
        if self.head[b as usize] == UNUSED {
            self.head[b as usize] = u32::MAX;
        }
        let next = std::mem::replace(&mut self.head[a as usize], self.arcs.len() as u32);
        let next = if next == UNUSED { u32::MAX } else { next };
        self.arcs.push(Fragment { to: b, next, tag, class, sign, reverse });
    }
    pub fn boundary(&self, k: usize, inside: &dyn Fn(&[i32]) -> bool, stats: &mut Stats) -> Option<Directed> {
        let mut active = Frontier::new(k);
        let mut outgoing = Vec::new();
        for id in 0..self.points.len() {
            if self.head[id] == UNUSED {
                continue;
            }
            outgoing.clear();
            let mut j = self.head[id];
            while j != u32::MAX {
                let edge = &self.arcs[j as usize];
                outgoing.push(Start {
                    other: self.points[edge.to as usize],
                    id: u64::from(j),
                    tag: edge.tag,
                    class: edge.class,
                    sign: if edge.reverse { -edge.sign } else { edge.sign },
                });
                j = edge.next;
            }
            if !active.vertex(self.points[id], &mut outgoing, inside) {
                return None;
            }
        }
        Some(active.finish(self.len(), stats))
    }
    pub fn into_edges(self) -> Edges {
        // Only a further round (or the unresolved ray fallback) needs directed
        // source coordinates again. Restore them in discovery order.
        let mut e = Edges::with_capacity(self.len());
        for a in &self.arcs {
            e.push(0, 0, 0, 0, a.class, a.sign, a.tag);
        }
        for (id, mut j) in self.head.into_iter().enumerate() {
            while j < UNUSED {
                let i = j as usize;
                let edge = &self.arcs[i];
                let (a, b) = (self.points[id], self.points[edge.to as usize]);
                let (a, b) = if edge.reverse { (b, a) } else { (a, b) };
                (e.x1[i], e.y1[i], e.x2[i], e.y2[i]) = (a.0, a.1, b.0, b.1);
                j = edge.next;
            }
        }
        e
    }
}
