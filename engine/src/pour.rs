//! Polygon pour overlay for the integer geometry produced by `PourCore`.
//! Intersections use the reference rounding and tie order. A sweep certifies
//! each arrangement and emits its copper boundary in original edge order so
//! ring starts, arc tags, and anchor links agree with the JavaScript solver.
//! Coordinates outside the exact domain fall back to JavaScript.

mod sweep;

use std::collections::HashMap;
use std::hash::{BuildHasherDefault, Hasher};

/// Largest |coordinate| (the JS builds rings within 1.6e7; vertex keys need < 2^25).
pub const MAX_COORD: f64 = 16_777_216.0;
pub const MAX_EDGES: usize = 8_000_000;
// Bound total emitted fragments and live scratch independently. The legacy
// per-fragment budget was three 32-bit words; source coordinates live separately.
const SCRATCH_BYTES: usize = 512 << 20;
const MAX_FRAGMENTS: usize = SCRATCH_BYTES / (3 * std::mem::size_of::<u32>());
pub const MAX_CLASSES: usize = 4096;
/// Words of reassembled component records `assemble` takes: engine/bridge.js MAX_POUR_VALUES
/// (its `componentWords`), which polygon-pour.js checks before it reassembles.
pub const MAX_COMPONENT_WORDS: usize = 64 << 20;

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    Invalid,
    /// Valid, but outside what this port reproduces exactly (or out of memory).
    Fallback,
}

pub struct Shape<'a> {
    pub cls: u32,
    pub sign: f64,
    pub ring: &'a [i32],
    pub tags: Option<&'a [i32]>,
}

pub struct Task<'a> {
    pub shapes: Vec<Shape<'a>>,
    pub k: usize,
    pub has_board: bool,
    pub anchors: Vec<&'a [i32]>,
    pub remove_dead: bool,
    pub min_area: f64,
    pub min_size: f64,
    /// Remove Necks (mode 1) or Outlines Only (mode 2) on the copper before the island tests.
    pub morph: Option<Morph<'a>>,
    /// Which windings are copper: 0 the pour's (`pour_inside`), 1 and 2 the last overlay of Remove
    /// Necks and of Outlines Only (three classes: the copper, the grown or eroded rings, `keep`).
    pub inside: u32,
}

/// `task.morph` of the JS core (polygon-pour.js `shapeIslands`): the template `t` (a convex,
/// origin-symmetric, counter-clockwise polygon), its grown copy `u` (mode 1) and the rings that
/// are never removed (`keep`, counter-clockwise).
pub struct Morph<'a> {
    pub mode: u32,
    pub t: &'a [i32],
    pub u: &'a [i32],
    pub keep: Vec<&'a [i32]>,
}

#[derive(Default, Debug, Clone, PartialEq)]
pub struct Stats {
    pub passes: u32,
    pub unresolved: bool,
    pub edges: u32,
    pub merged: u32,
    /// Face cycles and components of the certified planar arrangement.
    pub faces: Option<u32>,
    pub rays: Option<u32>,
    pub face_fallback: bool,
    pub broken_rings: u32,
    pub dead_islands: u32,
    /// Where the ordinary split stopped (the vertex the sweep could not pass), when it did: a place
    /// to look for a crossing the snap round needs (polygon-pour.js stuckWitness).
    pub stuck: Option<(i32, i32)>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Ring {
    pub ring: Vec<i32>,
    pub tags: Vec<i32>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Island {
    pub ring: Ring,
    pub links: Vec<u32>,
    pub holes: Vec<Ring>,
}

// ---------------------------------------------------------------- helpers

/// A small multiplicative hasher for integer keys (no dependency, no DoS concern: the
/// keys are coordinates and indices, and the worst case is only slower).
#[derive(Default)]
struct Mix(u64);
impl Hasher for Mix {
    fn finish(&self) -> u64 { let h = self.0; h ^ (h >> 29) }
    fn write(&mut self, bytes: &[u8]) { for &b in bytes { self.write_u64(b as u64); } }
    fn write_u64(&mut self, v: u64) { self.0 = (self.0.rotate_left(5) ^ v).wrapping_mul(0x9e37_79b9_7f4a_7c15); }
    fn write_i64(&mut self, v: i64) { self.write_u64(v as u64); }
    fn write_u32(&mut self, v: u32) { self.write_u64(v as u64); }
}
type Map<K, V> = HashMap<K, V, BuildHasherDefault<Mix>>;

#[inline]
fn orient(ax: f64, ay: f64, bx: f64, by: f64, cx: f64, cy: f64) -> f64 {
    (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
}

fn strictly_on(ax: f64, ay: f64, bx: f64, by: f64, px: f64, py: f64) -> bool {
    if (px == ax && py == ay) || (px == bx && py == by) {
        return false;
    }
    (px - ax) * (bx - ax) + (py - ay) * (by - ay) > 0.0 && (px - bx) * (ax - bx) + (py - by) * (ay - by) > 0.0
}

/// JS `Math.round`: the nearest integer, ties toward +infinity.
#[inline]
fn js_round(x: f64) -> f64 {
    let f = x.floor();
    if x - f >= 0.5 { f + 1.0 } else { f }
}

/// JS `Math.max` / `Math.min` of two numbers (NaN wins, -0 < +0).
#[inline]
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() { f64::NAN } else if a == b { if a.is_sign_negative() { b } else { a } } else if a > b { a } else { b }
}
#[inline]
fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() { f64::NAN } else if a == b { if a.is_sign_negative() { a } else { b } } else if a < b { a } else { b }
}

/// JS ToInt32 (Int32Array stores).
#[inline]
fn to_i32(v: f64) -> i32 {
    if !v.is_finite() { return 0; }
    let t = v.trunc();
    (t.rem_euclid(4_294_967_296.0) as u32) as i32
}

// ---------------------------------------------------------------- vector lanes
//
// The intersection grid tests four candidate boxes per step using exact i32
// lanes. Surviving pairs run the scalar intersection test in discovery order.
//
// `lanes` is core::arch::wasm32 simd128 in the SIMD build of the module (scripts/build-engine.py
// builds an MVP module and a simd128 one; engine/bridge.js picks one at run time) and a
// plain-Rust model of the same lanes elsewhere, so `cargo test` checks the blocked loops against
// the scalar ones on the host. The MVP module runs the scalar loops only.

/// Whether `solve` uses the blocked loops: only where they are vector instructions.
pub const BLOCKED: bool = cfg!(all(target_arch = "wasm32", target_feature = "simd128"));

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
mod lanes {
    use core::arch::wasm32::*;

    type Q = [i32; 4];
    #[inline(always)]
    fn load(a: &Q) -> v128 {
        // SAFETY: a is four i32 (16 bytes); v128_load is unaligned.
        unsafe { v128_load(a.as_ptr() as *const v128) }
    }

    /// Bit l set when box l (lo_x[l]..hi_x[l] by lo_y[l]..hi_y[l]) overlaps box b (closed).
    #[inline(always)]
    pub fn overlap4(lo_x: &Q, hi_x: &Q, lo_y: &Q, hi_y: &Q, b: [i32; 4]) -> u32 {
        let out = v128_or(v128_or(i32x4_lt(load(hi_x), i32x4_splat(b[0])), i32x4_gt(load(lo_x), i32x4_splat(b[1]))),
            v128_or(i32x4_lt(load(hi_y), i32x4_splat(b[2])), i32x4_gt(load(lo_y), i32x4_splat(b[3]))));
        (!i32x4_bitmask(out)) as u32 & 15
    }


}

/// The same lanes in plain Rust (the host's `cargo test` runs the blocked loops with these).
#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
mod lanes {
    type Q = [i32; 4];
    pub fn overlap4(lo_x: &Q, hi_x: &Q, lo_y: &Q, hi_y: &Q, b: [i32; 4]) -> u32 {
        (0..4).filter(|&l| !(hi_x[l] < b[0] || lo_x[l] > b[1] || hi_y[l] < b[2] || lo_y[l] > b[3])).fold(0, |m, l| m | 1 << l)
    }

}

// ---------------------------------------------------------------- edge list

// All stored endpoints are input grid points or rounded crossings. Keep these
// columns integral and widen before geometry arithmetic. Separate columns need
// 23 bytes per edge: four coordinates, a class, a winding sign and an arc tag.
#[derive(Default)]
struct Edges {
    x1: Vec<i32>,
    y1: Vec<i32>,
    x2: Vec<i32>,
    y2: Vec<i32>,
    c: Vec<u16>,
    s: Vec<i8>,
    t: Vec<i32>,
}

impl Edges {
    fn len(&self) -> usize { self.x1.len() }

    fn with_capacity(n: usize) -> Self {
        Self {
            x1: Vec::with_capacity(n), y1: Vec::with_capacity(n),
            x2: Vec::with_capacity(n), y2: Vec::with_capacity(n),
            c: Vec::with_capacity(n), s: Vec::with_capacity(n), t: Vec::with_capacity(n),
        }
    }

    #[inline]
    fn coords(&self, i: usize) -> (f64, f64, f64, f64) {
        (self.x1[i] as f64, self.y1[i] as f64, self.x2[i] as f64, self.y2[i] as f64)
    }

    #[allow(clippy::too_many_arguments)]
    fn push(&mut self, ax: i32, ay: i32, bx: i32, by: i32, c: u16, s: i8, t: i32) {
        self.x1.push(ax); self.y1.push(ay); self.x2.push(bx); self.y2.push(by); self.c.push(c); self.s.push(s); self.t.push(t);
    }
}

fn edge_list(shapes: &[Shape]) -> Edges {
    let mut e = Edges::with_capacity(shapes.iter().map(|s| s.ring.len() / 2).sum());
    for sh in shapes {
        let n = sh.ring.len() >> 1;
        if n < 3 { continue; }
        for i in 0..n {
            let j = if i + 1 == n { 0 } else { i + 1 };
            let (ax, ay, bx, by) = (sh.ring[2 * i], sh.ring[2 * i + 1], sh.ring[2 * j], sh.ring[2 * j + 1]);
            if ax == bx && ay == by { continue; }
            e.push(ax, ay, bx, by, sh.cls as u16, sh.sign as i8, sh.tags.map_or(-1, |t| t[i]));
        }
    }
    e
}

// ---------------------------------------------------------------- intersections

// Crossing counts are unknown up front. Fixed-size pages avoid retaining
// both the old and new allocation every time a large intersection list grows.
#[derive(Default)]
struct HitPages<T> { pages: Vec<Vec<T>>, len: usize }

impl<T> HitPages<T> {
    const SHIFT: u32 = 12;
    const SIZE: usize = 1 << Self::SHIFT;
    fn push(&mut self, value: T) {
        if self.len % Self::SIZE == 0 {
            self.pages.push(if self.len == 0 { Vec::new() } else { Vec::with_capacity(Self::SIZE) });
        }
        self.pages.last_mut().unwrap().push(value);
        self.len += 1;
    }
    fn iter(&self) -> impl Iterator<Item=&T> { self.pages.iter().flatten() }
}
impl<T> std::ops::Index<usize> for HitPages<T> {
    type Output = T;
    fn index(&self, i: usize) -> &T { &self.pages[i >> Self::SHIFT][i % Self::SIZE] }
}

// Snap rounding needs only the hot pixels. Keep links into the two incident
// cut lists only while the original split is still a possible solution.
struct Found {
    points: HitPages<sweep::Point>,
    head: Vec<u32>,
    links: HitPages<[u32; 2]>,
}
impl Found {
    // The second link is never traversed at a T-junction. Mark those hits
    // so a later snap pass can keep just the new crossing pixels in place.
    const ENDPOINT: u32 = u32::MAX - 1;
    fn new(n: usize) -> Self { Self { points: HitPages::default(), head: vec![u32::MAX; n], links: HitPages::default() } }
    fn add(&mut self, i: usize, j: Option<usize>, x: f64, y: f64) {
        if !self.head.is_empty() {
            let id = 2 * self.points.len as u32;
            let a = std::mem::replace(&mut self.head[i], id);
            let b = j.map_or(Self::ENDPOINT, |j| std::mem::replace(&mut self.head[j], id + 1));
            self.links.push([a, b]);
        }
        self.points.push((x as i32, y as i32));
    }
    fn keep_pixels(&mut self) {
        drop(std::mem::take(&mut self.head));
        if self.links.len != 0 {
            let links = std::mem::take(&mut self.links);
            let mut kept = 0;
            const PAGE: usize = HitPages::<sweep::Point>::SIZE;
            for (i, next) in links.pages.into_iter().flatten().enumerate() {
                if next[1] == Self::ENDPOINT { continue; }
                if i != kept { self.points.pages[kept / PAGE][kept % PAGE] = self.points[i]; }
                kept += 1;
            }
            self.points.len = kept;
            self.points.pages.truncate(kept.div_ceil(PAGE));
            if kept % PAGE != 0 { self.points.pages.last_mut().unwrap().truncate(kept % PAGE); }
        }
    }
}

// Only occupied parent tiles own child-cell counters. Both intersection
// discovery and snapped-edge routing address the same integer cells as before.
struct CellPages { parents: Vec<u32>, wide: usize, xbits: u32, ybits: u32, len: usize }
impl CellPages {
    fn new(cols: usize, rows: usize) -> Result<Self, Error> {
        if cols.checked_mul(rows).is_none_or(|n| n > 64 << 20) { return Err(Error::Fallback); }
        let (w, h) = (cols.min(8).next_power_of_two(), rows.min(8).next_power_of_two());
        let wide = cols.div_ceil(w);
        Ok(Self { parents: try_filled(wide * rows.div_ceil(h), 0)?, wide, xbits: w.ilog2(), ybits: h.ilog2(), len: 0 })
    }
    #[inline]
    fn address(&self, x: usize, y: usize) -> (usize, usize) {
        let base = (y >> self.ybits) * self.wide + (x >> self.xbits);
        let offset = ((y & ((1 << self.ybits) - 1)) << self.xbits) | (x & ((1 << self.xbits) - 1));
        (base, offset)
    }
    fn insert(&mut self, x: usize, y: usize) -> usize {
        let (p, offset) = self.address(x, y);
        if self.parents[p] == 0 {
            self.parents[p] = (self.len + 1) as u32;
            self.len += 1 << (self.xbits + self.ybits);
        }
        self.parents[p] as usize - 1 + offset
    }
    fn get(&self, x: usize, y: usize) -> Option<usize> {
        let (p, offset) = self.address(x, y);
        let base = self.parents[p];
        (base != 0).then(|| base as usize - 1 + offset)
    }
    fn allocated(&self) -> impl Iterator<Item=(usize, usize, usize)> + '_ {
        self.parents.iter().enumerate().filter(|(_, base)| **base != 0).flat_map(move |(p, &base)| {
            let x = (p % self.wide) << self.xbits;
            let y = (p / self.wide) << self.ybits;
            (0..1 << (self.xbits + self.ybits)).map(move |offset|
                (base as usize - 1 + offset, x + (offset & ((1 << self.xbits) - 1)), y + (offset >> self.xbits)))
        })
    }
}

/// The grid cells edge (ex1, ey1)-(ex2, ey2) passes through, in the JS order (`intersections`).
#[inline(always)]
fn supercover(ex1: f64, ey1: f64, ex2: f64, ey2: f64, (min_x, min_y, cs): (f64, f64, f64), f: &mut impl FnMut(usize, usize)) {
    let (lx, hx) = if ex1 < ex2 { (ex1, ex2) } else { (ex2, ex1) };
    let (ly, hy) = if ey1 < ey2 { (ey1, ey2) } else { (ey2, ey1) };
    let c0 = ((lx - min_x) / cs).floor() as i64;
    let c1 = ((hx - min_x) / cs).floor() as i64;
    let r0 = ((ly - min_y) / cs).floor() as i64;
    let r1 = ((hy - min_y) / cs).floor() as i64;
    if c0 == c1 || r0 == r1 {
        for r in r0..=r1 { for c in c0..=c1 { f(c as usize, r as usize); } }
        return;
    }
    let slope = (ey2 - ey1) / (ex2 - ex1);
    for c in c0..=c1 {
        let xa = js_max(lx, min_x + c as f64 * cs);
        let xb = js_min(hx, min_x + (c + 1) as f64 * cs);
        let ya = ey1 + (xa - ex1) * slope;
        let yb = ey1 + (xb - ex1) * slope;
        let lo = if ya < yb { ya } else { yb };
        let hi = if ya < yb { yb } else { ya };
        let ra = r0.max(((lo - 1.0 - min_y) / cs).floor() as i64);
        let rb = r1.min(((hi + 1.0 - min_y) / cs).floor() as i64);
        for r in ra..=rb { f(c as usize, r as usize); }
    }
}

/// The uniform grid of `intersections`: each cell's items (edge indices, in edge order) and each
/// edge's cells (in supercover order). A boxed grid (the blocked candidate loop) pads each cell
/// to a multiple of four items and keeps the items' bounding boxes, in item order; padding
/// boxes are empty, so they never overlap anything.
struct Grid { start: Vec<u32>, items: Vec<u32>, edge_start: Vec<usize>, edge_cells: Vec<u32>, boxes: [Vec<i32>; 4], sub_of: Vec<i32>, subs: Vec<Sub> }

/// The grid of a crowded cell (JS `visitSub`): k by k cells of side s from (x0, y0).
struct Sub { x0: f64, y0: f64, s: f64, k: i64, start: Vec<u32>, items: Vec<u32> }

/// The sub-cells edge (x1, y1)-(x2, y2) crosses, clamped to the sub-grid (a superset), in the JS order.
#[inline(always)]
fn visit_sub(x1: f64, y1: f64, x2: f64, y2: f64, g: &Sub, f: &mut impl FnMut(usize)) {
    let (lx, hx) = if x1 < x2 { (x1, x2) } else { (x2, x1) };
    let (ly, hy) = if y1 < y2 { (y1, y2) } else { (y2, y1) };
    let k = g.k;
    let cl = |v: f64| -> i64 { let c = v.floor() as i64; c.clamp(0, k - 1) };
    let (c0, c1, r0, r1) = (cl((lx - g.x0) / g.s), cl((hx - g.x0) / g.s), cl((ly - g.y0) / g.s), cl((hy - g.y0) / g.s));
    if c0 == c1 || r0 == r1 {
        for r in r0..=r1 { for c in c0..=c1 { f((r * k + c) as usize); } }
        return;
    }
    let slope = (y2 - y1) / (x2 - x1);
    for c in c0..=c1 {
        let xa = js_min(hx, js_max(lx, g.x0 + c as f64 * g.s));
        let xb = js_max(lx, js_min(hx, g.x0 + (c + 1) as f64 * g.s));
        let ya = y1 + (xa - x1) * slope;
        let yb = y1 + (xb - x1) * slope;
        let ra = cl(((if ya < yb { ya } else { yb }) - 1.0 - g.y0) / g.s);
        let rb = cl(((if ya < yb { yb } else { ya }) + 1.0 - g.y0) / g.s);
        for r in ra..=rb { f((r * k + c) as usize); }
    }
}

/// Most grid entries (cell visits, or padded items) one arrangement may hold: 1 GiB of u32.
const GRID_ITEMS: usize = 256 << 20;

/// `n` copies of `v`, or Fallback when the allocation fails (wasm32 aborts on an infallible one).
fn try_filled<T: Clone>(n: usize, v: T) -> Result<Vec<T>, Error> {
    let mut out = Vec::new();
    out.try_reserve_exact(n).map_err(|_| Error::Fallback)?;
    out.resize(n, v);
    Ok(out)
}

/// `cap` bounds the cell visits and padded items. Every table sized by them is allocated
/// fallibly and the visit list grows only up to `cap`, so an oversized arrangement falls
/// back instead of aborting the module.
fn grid(e: &Edges, want_boxes: bool, cap: usize) -> Result<Grid, Error> {
    let (x1, y1, x2, y2) = (&e.x1, &e.y1, &e.x2, &e.y2);
    let n = x1.len();
    let (mut min_x, mut min_y, mut max_x, mut max_y) = (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
    for i in 0..n {
        let (a, c, b, d) = e.coords(i);
        if a < min_x { min_x = a; } if b < min_x { min_x = b; } if a > max_x { max_x = a; } if b > max_x { max_x = b; }
        if c < min_y { min_y = c; } if d < min_y { min_y = d; } if c > max_y { max_y = c; } if d > max_y { max_y = d; }
    }
    let w = max_x - min_x + 1.0;
    let h = max_y - min_y + 1.0;
    let lo = js_max(w / 2048.0, h / 2048.0);
    let mut cs = js_max(1.0, (w * h / n as f64).sqrt() * 1.5);
    cs = js_max(js_max(cs, w / 2048.0), h / 2048.0);
    // Smaller cells where edges crowd a few (JS `intersections`): the candidate loop costs the
    // sum of the cells' item counts squared.
    let limit = 48.0 * n as f64 + 1048576.0;
    let (mut cells, mut start, mut work);
    let mut edge_start = try_filled(n + 1, 0usize)?;
    let mut edge_cells: Vec<u32> = Vec::new();
    edge_cells.try_reserve_exact(n.min(cap)).map_err(|_| Error::Fallback)?;
    loop {
        let cols = (w / cs).floor() as usize + 1;
        let rows = (h / cs).floor() as usize + 1;
        cells = CellPages::new(cols, rows)?;
        start = Vec::<u32>::new();
        edge_cells.clear();
        let grid = (min_x, min_y, cs);
        let mut over = false;
        for i in 0..n {
            supercover(x1[i] as f64, y1[i] as f64, x2[i] as f64, y2[i] as f64, grid, &mut |x, y| {
                if over { return; }
                let len = edge_cells.len();
                // Grow by doubling, clamped to cap, so capacity never exceeds cap entries.
                if len == edge_cells.capacity()
                    && (len >= cap || edge_cells.try_reserve_exact(len.max(1024).min(cap - len)).is_err()) {
                    over = true;
                    return;
                }
                let c = cells.insert(x, y);
                if c >= start.len() {
                    if start.try_reserve_exact(cells.len - start.len()).is_err() { over = true; return; }
                    start.resize(cells.len, 0);
                }
                start[c] += 1;
                edge_cells.push(c as u32);
            });
            if over { return Err(Error::Fallback); }
            edge_start[i + 1] = edge_cells.len();
        }
        work = 0.0f64;
        for &count in &start { let v = f64::from(count); work += v * v; }
        if work <= limit || cs <= lo { break; }
        cs = js_max(lo, cs / 4.0);
    }
    let dense = work > limit;
    // Fill from the end so each cell stays in source order using its own
    // counter. SIMD cells leave their padding after the real entries.
    let boxed = want_boxes && !dense && edge_cells.len() + 3 * cells.len <= cap;
    let mut total = 0u32;
    for end in &mut start {
        let count = *end;
        *end = total + count;
        total += if boxed { count.next_multiple_of(4) } else { count };
    }
    start.try_reserve_exact(1).map_err(|_| Error::Fallback)?;
    start.push(total);
    let total = total as usize;
    let mut items = try_filled(total, 0u32)?;
    let mut boxes: [Vec<i32>; 4] = Default::default();
    if boxed {
        boxes = [try_filled(total, i32::MAX)?, try_filled(total, i32::MIN)?, try_filled(total, i32::MAX)?, try_filled(total, i32::MIN)?];
    }
    for i in (0..n).rev() {
        for &cell in &edge_cells[edge_start[i]..edge_start[i + 1]] {
            start[cell as usize] -= 1;
            let q = start[cell as usize] as usize;
            items[q] = i as u32;
            if boxed {
                boxes[0][q] = x1[i].min(x2[i]); boxes[1][q] = x1[i].max(x2[i]);
                boxes[2][q] = y1[i].min(y2[i]); boxes[3][q] = y1[i].max(y2[i]);
            }
        }
    }
    // Each cell of m > 256 items gets ceil(sqrt(m/4)) (at most 256) sub-cells a side.
    let mut sub_of = try_filled(if dense { cells.len } else { 0 }, -1i32)?;
    let mut subs: Vec<Sub> = Vec::new();
    for (cell, col, row) in cells.allocated().take(sub_of.len()) {
        let (a, b) = (start[cell] as usize, start[cell + 1] as usize);
        let m = b - a;
        if m <= 256 { continue; }
        let k = ((m as f64 / 4.0).sqrt().ceil() as i64).min(256);
        let kk = (k * k) as usize;
        let mut g = Sub { x0: min_x + col as f64 * cs, y0: min_y + row as f64 * cs, s: cs / k as f64, k, start: Vec::new(), items: Vec::new() };
        let mut st = try_filled(kk + 1, 0u32)?;
        for q in a..b { let j = items[q] as usize; visit_sub(x1[j] as f64, y1[j] as f64, x2[j] as f64, y2[j] as f64, &g, &mut |c| { st[c + 1] += 1; }); }
        for c in 0..kk { st[c + 1] += st[c]; }
        g.start = st;
        let mut items_s = try_filled(g.start[kk] as usize, 0u32)?;
        let mut f: Vec<u32> = g.start[..kk].to_vec();
        for q in a..b { let j = items[q]; let ju = j as usize; visit_sub(x1[ju] as f64, y1[ju] as f64, x2[ju] as f64, y2[ju] as f64, &g, &mut |c| { items_s[f[c] as usize] = j; f[c] += 1; }); }
        g.items = items_s;
        sub_of[cell] = subs.len() as i32;
        subs.push(g);
    }
    Ok(Grid { start, items, edge_start, edge_cells, boxes, sub_of, subs })
}

/// Edge i against edge j once their boxes overlap: the crossing or touching points.
#[inline(always)]
fn pair(e: &Edges, found: &mut Found, i: usize, j: usize) {
    let (ax, ay, bx, by) = e.coords(i);
    let (cx, cy, dx, dy) = e.coords(j);
    let d1 = orient(ax, ay, bx, by, cx, cy);
    let d2 = orient(ax, ay, bx, by, dx, dy);
    if (d1 > 0.0 && d2 > 0.0) || (d1 < 0.0 && d2 < 0.0) { return; }
    let d3 = orient(cx, cy, dx, dy, ax, ay);
    let d4 = orient(cx, cy, dx, dy, bx, by);
    if (d3 > 0.0 && d4 > 0.0) || (d3 < 0.0 && d4 < 0.0) { return; }
    if d1 != 0.0 && d2 != 0.0 && d3 != 0.0 && d4 != 0.0 {
        let t = d3 / (d3 - d4);
        let px = js_round(ax + t * (bx - ax));
        let py = js_round(ay + t * (by - ay));
        if !found.head.is_empty() || ![(ax, ay), (bx, by), (cx, cy), (dx, dy)].contains(&(px, py)) {
            found.add(i, Some(j), px, py);
        }
        return;
    }
    if found.head.is_empty() { return; } // Endpoints are already hot pixels.
    if d1 == 0.0 && strictly_on(ax, ay, bx, by, cx, cy) { found.add(i, None, cx, cy); }
    if d2 == 0.0 && strictly_on(ax, ay, bx, by, dx, dy) { found.add(i, None, dx, dy); }
    if d3 == 0.0 && strictly_on(cx, cy, dx, dy, ax, ay) { found.add(j, None, ax, ay); }
    if d4 == 0.0 && strictly_on(cx, cy, dx, dy, bx, by) { found.add(j, None, bx, by); }
}

/// The candidate pairs of the dirty edges, cell by cell, each pair once (the JS loop).
fn candidates(e: &Edges, g: &Grid, found: &mut Found) {
    let (x1, y1, x2, y2) = (&e.x1, &e.y1, &e.x2, &e.y2);
    let mut mark = vec![u32::MAX; x1.len()];
    for i in 0..x1.len() {
        let (ax, ay, bx, by) = (x1[i], y1[i], x2[i], y2[i]);
        let (alx, ahx) = if ax < bx { (ax, bx) } else { (bx, ax) };
        let (aly, ahy) = if ay < by { (ay, by) } else { (by, ay) };
        let mut test = |j: usize| {
            if mark[j] == i as u32 { return; }
            mark[j] = i as u32;
            let (cx, cy, dx, dy) = (x1[j], y1[j], x2[j], y2[j]);
            if (if cx < dx { dx } else { cx }) < alx || (if cx < dx { cx } else { dx }) > ahx
                || (if cy < dy { dy } else { cy }) < aly || (if cy < dy { cy } else { dy }) > ahy { return; }
            pair(e, found, i, j);
        };
        let mut visit = |list:&[u32]| {
            // Each bucket is in original edge order. Only the unvisited suffix
            // can contain a new pair.
            let after = list.partition_point(|&j| j <= i as u32);
            for &j in &list[after..] { test(j as usize); }
        };
        for k in g.edge_start[i]..g.edge_start[i + 1] {
            let cell = g.edge_cells[k] as usize;
            let sb = if g.subs.is_empty() { -1 } else { g.sub_of[cell] };
            if sb < 0 {
                visit(&g.items[g.start[cell] as usize..g.start[cell+1] as usize]);
            } else {
                let sg = &g.subs[sb as usize];
                visit_sub(ax as f64, ay as f64, bx as f64, by as f64, sg, &mut |c| { visit(&sg.items[sg.start[c] as usize..sg.start[c+1] as usize]); });
            }
        }
    }
}

/// `candidates` over a boxed grid, four boxes per step. A pair whose boxes miss is skipped
/// before it is marked: it would miss in every cell, so the pairs tested, and their order, are
/// the scalar loop's.
fn candidates_boxed<'a>(e: &Edges, g: &'a Grid, found: &mut Found) {
    let (x1, y1, x2, y2) = (&e.x1, &e.y1, &e.x2, &e.y2);
    let mut mark = vec![u32::MAX; x1.len()];
    let [lo_x, hi_x, lo_y, hi_y] = &g.boxes;
    for i in 0..x1.len() {
        let (ax, ay, bx, by) = (x1[i], y1[i], x2[i], y2[i]);
        let (alx, ahx) = if ax < bx { (ax, bx) } else { (bx, ax) };
        let (aly, ahy) = if ay < by { (ay, by) } else { (by, ay) };
        let b = [alx, ahx, aly, ahy];
        for k in g.edge_start[i]..g.edge_start[i + 1] {
            let cell = g.edge_cells[k] as usize;
            // Padded: the cell's range is a multiple of four.
            let cell = g.start[cell] as usize..g.start[cell + 1] as usize;
            let quads = |v: &'a [i32]| v[cell.clone()].as_chunks::<4>().0;
            let items = &g.items[cell.clone()];
            let boxes = quads(lo_x).iter().zip(quads(hi_x)).zip(quads(lo_y)).zip(quads(hi_y));
            for (s, (((lx, hx), ly), hy)) in boxes.enumerate() {
                let mut hits = lanes::overlap4(lx, hx, ly, hy, b);
                while hits != 0 {
                    let j = items[4 * s + hits.trailing_zeros() as usize] as usize;
                    hits &= hits - 1;
                    if j <= i || mark[j] == i as u32 { continue; }
                    mark[j] = i as u32;
                    pair(e, found, i, j);
                }
            }
        }
    }
}

fn intersections(e: &Edges, blocked: bool, cuts: bool) -> Result<Found, Error> {
    let n = e.len();
    let mut found = Found::new(if cuts { n } else { 0 });
    if n < 2 { return Ok(found); }
    let g = grid(e, blocked, GRID_ITEMS)?;
    if g.boxes[0].is_empty() { candidates(e, &g, &mut found); } else { candidates_boxed(e, &g, &mut found); }
    Ok(found)
}

/// For one snap-rounding pass, route each edge through every half-open hot pixel
/// it intersects, in projection order. Endpoints and rounded intersections define the pixels.
struct HotPixels {
    points: Vec<sweep::Point>,
    starts: Vec<u32>,
    ids: Vec<u32>,
    cells: CellPages,
    low: sweep::Point,
    shift: u32,
}

fn hot_pixels(e: &Edges, found: &Found) -> Result<HotPixels, Error> {
    let n = e.len();
    // Ring edges run consecutively. Their shared endpoint needs one entry in
    // the spatial sort. The same check works on open or reordered fragments.
    let extra_end = |i: usize| i + 1 == n || (e.x2[i], e.y2[i]) != (e.x1[i + 1], e.y1[i + 1]);
    let mut count = n + found.points.len;
    let mut low = (i32::MAX, i32::MAX);
    let mut high = (i32::MIN, i32::MIN);
    for i in 0..n {
        low.0 = low.0.min(e.x1[i]).min(e.x2[i]);
        low.1 = low.1.min(e.y1[i]).min(e.y2[i]);
        high.0 = high.0.max(e.x1[i]).max(e.x2[i]);
        high.1 = high.1.max(e.y1[i]).max(e.y2[i]);
        count += usize::from(extra_end(i));
    }
    if n == 0 { low = (0, 0); high = low; }
    let (width, height) = ((high.0 - low.0 + 1) as usize, (high.1 - low.1 + 1) as usize);
    // Target roughly one hot pixel per bucket. Round the cell size down when
    // the finer index fits in 64 MiB, so short edges examine fewer unrelated
    // pixels in dense clearances. Cell size only affects the search.
    let side = (width as f64 * height as f64 / count.max(1) as f64).sqrt().ceil() as usize;
    let mut shift = side.max(1).next_power_of_two().ilog2();
    if shift > 0 {
        let finer = 1 << (shift - 1);
        if width.div_ceil(finer).saturating_mul(height.div_ceil(finer)) <= 16 << 20 {
            shift -= 1;
        }
    }
    let points = || {
        (0..n)
            .map(|i| (e.x1[i], e.y1[i]))
            .chain((0..n).filter(|&i| extra_end(i)).map(|i| (e.x2[i], e.y2[i])))
            .chain(found.points.iter().copied())
    };
    // Number hot pixels in sweep order once. IDs sort by (x,y) and all
    // fragments share them. The cell index below stores only these IDs.
    let xshift = ((width - 1) / count.max(1024)).checked_ilog2().map_or(0, |v| v + 1);
    let xbin = |x: i32| ((x - low.0) as usize) >> xshift;
    let mut buckets = vec![0u32; xbin(high.0) + 2];
    for (x, _) in points() {
        buckets[xbin(x)] += 1;
    }
    let mut total = 0;
    for c in &mut buckets {
        total += *c;
        *c = total;
    }
    let mut pixels = vec![(0, 0); count];
    for p in points() {
        let at = &mut buckets[xbin(p.0)];
        *at -= 1;
        pixels[*at as usize] = p;
    }
    for b in buckets.windows(2) {
        pixels[b[0] as usize..b[1] as usize].sort_unstable();
    }
    drop(buckets);
    pixels.dedup();
    // Board extents include empty space. Refine an occupied region until its
    // lookup cells hold a few distinct hot pixels on average, or the grid
    // reaches one coordinate unit or its existing spatial admission limit.
    let (cells, mut starts) = loop {
        let size = 1 << shift;
        let mut cells = CellPages::new(width.div_ceil(size), height.div_ceil(size))?;
        let mut starts = Vec::new();
        let mut occupied = 0;
        for &(x, y) in &pixels {
            let c = cells.insert(((x - low.0) >> shift) as usize, ((y - low.1) >> shift) as usize);
            if c >= starts.len() { starts.resize(cells.len, 0u32); }
            if starts[c] == 0 { occupied += 1; }
            starts[c] += 1;
        }
        if shift == 0 || pixels.len() <= 4 * occupied ||
            width.div_ceil(size / 2).saturating_mul(height.div_ceil(size / 2)) > 64 << 20 {
            starts.push(0);
            break (cells, starts);
        }
        shift -= 1;
    };
    let mut total = 0;
    for c in &mut starts {
        total += *c;
        *c = total;
    }
    let mut ids = vec![0u32; pixels.len()];
    for (id, &(x, y)) in pixels.iter().enumerate().rev() {
        let cell = cells.get(((x - low.0) >> shift) as usize, ((y - low.1) >> shift) as usize).unwrap();
        let at = &mut starts[cell];
        *at -= 1;
        ids[*at as usize] = id as u32;
    }
    Ok(HotPixels { points: pixels, starts, ids, cells, low, shift })
}

impl HotPixels {
    // Emit consecutive pieces in original path order, even for descending
    // edges. The caller chooses how long to retain them.
    fn route(&self, e: &Edges, i: usize, path: &mut Vec<u32>, mut emit: impl FnMut(u32, u32)) -> usize {
        let Self { ref points, ref starts, ref ids, ref cells, low, shift } = *self;
        let cell_size = 1i32 << shift;
        let (ax, ay, bx, by) = (e.x1[i], e.y1[i], e.x2[i], e.y2[i]);
        let (vx, vy) = (i64::from(bx - ax), i64::from(by - ay));
        let (lx, hx, ly, hy) = (ax.min(bx), ax.max(bx), ay.min(by), ay.max(by));
        let reach = vx.abs() + vy.abs();
        let row = |y: i32| ((y.clamp(ly, hy) - low.1) >> shift) as usize;
        path.clear();
        let reverse = (ax, ay) > (bx, by);
        let downhill = (ax < bx && ay > by) || (ax > bx && ay < by);
        let (mut a, mut b) = (u32::MAX, u32::MAX);
        for col in ((lx - low.0) >> shift)..=((hx - low.0) >> shift) {
            let (mut r0, mut r1) = (row(ly), row(hy));
            if vx != 0 && r0 != r1 {
                let x = low.0 + col * cell_size;
                let slope = vy as f64 / vx as f64;
                let ya = (f64::from((x - 1).max(lx) - ax) * slope) + f64::from(ay);
                let yb = (f64::from((x + cell_size).min(hx) - ax) * slope) + f64::from(ay);
                r0 = row(ya.min(yb).floor() as i32 - 1);
                r1 = row(ya.max(yb).ceil() as i32 + 1);
            }
            for offset in 0..=r1 - r0 {
                let row = if downhill { r1 - offset } else { r0 + offset };
                let Some(cell) = cells.get(col as usize, row) else { continue; };
                let first = path.len();
                for &id in &ids[starts[cell] as usize..starts[cell + 1] as usize] {
                    let (x, y) = points[id as usize];
                    if x < lx || x > hx || y < ly || y > hy {
                        continue;
                    }
                    if (x, y) == (ax, ay) {
                        a = id;
                        continue;
                    }
                    if (x, y) == (bx, by) {
                        b = id;
                        continue;
                    }
                    // Over a unit square, twice the signed distance numerator
                    // ranges from d-reach to d+reach. A corner-only contact
                    // belongs to the pixel whose lower-left corner it is.
                    let d = 2 * (vx * i64::from(y - ay) - vy * i64::from(x - ax));
                    if d.abs() < reach || (d == vx - vy && x > lx && y > ly) {
                        path.push(id);
                    }
                }
                // The segment crosses rows monotonically. In a descending
                // row, pixels at the same x are traversed in decreasing y.
                if downhill {
                    for run in
                        path[first..].chunk_by_mut(|a, b| points[*a as usize].0 == points[*b as usize].0)
                    {
                        run.reverse();
                    }
                }
            }
        }
        if reverse { path.reverse(); }
        let mut prev = a;
        for &next in path.iter().chain(std::iter::once(&b)) {
            emit(prev, next);
            prev = next;
        }
        path.len() + 1
    }

    // A further round needs the signed edges again in source order. This is
    // the only path that materializes every routed fragment at once.
    fn edges<const LIMIT: usize>(&self, source: &Edges) -> Result<Edges, Error> {
        let mut e = Edges::with_capacity(source.len().min(LIMIT));
        let mut path = Vec::new();
        for i in 0..source.len() {
            let before = e.len();
            let added = self.route(source, i, &mut path, |a, b| {
                if e.len() < LIMIT {
                    let (a, b) = (self.points[a as usize], self.points[b as usize]);
                    e.push(a.0, a.1, b.0, b.1, source.c[i], source.s[i], source.t[i]);
                }
            });
            if added > LIMIT - before { return Err(Error::Fallback); }
        }
        Ok(e)
    }
}

// ---------------------------------------------------------------- merge

// Only needed when four snap rounds leave a crossing. The ray classifier
// needs signed segments, without a separate table of vertex IDs.
struct Merged {
    x1: Vec<i32>,
    y1: Vec<i32>,
    x2: Vec<i32>,
    y2: Vec<i32>,
    t: Vec<i32>,
    d: Vec<i32>,
    k: usize,
}
fn merge(e: &Edges, k: usize) -> Merged {
    let mut map = Map::default();
    let mut rows = Vec::new();
    let mut deltas = Vec::new();
    for i in 0..e.len() {
        let a = (e.x1[i], e.y1[i]);
        let b = (e.x2[i], e.y2[i]);
        let (a, b, sign) = if a < b { (a, b, e.s[i]) } else { (b, a, -e.s[i]) };
        let j = *map.entry((a, b)).or_insert_with(|| {
            rows.push((a, b, e.t[i]));
            deltas.resize(deltas.len() + k, 0);
            rows.len() - 1
        });
        if rows[j].2 != e.t[i] {
            rows[j].2 = -1;
        }
        deltas[j * k + e.c[i] as usize] += i32::from(sign);
    }
    drop(map);
    let mut out = Merged { x1: vec![], y1: vec![], x2: vec![], y2: vec![], t: vec![], d: vec![], k };
    for ((a, b, tag), delta) in rows.into_iter().zip(deltas.chunks_exact(k)) {
        if delta.iter().all(|&v| v == 0) {
            continue;
        }
        out.x1.push(a.0);
        out.y1.push(a.1);
        out.x2.push(b.0);
        out.y2.push(b.1);
        out.t.push(tag);
        out.d.extend_from_slice(delta);
    }
    out
}

// ---------------------------------------------------------------- classification

struct RayCaster { min_x: f64, bw: f64, cols: usize, start: Vec<u32>, items: Vec<u32> }

impl RayCaster {
    fn new(m: &Merged) -> Self {
        let n = m.x1.len();
        let (mut min_x, mut max_x, mut non_vertical) = (f64::INFINITY, f64::NEG_INFINITY, 0usize);
        for e in 0..n {
            if (m.x1[e] as f64) < min_x { min_x = m.x1[e] as f64; }
            if (m.x2[e] as f64) > max_x { max_x = m.x2[e] as f64; }
            if m.x1[e] != m.x2[e] { non_vertical += 1; }
        }
        let cols = 1usize.max(8192usize.min(non_vertical.div_ceil(4)));
        let bw = js_max(1.0, (max_x - min_x + 1.0) / cols as f64);
        let mut rc = RayCaster { min_x, bw, cols, start: vec![0; cols + 1], items: Vec::new() };
        for e in 0..n {
            if m.x1[e] != m.x2[e] {
                let (c0, z) = (rc.col(m.x1[e] as f64), rc.col(m.x2[e] as f64 - 0.5));
                for c in c0..=z { rc.start[c + 1] += 1; }
            }
        }
        for c in 0..cols { rc.start[c + 1] += rc.start[c]; }
        rc.items = vec![0; rc.start[cols] as usize];
        let mut fill: Vec<u32> = rc.start[..cols].to_vec();
        for e in 0..n {
            if m.x1[e] != m.x2[e] {
                let (c0, z) = (rc.col(m.x1[e] as f64), rc.col(m.x2[e] as f64 - 0.5));
                for c in c0..=z { rc.items[fill[c] as usize] = e as u32; fill[c] += 1; }
            }
        }
        rc
    }

    fn col(&self, x: f64) -> usize {
        let c = ((x - self.min_x) / self.bw).floor();
        if c < 0.0 { 0 } else if c >= self.cols as f64 { self.cols - 1 } else { c as usize }
    }

    /// The winding just above edge e's midpoint, ignoring e.
    fn cast(&self, m: &Merged, e: usize, w: &mut [i32]) {
        let mx = m.x1[e] as f64 + m.x2[e] as f64;
        let my = m.y1[e] as f64 + m.y2[e] as f64;
        let col = self.col(mx / 2.0);
        w.fill(0);
        for q in self.start[col] as usize..self.start[col + 1] as usize {
            let f = self.items[q] as usize;
            if f == e { continue; }
            let (fx1, fx2) = (m.x1[f] as f64, m.x2[f] as f64);
            if !(2.0 * fx1 <= mx && mx < 2.0 * fx2) { continue; }
            let fy1 = m.y1[f] as f64;
            if (fx2 - fx1) * (my - 2.0 * fy1) - (m.y2[f] as f64 - fy1) * (mx - 2.0 * fx1) < 0.0 {
                let o = f * m.k;
                for c in 0..m.k { w[c] = w[c].wrapping_sub(m.d[o + c]); }
            }
        }
    }
}

// The worker exchange and the ring walk use the same integer row: source,
// start x/y, end x/y, arc tag. No coordinate conversion at either boundary.
type Directed = Vec<[i32; 6]>;

fn emit(out: &mut Directed, m: &Merged, e: usize, forward: bool) {
    let (x1, y1, x2, y2) = (m.x1[e], m.y1[e], m.x2[e], m.y2[e]);
    out.push(if forward { [0, x1, y1, x2, y2, m.t[e]] } else { [0, x2, y2, x1, y1, m.t[e]] });
}

fn classify_rays(m: &Merged, inside: &dyn Fn(&[i32]) -> bool) -> Directed {
    let mut out = Directed::default();
    let n = m.x1.len();
    if n == 0 { return out; }
    let ray = RayCaster::new(m);
    let k = m.k;
    let (mut w, mut l, mut r) = (vec![0i32; k], vec![0i32; k], vec![0i32; k]);
    for e in 0..n {
        ray.cast(m, e, &mut w);
        let o = e * k;
        if m.x1[e] == m.x2[e] { for c in 0..k { r[c] = w[c]; l[c] = w[c].wrapping_add(m.d[o + c]); } }
        else { for c in 0..k { l[c] = w[c]; r[c] = w[c].wrapping_sub(m.d[o + c]); } }
        let (fl, fr) = (inside(&l), inside(&r));
        if fl != fr { emit(&mut out, m, e, fl); }
    }
    out
}

/// If rounding moves segments into a new crossing, route edges through the
/// same hot pixels as the reference. The original hits feed both operations.
fn boundaries(
    shapes: &[Shape],
    k: usize,
    inside: &dyn Fn(&[i32]) -> bool,
    stats: &mut Stats,
    blocked: bool,
) -> Result<Directed, Error> {
    arrangement(shapes, k, inside, stats, blocked, &[], false)
}

// Separate components share the board's rounding decision. An exterior winding
// belongs to the whole connected neighborhood. A second snap round or an
// ambiguous split is handled by the full arrangement in its original grid.
fn arrangement(
    shapes: &[Shape], k: usize, inside: &dyn Fn(&[i32]) -> bool, stats: &mut Stats,
    blocked: bool, exterior: &[i32], snap_only: bool,
) -> Result<Directed, Error> {
    let mut e = edge_list(shapes);
    let mut hits = intersections(&e, blocked, !snap_only)?;
    stats.passes = if hits.points.len == 0 { 1 } else { 2 };
    if !snap_only {
        if let Some(out) = sweep::split::<MAX_FRAGMENTS>(&e, &hits, exterior, k, inside, stats)? {
            return Ok(out);
        }
    }
    // The cut links are no longer needed. The pixel coordinates keep their
    // original ordering and can be reused without rediscovering intersections.
    hits.keep_pixels();
    for round in 1..=4 {
        let pixels = hot_pixels(&e, &hits)?;
        drop(hits);
        stats.passes = 12 + round;
        if let Some(out) = sweep::snapped::<MAX_FRAGMENTS>(&pixels, &e, exterior, k, inside, stats)? {
            return Ok(out);
        }
        if !exterior.is_empty() { return Err(Error::Fallback); }
        e = pixels.edges::<MAX_FRAGMENTS>(&e)?;
        if round == 4 { break; }
        hits = intersections(&e, blocked, false)?;
    }
    stats.unresolved = true;
    stats.edges = e.len() as u32;
    let m = merge(&e, k);
    stats.merged = m.x1.len() as u32;
    Ok(classify_rays(&m, inside))
}

// ---------------------------------------------------------------- rings

struct Traced { ring: Vec<f64>, tags: Vec<i32> }

fn trace(o: &[[i32; 6]], stats: &mut Stats) -> Vec<Traced> {
    let n = o.len();
    let mut head: Map<(i32, i32), u32> = Map::default();
    head.reserve(n);
    let mut next = vec![u32::MAX; n];
    let mut used = vec![false; n];
    let mut rings = Vec::new();
    for (e, row) in o.iter().enumerate() {
        let key = (row[1], row[2]);
        if let Some(&h) = head.get(&key) { next[e] = h; }
        head.insert(key, e as u32);
    }
    let group = |rx: f64, ry: f64, ox: f64, oy: f64| -> u32 {
        let cr = rx * oy - ry * ox;
        if cr < 0.0 { return 0; }
        if cr == 0.0 { return if rx * ox + ry * oy < 0.0 { 1 } else { 3 }; }
        2
    };
    for s in 0..n {
        if used[s] { continue; }
        let (mut ring, mut tags) = (Vec::new(), Vec::new());
        let (mut e, mut ok, mut guard) = (s, true, 0usize);
        loop {
            used[e] = true;
            let [_, ax, ay, vx, vy, tag] = o[e];
            ring.push(f64::from(ax)); ring.push(f64::from(ay)); tags.push(tag);
            let Some(&first) = head.get(&(vx, vy)) else { ok = false; break; };
            let mut best = first as usize;
            if next[first as usize] != u32::MAX {
                let (rx, ry) = (f64::from(ax - vx), f64::from(ay - vy));
                let (mut bg, mut bx, mut by) = (9u32, 0.0f64, 0.0f64);
                let mut f = first;
                while f != u32::MAX {
                    let fu = f as usize;
                    let (ox, oy) = (f64::from(o[fu][3] - vx), f64::from(o[fu][4] - vy));
                    let g = group(rx, ry, ox, oy);
                    if g < bg || (g == bg && (g == 0 || g == 2) && bx * oy - by * ox > 0.0) { bg = g; bx = ox; by = oy; best = fu; }
                    f = next[fu];
                }
            }
            if best == s { break; }
            guard += 1;
            if used[best] || guard > n { ok = false; break; }
            e = best;
        }
        if !ok { stats.broken_rings += 1; continue; }
        if let Some(clean) = simplify(ring, tags) { rings.push(clean); }
    }
    rings
}

fn area2(r: &[f64]) -> f64 {
    let n = r.len() >> 1;
    let mut s = 0.0;
    let mut j = n.wrapping_sub(1);
    for i in 0..n {
        s += r[2 * j] * r[2 * i + 1] - r[2 * i] * r[2 * j + 1];
        j = i;
    }
    s
}

fn simplify(ring: Vec<f64>, tags: Vec<i32>) -> Option<Traced> {
    let (mut pts, mut tg, mut changed) = (ring, tags, true);
    while changed && pts.len() >= 6 {
        changed = false;
        let n = pts.len() >> 1;
        let (mut out, mut ot): (Vec<f64>, Vec<i32>) = (Vec::with_capacity(pts.len()), Vec::with_capacity(n));
        let mut lead: Option<i32> = None;
        for i in 0..n {
            let (p, q) = ((i + n - 1) % n, (i + 1) % n);
            let (ax, ay, bx, by, cx, cy) = (pts[2 * p], pts[2 * p + 1], pts[2 * i], pts[2 * i + 1], pts[2 * q], pts[2 * q + 1]);
            if (ax == bx && ay == by) || (orient(ax, ay, bx, by, cx, cy) == 0.0 && (bx - ax) * (cx - bx) + (by - ay) * (cy - by) >= 0.0) {
                changed = true;
                if let Some(last) = ot.last_mut() { *last = if *last == tg[i] { tg[i] } else { -1 }; }
                else { lead = Some(match lead { None => tg[i], Some(l) if l == tg[i] => l, Some(_) => -1 }); }
                continue;
            }
            out.push(bx); out.push(by); ot.push(tg[i]);
        }
        if let (Some(l), Some(last)) = (lead, ot.last_mut()) { *last = if *last == l { l } else { -1 }; }
        pts = out;
        tg = ot;
    }
    if pts.len() >= 6 && area2(&pts) != 0.0 { Some(Traced { ring: pts, tags: tg }) } else { None }
}

fn box_of(r: &[f64]) -> [f64; 4] {
    let (mut a, mut b, mut c, mut d) = (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
    let mut i = 0;
    while i < r.len() {
        let x = r[i];
        let y = if i + 1 < r.len() { r[i + 1] } else { f64::NAN }; // r[i+1] of an odd ring is undefined in JS
        if x < a { a = x; } if x > c { c = x; } if y < b { b = y; } if y > d { d = y; }
        i += 2;
    }
    [a, b, c, d]
}

/// 1 inside, -1 outside, 0 on the boundary.
fn point_in_ring(px: f64, py: f64, r: &[f64]) -> i32 {
    let mut inside = false;
    let n = r.len() >> 1;
    let mut j = n.wrapping_sub(1);
    for i in 0..n {
        let (x1, y1, x2, y2) = (r[2 * j], r[2 * j + 1], r[2 * i], r[2 * i + 1]);
        let (on, crosses) = ring_edge(px, py, x1, y1, x2, y2);
        if on { return 0; }
        inside ^= crosses;
        j = i;
    }
    if inside { 1 } else { -1 }
}

/// Edge (x1, y1)-(x2, y2) of `point_in_ring`: (p is on it, it toggles the crossing parity).
#[inline(always)]
fn ring_edge(px: f64, py: f64, x1: f64, y1: f64, x2: f64, y2: f64) -> (bool, bool) {
    let cr = (x2 - x1) * (py - y1) - (y2 - y1) * (px - x1);
    let on = cr == 0.0 && px >= js_min(x1, x2) && px <= js_max(x1, x2) && py >= js_min(y1, y2) && py <= js_max(y1, y2);
    (on, (y1 > py) != (y2 > py) && (cr > 0.0) == (y2 > y1))
}

// Contiguous runs of contour edges tend to be close on a PCB. One hierarchy
// serves both horizontal winding rays and small land/thermal contact boxes.
struct RingIndex { boxes: Vec<[i32; 4]>, leaves: usize }

impl RingIndex {
    const BLOCK: usize = 16;
    fn new(r: &[f64]) -> Self {
        let n = r.len() / 2;
        if n <= 2 * Self::BLOCK { return Self { boxes: vec![], leaves: 0 }; }
        let leaves = n.div_ceil(Self::BLOCK).next_power_of_two();
        let mut boxes = vec![[i32::MAX, i32::MAX, i32::MIN, i32::MIN]; 2 * leaves];
        for start in (0..n).step_by(Self::BLOCK) {
            let previous = if start == 0 { n - 1 } else { start - 1 };
            let (x, y) = (r[2 * previous] as i32, r[2 * previous + 1] as i32);
            let mut b = [x, y, x, y];
            for p in r[2 * start..2 * (start + Self::BLOCK).min(n)].chunks_exact(2) {
                let (x, y) = (p[0] as i32, p[1] as i32);
                b = [b[0].min(x), b[1].min(y), b[2].max(x), b[3].max(y)];
            }
            boxes[leaves + start / Self::BLOCK] = b;
        }
        for i in (1..leaves).rev() {
            let (a, b) = (boxes[2 * i], boxes[2 * i + 1]);
            boxes[i] = [a[0].min(b[0]), a[1].min(b[1]), a[2].max(b[2]), a[3].max(b[3])];
        }
        Self { boxes, leaves }
    }
    fn any(&self, r: &[f64], q: &[f64; 4], mut test: impl FnMut(f64, f64, f64, f64) -> bool) -> bool {
        let n = r.len()/2;
        let mut run = |start: usize, end: usize| {
            let mut j = if start == 0 { n.saturating_sub(1) } else { start - 1 };
            for i in start..end {
                if test(r[2*j], r[2*j+1], r[2*i], r[2*i+1]) { return true; }
                j = i;
            }
            false
        };
        if self.leaves == 0 { return run(0, n); }
        // Descend overlapping nodes. After a leaf or a rejected box, its
        // next right sibling (or an ancestor's) continues the traversal.
        let mut i = 1usize;
        loop {
            let b = self.boxes[i];
            if f64::from(b[0]) <= q[2] && f64::from(b[2]) >= q[0]
                && f64::from(b[1]) <= q[3] && f64::from(b[3]) >= q[1] {
                if i < self.leaves { i *= 2; continue; }
                let start = (i - self.leaves) * Self::BLOCK;
                if run(start, (start + Self::BLOCK).min(n)) { return true; }
            }
            i >>= i.trailing_ones();
            if i == 0 { return false; }
            i += 1;
        }
    }
    fn side(&self, x: f64, y: f64, r: &[f64]) -> i32 {
        let mut odd = false;
        let on = self.any(r, &[x,y,f64::INFINITY,y], |ax, ay, bx, by| {
            let (on, crosses) = ring_edge(x, y, ax, ay, bx, by);
            odd ^= crosses;
            on
        });
        if on { 0 } else if odd { 1 } else { -1 }
    }
}

/// closed: a hole of an erosion that is one convex hole of its island grown (`erode_island`).
struct Poly { ring: Vec<f64>, tags: Vec<i32>, area: f64, bx: [f64; 4], holes: Vec<Poly>, links: Vec<u32>, index: RingIndex, closed: bool }

fn contains(a: &[f64; 4], b: &[f64; 4]) -> bool { a[0] <= b[0] && a[1] <= b[1] && a[2] >= b[2] && a[3] >= b[3] }

/// Flat 2D bounding-volume hierarchy (median-split AABB tree) over boxes: O(N log N) build,
/// strictly O(N) memory regardless of box sizes or clustering, and O(log N + k) overlap or
/// containment queries. A non-finite box is kept in `loose` and visited by every query.
struct BoxNode { bx: [f64; 4], min_a: f64, max_a: f64, start: u32, end: u32, left: u32, right: u32 }
struct BoxTree { nodes: Vec<BoxNode>, items: Vec<u32>, loose: Vec<u32>, total: u32 }

impl BoxTree {
    const LEAF: usize = 8;

    fn finite(b: &[f64; 4]) -> bool { b.iter().all(|v| v.is_finite()) && b[0] <= b[2] && b[1] <= b[3] }

    #[inline]
    fn overlaps(a: &[f64; 4], b: &[f64; 4]) -> bool { a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1] }

    fn new(boxes: &[[f64; 4]]) -> Self { Self::with_areas(boxes, None) }

    fn with_areas(boxes: &[[f64; 4]], areas: Option<&[f64]>) -> Self {
        let mut items = Vec::with_capacity(boxes.len());
        let mut loose = Vec::new();
        for (k, b) in boxes.iter().enumerate() {
            if Self::finite(b) { items.push(k as u32); } else { loose.push(k as u32); }
        }
        let mut nodes = Vec::with_capacity(if items.is_empty() { 0 } else { 4 * (items.len() / Self::LEAF + 1) });
        if !items.is_empty() {
            let n = items.len();
            Self::build(&mut nodes, &mut items, boxes, areas, 0, n);
        }
        Self { nodes, items, loose, total: boxes.len() as u32 }
    }

    fn build(nodes: &mut Vec<BoxNode>, items: &mut [u32], boxes: &[[f64; 4]], areas: Option<&[f64]>, start: usize, end: usize) -> u32 {
        let (mut x0, mut y0, mut x1, mut y1) = (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
        let (mut cx0, mut cy0, mut cx1, mut cy1) = (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
        let (mut min_a, mut max_a) = (f64::INFINITY, 0.0f64);
        for &k in &items[start..end] {
            let b = boxes[k as usize];
            x0 = x0.min(b[0]); y0 = y0.min(b[1]); x1 = x1.max(b[2]); y1 = y1.max(b[3]);
            let (cx, cy) = (b[0] + b[2], b[1] + b[3]);
            cx0 = cx0.min(cx); cy0 = cy0.min(cy); cx1 = cx1.max(cx); cy1 = cy1.max(cy);
            if let Some(a) = areas { let v = a[k as usize]; min_a = min_a.min(v); max_a = max_a.max(v); }
        }
        let id = nodes.len() as u32;
        nodes.push(BoxNode { bx: [x0, y0, x1, y1], min_a, max_a, start: start as u32, end: end as u32, left: 0, right: 0 });
        if end - start > Self::LEAF {
            let mid = (start + end) / 2;
            if cx1 > cx0 || cy1 > cy0 {
                let axis = if cx1 - cx0 >= cy1 - cy0 { 0 } else { 1 };
                items[start..end].select_nth_unstable_by(mid - start, |&a, &b| {
                    let (ba, bb) = (boxes[a as usize], boxes[b as usize]);
                    (ba[axis] + ba[axis + 2]).total_cmp(&(bb[axis] + bb[axis + 2]))
                });
            } else if let Some(a) = areas {
                items[start..end].select_nth_unstable_by(mid - start, |&i, &j| a[i as usize].total_cmp(&a[j as usize]));
            }
            let left = Self::build(nodes, items, boxes, areas, start, mid);
            let right = Self::build(nodes, items, boxes, areas, mid, end);
            nodes[id as usize].left = left;
            nodes[id as usize].right = right;
        }
        id
    }

    /// Every box whose leaf's bounding box satisfies `pred(&node.bx, q)`, ascending, into `out`.
    fn query_with(&self, q: &[f64; 4], out: &mut Vec<u32>, pred: fn(&[f64; 4], &[f64; 4]) -> bool) {
        out.clear();
        if !Self::finite(q) {
            out.extend(0..self.total);
            return;
        }
        out.extend_from_slice(&self.loose);
        if self.nodes.is_empty() { return; }
        let mut stack = [0u32; 64];
        let mut top = 1usize;
        while top > 0 {
            top -= 1;
            let n = &self.nodes[stack[top] as usize];
            if !pred(&n.bx, q) { continue; }
            if n.left == 0 {
                out.extend_from_slice(&self.items[n.start as usize..n.end as usize]);
            } else {
                stack[top] = n.right;
                stack[top + 1] = n.left;
                top += 2;
            }
        }
        out.sort_unstable();
    }

    /// Every box that can meet `q`, ascending, into `out`.
    fn query(&self, q: &[f64; 4], out: &mut Vec<u32>) { self.query_with(q, out, Self::overlaps); }

    /// Every box that can contain `q`, ascending, into `out`.
    #[cfg(test)]
    fn query_containing(&self, q: &[f64; 4], out: &mut Vec<u32>) { self.query_with(q, out, contains); }

    /// Smallest-area (ties: lowest index) item whose box contains `q`, with `area > min_area` and `test(k)`.
    fn find_smallest_containing(
        &self, q: &[f64; 4], min_area: f64, boxes: &[[f64; 4]], areas: &[f64], mut test: impl FnMut(usize) -> bool,
    ) -> Option<usize> {
        let mut best: Option<(usize, f64)> = None;
        let mut consider = |best: &mut Option<(usize, f64)>, k: usize| {
            let oa = areas[k];
            if oa <= min_area || !contains(&boxes[k], q) || best.is_some_and(|(bi, ba)| oa > ba || (oa == ba && k >= bi)) { return; }
            if test(k) { *best = Some((k, oa)); }
        };
        if !Self::finite(q) {
            for k in 0..self.total as usize { consider(&mut best, k); }
            return best.map(|(k, _)| k);
        }
        for &k in &self.loose { consider(&mut best, k as usize); }
        if self.nodes.is_empty() { return best.map(|(k, _)| k); }
        let mut stack = [0u32; 64];
        let mut top = 1usize;
        while top > 0 {
            top -= 1;
            let n = &self.nodes[stack[top] as usize];
            if !(n.max_a > min_area) || !contains(&n.bx, q) || best.is_some_and(|(_, ba)| n.min_a > ba) { continue; }
            if n.left == 0 {
                for &k in &self.items[n.start as usize..n.end as usize] { consider(&mut best, k as usize); }
            } else if self.nodes[n.left as usize].min_a <= self.nodes[n.right as usize].min_a {
                stack[top] = n.right; stack[top + 1] = n.left; top += 2;
            } else {
                stack[top] = n.left; stack[top + 1] = n.right; top += 2;
            }
        }
        best.map(|(k, _)| k)
    }

    /// Whether `f` holds for a box whose leaf overlaps `q`, or one not finite.
    fn any(&self, q: &[f64; 4], mut f: impl FnMut(usize) -> bool) -> bool {
        if !Self::finite(q) {
            return (0..self.total as usize).any(f);
        }
        if self.loose.iter().any(|&k| f(k as usize)) { return true; }
        if self.nodes.is_empty() { return false; }
        let mut stack = [0u32; 64];
        let mut top = 1usize;
        while top > 0 {
            top -= 1;
            let n = &self.nodes[stack[top] as usize];
            if !Self::overlaps(&n.bx, q) { continue; }
            if n.left == 0 {
                for &k in &self.items[n.start as usize..n.end as usize] {
                    if f(k as usize) { return true; }
                }
            } else {
                stack[top] = n.right;
                stack[top + 1] = n.left;
                top += 2;
            }
        }
        false
    }
}

fn islands(rings: Vec<Traced>) -> Vec<Poly> {
    let (mut outers, mut holes) = (Vec::new(), Vec::new());
    for t in rings {
        let a = area2(&t.ring) / 2.0;
        let bx = box_of(&t.ring);
        let p = Poly { area: a.abs(), bx, index: RingIndex::new(&t.ring), ring: t.ring, tags: t.tags, holes: Vec::new(), links: Vec::new(), closed: false };
        if a > 0.0 { outers.push(p) } else { holes.push(p) }
    }
    if outers.is_empty() || holes.is_empty() { return outers; }
    let boxes: Vec<[f64; 4]> = outers.iter().map(|o| o.bx).collect();
    let areas: Vec<f64> = outers.iter().map(|o| o.area).collect();
    let tree = BoxTree::with_areas(&boxes, Some(&areas));
    for h in holes {
        let best = tree.find_smallest_containing(&h.bx, h.area, &boxes, &areas, |oi| {
            let o = &outers[oi];
            let (mut side, mut i) = (0, 0);
            while i < h.ring.len() && side == 0 { side = o.index.side(h.ring[i], h.ring[i + 1], &o.ring); i += 2; }
            side >= 0
        });
        if let Some(b) = best { outers[b].holes.push(h); }
    }
    outers
}

fn segments_touch(ax: f64, ay: f64, bx: f64, by: f64, cx: f64, cy: f64, dx: f64, dy: f64) -> bool {
    let (d1, d2, d3, d4) = (orient(ax, ay, bx, by, cx, cy), orient(ax, ay, bx, by, dx, dy), orient(cx, cy, dx, dy, ax, ay), orient(cx, cy, dx, dy, bx, by));
    if ((d1 > 0.0 && d2 < 0.0) || (d1 < 0.0 && d2 > 0.0)) && ((d3 > 0.0 && d4 < 0.0) || (d3 < 0.0 && d4 > 0.0)) { return true; }
    let on = |px: f64, py: f64, qx: f64, qy: f64, rx: f64, ry: f64| rx >= js_min(px, qx) && rx <= js_max(px, qx) && ry >= js_min(py, qy) && ry <= js_max(py, qy);
    (d1 == 0.0 && on(ax, ay, bx, by, cx, cy)) || (d2 == 0.0 && on(ax, ay, bx, by, dx, dy)) || (d3 == 0.0 && on(cx, cy, dx, dy, ax, ay)) || (d4 == 0.0 && on(cx, cy, dx, dy, bx, by))
}

/// The holes of an island with many (16 or more; fewer are all tested), by box. The island tests
/// below ask it only for the holes whose box can meet a point or an anchor's box, so a test costs
/// what is near the anchor, not every hole of the island.
fn hole_tree(isl: &Poly) -> Option<BoxTree> {
    let (n, b) = (isl.holes.len(), isl.bx);
    if n < 16 || !b.iter().all(|v| v.is_finite()) || !(b[2] > b[0] && b[3] > b[1]) { return None; }
    Some(BoxTree::new(&isl.holes.iter().map(|h| h.bx).collect::<Vec<_>>()))
}

fn in_island(x: f64, y: f64, isl: &Poly, tree: Option<&BoxTree>) -> bool {
    let o = isl.index.side(x, y, &isl.ring);
    if o < 0 { return false; }
    if o == 0 { return true; }
    let inside_hole = |h: &Poly| x >= h.bx[0] && x <= h.bx[2] && y >= h.bx[1] && y <= h.bx[3] && h.index.side(x, y, &h.ring) > 0;
    if let Some(g) = tree { return !g.any(&[x, y, x, y], |k| inside_hole(&isl.holes[k])); }
    for h in &isl.holes {
        if inside_hole(h) { return false; }
    }
    true
}

fn touches(r: &[f64], b: &[f64; 4], isl: &Poly, tree: Option<&BoxTree>) -> bool {
    let ib = &isl.bx;
    if b[0] > ib[2] || b[2] < ib[0] || b[1] > ib[3] || b[3] < ib[1] { return false; }
    let n = r.len() >> 1;
    if n == 0 { return false; }
    // An anchor ring is connected. If it enters copper after its first
    // vertex, it must cross one of the boundaries tested below.
    if in_island(r[0], r[1], isl, tree) { return true; }
    // isl.ring[0], isl.ring[1] exist: islands have at least three vertices.
    if point_in_ring(isl.ring[0], isl.ring[1], r) >= 0 { return true; }
    let meets = |contour: &Poly| {
        let cb = &contour.bx;
        if b[0] > cb[2] || b[2] < cb[0] || b[1] > cb[3] || b[3] < cb[1] { return false; }
        contour.index.any(&contour.ring, b, |x1, y1, x2, y2| {
            if js_max(x1, x2) < b[0] || js_min(x1, x2) > b[2] || js_max(y1, y2) < b[1] || js_min(y1, y2) > b[3] { return false; }
            let mut j = n - 1;
            for i in 0..n {
                if segments_touch(x1, y1, x2, y2, r[2*j], r[2*j+1], r[2*i], r[2*i+1]) { return true; }
                j = i;
            }
            false
        })
    };
    if meets(isl) { return true; }
    // A hole whose box meets the anchor's lies in a subtree whose union box meets it.
    if let Some(g) = tree { return g.any(&[js_max(b[0], ib[0]), js_max(b[1], ib[1]), js_min(b[2], ib[2]), js_min(b[3], ib[3])], |k| meets(&isl.holes[k])); }
    isl.holes.iter().any(meets)
}

/// The pour predicate. Classes: 0 polygon, 1 board, 2 obstacle, 3 relief annulus, 4 spoke,
/// 5 same-net clearance (a spoke crosses it), 6.. earlier pours.
fn pour_inside(k: usize, has_board: bool) -> impl Fn(&[i32]) -> bool {
    move |w: &[i32]| {
        if w[0] == 0 || (has_board && w[1] == 0) || w[2] > 0 { return false; }
        for c in 6..k { if w[c] > 0 { return false; } }
        w[4] != 0 || (w[3] == 0 && w[5] == 0)
    }
}

/// The last overlay of Remove Necks (`necks`) and of Outlines Only: the copper (class 0) where the
/// grown rings cover it (where the eroded rings do not), and `keep` (class 2) always.
fn shaped_inside(necks: bool) -> impl Fn(&[i32]) -> bool {
    move |w: &[i32]| w[0] > 0 && (if necks { w[1] > 0 } else { w[1] == 0 } || w[2] > 0)
}

/// The copper predicate a task names (`Task::inside`).
fn inside_of(task: &Task) -> Box<dyn Fn(&[i32]) -> bool> {
    match task.inside {
        1 => Box::new(shaped_inside(true)),
        2 => Box::new(shaped_inside(false)),
        _ => Box::new(pour_inside(task.k, task.has_board)),
    }
}

// ---------------------------------------------------------------- Remove Necks, Outlines Only

/// JS `convolution`: the convolution cycle of a ring (interior on its left; `reverse` walks it
/// backwards) with the template: each edge moved by the template vertex farthest along its outward
/// normal (ties: the lowest index), the template's vertices walked between edges (forward at a left
/// turn, backward at a right one).
fn convolution(r: &[i32], t: &[i32], reverse: bool) -> Vec<i32> {
    let (n, k) = (r.len() >> 1, t.len() >> 1);
    let (mut x, mut y) = (vec![0f64; n], vec![0f64; n]);
    for i in 0..n { let j = if reverse { n - 1 - i } else { i }; x[i] = r[2 * j] as f64; y[i] = r[2 * j + 1] as f64; }
    let mut s = vec![0usize; n];
    for i in 0..n {
        let q = if i + 1 == n { 0 } else { i + 1 };
        let (nx, ny) = (y[q] - y[i], x[i] - x[q]);
        let (mut best, mut bd) = (0usize, f64::NEG_INFINITY);
        for j in 0..k { let d = t[2 * j] as f64 * nx + t[2 * j + 1] as f64 * ny; if d > bd { bd = d; best = j; } }
        s[i] = best;
    }
    let mut out: Vec<i32> = Vec::with_capacity(4 * n + 2 * k);
    let mut push = |px: f64, py: f64| { out.push(to_i32(px)); out.push(to_i32(py)); };
    for i in 0..n {
        let q = if i + 1 == n { 0 } else { i + 1 };
        let w = if q + 1 == n { 0 } else { q + 1 };
        let (a, b) = (s[i], s[q]);
        push(x[i] + t[2 * a] as f64, y[i] + t[2 * a + 1] as f64);
        push(x[q] + t[2 * a] as f64, y[q] + t[2 * a + 1] as f64);
        if a == b { continue; }
        let (ex, ey, fx, fy) = (x[q] - x[i], y[q] - y[i], x[w] - x[q], y[w] - y[q]);
        let c = ex * fy - ey * fx;
        if c > 0.0 || (c == 0.0 && ex * fx + ey * fy < 0.0) {
            let mut j = (a + 1) % k;
            while j != b { push(x[q] + t[2 * j] as f64, y[q] + t[2 * j + 1] as f64); j = (j + 1) % k; }
        } else {
            let mut j = (a + k - 1) % k;
            while j != b { push(x[q] + t[2 * j] as f64, y[q] + t[2 * j + 1] as f64); j = (j + k - 1) % k; }
        }
    }
    out
}

/// JS `overlayInt` with its own stats (the pour's stats are those of its main overlay). Inputs
/// this port cannot reproduce exactly (too many edges, coordinates out of range) fall back.
fn overlay(shapes: &[Shape], k: usize, inside: &dyn Fn(&[i32]) -> bool, blocked: bool) -> Result<Vec<Poly>, Error> {
    let mut edges = 0usize;
    for s in shapes {
        edges += s.ring.len() / 2;
        if !s.ring.iter().all(|&v| (v as f64).abs() <= MAX_COORD) { return Err(Error::Fallback); }
    }
    if edges > MAX_EDGES { return Err(Error::Fallback); }
    let mut stats = Stats::default();
    let c = boundaries(shapes, k, inside, &mut stats, blocked)?;
    Ok(islands(trace(&c, &mut stats)))
}

fn int_ring(r: &[f64]) -> Vec<i32> { r.iter().map(|&v| to_i32(v)).collect() }

fn reach_of(t: &[i32]) -> i32 { t.iter().fold(0, |x, &v| x.max(v.abs())) }

fn reversed_ring(r: &[i32]) -> Vec<i32> {
    let n = r.len() >> 1;
    let mut o = vec![0i32; r.len()];
    for i in 0..n { o[2 * i] = r[2 * (n - 1 - i)]; o[2 * i + 1] = r[2 * (n - 1 - i) + 1]; }
    o
}

/// JS `boxSlit`: the box round a ring (counter-clockwise), a slit from its lower left corner to the
/// ring's lowest vertex (x, then y), and the ring as given, as one ring.
fn box_slit(r: &[i32], margin: i32) -> Vec<i32> {
    let n = r.len() >> 1;
    let (mut x0, mut y0, mut x1, mut y1) = (i32::MAX, i32::MAX, i32::MIN, i32::MIN);
    let mut v = 0usize;
    for i in 0..n {
        let (x, y) = (r[2 * i], r[2 * i + 1]);
        x0 = x0.min(x); y0 = y0.min(y); x1 = x1.max(x); y1 = y1.max(y);
        if i > 0 && (x < r[2 * v] || (x == r[2 * v] && y < r[2 * v + 1])) { v = i; }
    }
    let (x0, y0, x1, y1) = (x0 - margin, y0 - margin, x1 + margin, y1 + margin);
    let mut out = vec![x0, y0, x1, y0, x1, y1, x0, y1, x0, y0];
    for i in 0..=n { let j = (v + i) % n; out.push(r[2 * j]); out.push(r[2 * j + 1]); }
    out
}

/// JS `convexRing`: every turn strict and of one sign.
fn convex_ring(r: &[f64]) -> bool {
    let n = r.len() >> 1;
    if n < 3 { return false; }
    let mut sg = 0i32;
    for i in 0..n {
        let p = if i > 0 { i - 1 } else { n - 1 };
        let q = if i + 1 == n { 0 } else { i + 1 };
        let o = orient(r[2 * p], r[2 * p + 1], r[2 * i], r[2 * i + 1], r[2 * q], r[2 * q + 1]);
        if o == 0.0 { return false; }
        let t = if o > 0.0 { 1 } else { -1 };
        if sg != 0 && t != sg { return false; }
        sg = t;
    }
    true
}

fn area2_i(r: &[i32]) -> f64 {
    let n = r.len() >> 1;
    let mut s = 0.0;
    let mut j = n.wrapping_sub(1);
    for i in 0..n {
        s += r[2 * j] as f64 * r[2 * i + 1] as f64 - r[2 * i] as f64 * r[2 * j + 1] as f64;
        j = i;
    }
    s
}

/// The lowest vertex of a ring (x, then y).
fn lowest(points: impl Iterator<Item = (i64, i64)>) -> (i64, i64) { points.min().unwrap_or((0, 0)) }

fn rings_of(e: &[Poly]) -> Vec<Vec<i32>> {
    let mut out = Vec::new();
    for isl in e { out.push(int_ring(&isl.ring)); for h in &isl.holes { out.push(int_ring(&h.ring)); } }
    out
}

/// One island's erosion by the template (JS `erosion`): the island less its complement grown by T.
/// `own`: the island's outer ring, then its holes. A hole of the islands that come out is `closed`
/// when it is exactly one convex hole H of this island grown by T. H's grown ring is connected, so a
/// hole that holds H's first vertex and has the grown ring's area is that ring; the two then share
/// their lowest vertex.
fn erode_island(own: &[&[i32]], t: &[i32], margin_t: i32, blocked: bool) -> Result<Vec<Poly>, Error> {
    let outer = convolution(&box_slit(&reversed_ring(own[0]), margin_t), t, false);
    let holes: Vec<Vec<i32>> = own[1..].iter().map(|h| convolution(h, t, true)).collect();
    let mut grown: Map<(i64, i64), Vec<(f64, f64, f64)>> = Map::default();
    for (h, c) in own[1..].iter().zip(&holes) {
        let ring: Vec<f64> = h.iter().map(|&v| v as f64).collect();
        if convex_ring(&ring) { grown.entry(lowest(c.chunks_exact(2).map(|p| (p[0] as i64, p[1] as i64)))).or_default().push((ring[0], ring[1], area2_i(c))); }
    }
    let mut sh: Vec<Shape> = own.iter().map(|r| Shape { cls: 0, sign: 1.0, ring: r, tags: None }).collect();
    sh.push(Shape { cls: 1, sign: 1.0, ring: &outer, tags: None });
    for h in &holes { sh.push(Shape { cls: 1, sign: 1.0, ring: h, tags: None }); }
    let mut out = overlay(&sh, 2, &|w: &[i32]| w[0] > 0 && w[1] == 0, blocked)?;
    for h in out.iter_mut().flat_map(|isl| isl.holes.iter_mut()) {
        let at = lowest(h.ring.chunks_exact(2).map(|p| (p[0] as i64, p[1] as i64)));
        h.closed = grown.get(&at).is_some_and(|l| l.iter().any(|&(x, y, area)| -area2(&h.ring) == area && point_in_ring(x, y, &h.ring) > 0));
    }
    Ok(out)
}

/// One island of the erosion grown by U (JS `shapeIslands`, the second loop): its outer ring's
/// convolution cycle less, inside each hole of `kept`, what lies farther than U from that hole.
fn dilate_island(ring: &[i32], kept: &[&[i32]], u: &[i32], margin: i32, blocked: bool) -> Result<Vec<Vec<i32>>, Error> {
    let outer = convolution(ring, u, false);
    if kept.is_empty() { return Ok(vec![outer]); }
    let mut deep_rings: Vec<Vec<i32>> = Vec::new();
    for h in kept {
        let (rev, around) = (reversed_ring(h), convolution(&box_slit(h, margin), u, false));
        let sh = [Shape { cls: 0, sign: 1.0, ring: &rev, tags: None }, Shape { cls: 1, sign: 1.0, ring: &around, tags: None }];
        deep_rings.extend(rings_of(&overlay(&sh, 2, &|w: &[i32]| w[0] > 0 && w[1] == 0, blocked)?));
    }
    let mut d: Vec<Shape> = vec![Shape { cls: 0, sign: 1.0, ring: &outer, tags: None }];
    for r in &deep_rings { d.push(Shape { cls: 1, sign: 1.0, ring: r, tags: None }); }
    Ok(rings_of(&overlay(&d, 2, &|w: &[i32]| w[0] > 0 && w[1] == 0, blocked)?))
}

/// JS `shapeIslands`: Remove Necks (the opening of the copper by the template) or Outlines Only.
fn shape_islands(found: Vec<Poly>, m: &Morph, blocked: bool) -> Result<Vec<Poly>, Error> {
    if !(m.mode == 1 || m.mode == 2) || found.is_empty() { return Ok(found); }
    let margin_t = 2 * reach_of(m.t) + 4;
    let (mut rings, mut tags): (Vec<Vec<i32>>, Vec<Vec<i32>>) = (Vec::new(), Vec::new());
    for isl in &found {
        rings.push(int_ring(&isl.ring)); tags.push(isl.tags.clone());
        for h in &isl.holes { rings.push(int_ring(&h.ring)); tags.push(h.tags.clone()); }
    }
    // Erosion, island by island.
    let mut e: Vec<Poly> = Vec::new();
    let mut at = 0usize;
    for isl in &found {
        let own: Vec<&[i32]> = rings[at..at + 1 + isl.holes.len()].iter().map(|r| r.as_slice()).collect();
        at += 1 + isl.holes.len();
        e.extend(erode_island(&own, m.t, margin_t, blocked)?);
    }
    // Every island's first vertex, for the closed holes that have another island inside (JS `bareHole`).
    let firsts: Vec<[f64; 4]> = found.iter().map(|isl| [isl.ring[0], isl.ring[1], isl.ring[0], isl.ring[1]]).collect();
    drop(found);
    let p_shapes = || rings.iter().zip(tags.iter()).map(|(r, t)| Shape { cls: 0, sign: 1.0, ring: r, tags: Some(t) });
    if m.mode == 2 {
        let er = rings_of(&e);
        let mut fin: Vec<Shape> = p_shapes().collect();
        for r in &er { fin.push(Shape { cls: 1, sign: 1.0, ring: r, tags: None }); }
        for r in &m.keep { fin.push(Shape { cls: 2, sign: 1.0, ring: r, tags: None }); }
        return overlay(&fin, 3, &shaped_inside(false), blocked);
    }
    let islands = BoxTree::new(&firsts);
    let bare = |h: &Poly| h.closed && (firsts.len() < 2 || !islands.any(&h.bx, |k| {
        let (x, y, b) = (firsts[k][0], firsts[k][1], &h.bx);
        x > b[0] && x < b[2] && y > b[1] && y < b[3] && point_in_ring(x, y, &h.ring) > 0
    }));
    let margin = 2 * reach_of(m.u) + 4;
    let mut grown: Vec<Vec<i32>> = Vec::new();
    for isl in &e {
        let kept: Vec<Vec<i32>> = isl.holes.iter().filter(|h| !bare(h)).map(|h| int_ring(&h.ring)).collect();
        let kept: Vec<&[i32]> = kept.iter().map(|r| r.as_slice()).collect();
        grown.extend(dilate_island(&int_ring(&isl.ring), &kept, m.u, margin, blocked)?);
    }
    drop(e);
    let mut fin: Vec<Shape> = p_shapes().collect();
    for r in &grown { fin.push(Shape { cls: 1, sign: 1.0, ring: r, tags: None }); }
    for r in &m.keep { fin.push(Shape { cls: 2, sign: 1.0, ring: r, tags: None }); }
    overlay(&fin, 3, &shaped_inside(true), blocked)
}

/// The islands a list of rings names: class 0 begins an island (its outer ring), class 1 is a hole
/// of the island begun last.
fn ring_islands<'a>(task: &'a Task) -> Result<Vec<Vec<&'a [i32]>>, Error> {
    let mut out: Vec<Vec<&[i32]>> = Vec::new();
    let mut edges = 0usize;
    for s in &task.shapes {
        if s.ring.len() % 2 != 0 || s.ring.len() < 6 { return Err(Error::Invalid); }
        if !s.ring.iter().all(|&v| (v as f64).abs() <= MAX_COORD) { return Err(Error::Fallback); }
        edges += s.ring.len() / 2;
        match (s.cls, out.last_mut()) {
            (0, _) => out.push(vec![s.ring]),
            (1, Some(isl)) => isl.push(s.ring),
            _ => return Err(Error::Invalid),
        }
    }
    if edges > MAX_EDGES { return Err(Error::Fallback); }
    Ok(out)
}

fn shaping<'a, 'b>(task: &'b Task<'a>) -> Result<&'b Morph<'a>, Error> {
    let Some(m) = &task.morph else { return Err(Error::Invalid) };
    if !(m.mode == 1 || m.mode == 2) || m.t.len() < 6 || m.t.len() > 1024 || m.t.len() % 2 != 0 || (m.mode == 1 && m.u.len() != m.t.len()) { return Err(Error::Invalid); }
    if !m.t.iter().chain(m.u.iter()).all(|&v| (v as f64).abs() <= MAX_COORD / 4.0) { return Err(Error::Fallback); }
    Ok(m)
}

/// The erosion of each island of `task.shapes` (`ring_islands`) by `task.morph.t`, the first loop
/// of `shape_islands` on its own. The words: per island, the count of its erosion's islands, then
/// each as [ring length, ring, hole count, (closed, length, ring)...]. An island's erosion depends
/// on that island alone, so a caller may keep it.
pub fn erode(task: &Task) -> Result<Vec<i32>, Error> {
    let m = shaping(task)?;
    let margin_t = 2 * reach_of(m.t) + 4;
    let mut words = Vec::new();
    let put = |words: &mut Vec<i32>, r: &[f64]| { words.push(r.len() as i32); words.extend(r.iter().map(|&v| to_i32(v))); };
    for own in ring_islands(task)? {
        let part = erode_island(&own, m.t, margin_t, BLOCKED)?;
        words.push(part.len() as i32);
        for isl in &part {
            put(&mut words, &isl.ring);
            words.push(isl.holes.len() as i32);
            for h in &isl.holes { words.push(h.closed as i32); put(&mut words, &h.ring); }
        }
    }
    Ok(words)
}

/// Each island of `task.shapes` (an island of the erosion with the holes Remove Necks keeps) grown
/// by `task.morph.u`, the second loop of `shape_islands` on its own. The words: per island, the
/// count of its rings, then each as [length, ring].
pub fn dilate(task: &Task) -> Result<Vec<i32>, Error> {
    let m = shaping(task)?;
    if m.mode != 1 { return Err(Error::Invalid); }
    let margin = 2 * reach_of(m.u) + 4;
    let mut words = Vec::new();
    for own in ring_islands(task)? {
        let rings = dilate_island(own[0], &own[1..], m.u, margin, BLOCKED)?;
        words.push(rings.len() as i32);
        for r in &rings { words.push(r.len() as i32); words.extend_from_slice(r); }
    }
    Ok(words)
}

pub fn validate(task: &Task) -> Result<(), Error> {
    // The pour's predicate reads six classes; the last overlay of island shaping has three.
    if match task.inside { 0 => task.k < 6 || task.k > MAX_CLASSES, 1 | 2 => task.k != 3 || task.morph.is_some(), _ => true } { return Err(Error::Invalid); }
    let mut edges = 0usize;
    for s in &task.shapes {
        if s.cls as usize >= task.k || !(s.sign == 1.0 || s.sign == -1.0) || s.ring.len() % 2 != 0 { return Err(Error::Invalid); }
        if let Some(t) = s.tags { if t.len() != s.ring.len() / 2 { return Err(Error::Invalid); } }
        edges += s.ring.len() / 2;
    }
    if edges > MAX_EDGES { return Err(Error::Fallback); }
    let in_range = |r: &[i32]| r.iter().all(|&v| (v as f64).abs() <= MAX_COORD);
    if !task.shapes.iter().all(|s| in_range(s.ring)) || !task.anchors.iter().all(|a| in_range(a)) { return Err(Error::Fallback); }
    if !task.min_area.is_finite() || !task.min_size.is_finite() { return Err(Error::Fallback); }
    if let Some(m) = &task.morph {
        let ring_ok = |r: &[i32]| r.len() % 2 == 0;
        if !(m.mode == 1 || m.mode == 2) || m.t.len() < 6 || m.t.len() > 1024 || !ring_ok(m.t) || (m.mode == 1 && m.u.len() != m.t.len()) || !m.keep.iter().all(|r| ring_ok(r)) { return Err(Error::Invalid); }
        // Template offsets stay far inside the coordinate range (the JS builds them from at most 5 mm).
        if !m.t.iter().chain(m.u.iter()).all(|&v| (v as f64).abs() <= MAX_COORD / 4.0) || !m.keep.iter().all(|r| in_range(r)) { return Err(Error::Fallback); }
    }
    Ok(())
}

/// `PourCore().solve(task)`: the kept islands (rings, edge tags, linked anchors, holes).
pub fn solve(task: &Task) -> Result<(Vec<Island>, Stats), Error> { solve_with(task, BLOCKED) }

/// `solve` with the blocked (vector) loops or the scalar ones: the same result either way.
pub fn solve_with(task: &Task, blocked: bool) -> Result<(Vec<Island>, Stats), Error> {
    // Outside tests, only the SIMD module has the blocked loops (they leave the MVP module).
    let blocked = blocked && (BLOCKED || cfg!(test));
    validate(task)?;
    let mut stats = Stats::default();
    let inside = inside_of(task);
    let c = boundaries(&task.shapes, task.k, &*inside, &mut stats, blocked)?;
    finish(task, &c, stats, blocked)
}

fn finish(task: &Task, c: &[[i32; 6]], mut stats: Stats, blocked: bool) -> Result<(Vec<Island>, Stats), Error> {
    let rings = trace(c, &mut stats);
    let mut found = islands(rings);
    if let Some(m) = &task.morph { found = shape_islands(found, m, blocked)?; }
    let anchors: Vec<(Vec<f64>, [f64; 4])> = task.anchors.iter().map(|a| { let r: Vec<f64> = a.iter().map(|&v| v as f64).collect(); let b = box_of(&r); (r, b) }).collect();
    // The anchors whose boxes can meet an island's, in their order: touches() rejects the others by box.
    let tree = BoxTree::new(&anchors.iter().map(|a| a.1).collect::<Vec<_>>());
    let mut near = Vec::new();
    for isl in &mut found {
        tree.query(&isl.bx, &mut near);
        let holes = if near.len() > 1 { hole_tree(isl) } else { None };
        for &k in &near {
            let (r, b) = &anchors[k as usize];
            if touches(r, b, isl, holes.as_ref()) { isl.links.push(k); }
        }
    }
    let before = found.len();
    if task.remove_dead { found.retain(|isl| !isl.links.is_empty()); }
    stats.dead_islands = (before - found.len()) as u32;
    found.retain(|isl| {
        let area = isl.area - isl.holes.iter().fold(0.0, |s, h| s + h.area);
        if task.min_area > 0.0 && area < task.min_area { return false; }
        !(isl.bx[2] - isl.bx[0] < task.min_size && isl.bx[3] - isl.bx[1] < task.min_size)
    });
    let pack = |ring: &[f64], tags: &[i32]| Ring { ring: ring.iter().map(|&v| to_i32(v)).collect(), tags: tags.to_vec() };
    let out = found.iter().map(|isl| Island {
        ring: pack(&isl.ring, &isl.tags),
        links: isl.links.clone(),
        holes: isl.holes.iter().map(|h| pack(&h.ring, &h.tags)).collect(),
    }).collect();
    Ok((out, stats))
}


/// Directed edges in original ring/path order. Independent groups can be
/// scattered back into this order before the one global trace and island test.
pub fn component(task: &Task, exterior: &[i32], snap_only: bool) -> Result<(Vec<i32>, Stats), Error> {
    validate(task)?;
    if exterior.len() != task.k || exterior.iter().any(|v| v.unsigned_abs() > MAX_EDGES as u32) {
        return Err(Error::Invalid);
    }
    let mut stats = Stats::default();
    let inside = inside_of(task);
    let mut out = arrangement(&task.shapes, task.k, &*inside, &mut stats, BLOCKED, exterior, snap_only)?;
    let mut end = 0;
    let mut next_ring = 0;
    for row in &mut out {
        while end <= row[0] as usize {
            let ring = task.shapes[next_ring].ring;
            if ring.len() >= 6 {
                let points = ring.chunks_exact(2);
                end += points.clone().zip(points.cycle().skip(1)).filter(|(a, b)| a != b).count();
            }
            next_ring += 1;
        }
        row[0] = (next_ring - 1) as i32;
    }
    Ok((out.into_flattened(), stats))
}

pub fn assemble(task: &Task, words: &[i32]) -> Result<(Vec<Island>, Stats), Error> {
    validate(task)?;
    let (rows, tail) = words.as_chunks::<6>();
    if !tail.is_empty() || words.len() > MAX_COMPONENT_WORDS ||
        rows.iter().any(|row| row[1..5].iter().any(|v| v.unsigned_abs() > MAX_COORD as u32)) { return Err(Error::Invalid); }
    finish(task, rows, Stats::default(), BLOCKED)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn square(x: i32, y: i32, s: i32) -> Vec<i32> { vec![x, y, x + s, y, x + s, y + s, x, y + s] }

    #[test]
    fn split_and_snap_count_distinct_emitted_edges_against_the_cap() {
        fn crossings() -> Edges {
            let mut e = Edges::default();
            e.push(0, 0, 10, 0, 0, 1, 10);
            // The horizontal edge sees the same hot point twice.
            e.push(5, -5, 5, 5, 1, 1, 11);
            e.push(5, -5, 5, 5, 2, -1, 12);
            // This final edge takes the planar no-hit path.
            e.push(50, 50, 60, 50, 3, 1, 13);
            e
        }
        let tags = [10, 10, 11, 11, 12, 12, 13];
        for blocked in [false, true] {
            let e = crossings();
            let hits = intersections(&e, blocked, true).unwrap();
            assert_eq!(hot_pixels(&e, &hits).unwrap().edges::<7>(&e).unwrap().t, tags);
            assert!(matches!(hot_pixels(&e, &hits).unwrap().edges::<6>(&e), Err(Error::Fallback)));
            assert!(matches!(hot_pixels(&e, &hits).unwrap().edges::<1>(&e), Err(Error::Fallback)));
            let mut stats = Stats::default();
            let _ = sweep::split::<7>(&e, &hits, &[], 4, &|_|false, &mut stats).unwrap();
            assert_eq!(stats.edges,7);
            let hits = intersections(&e, blocked, true).unwrap();
            assert!(matches!(sweep::split::<6>(&e, &hits, &[], 4, &|_|false, &mut stats), Err(Error::Fallback)));
        }
    }

    #[test]
    fn grid_falls_back_before_its_visit_list_passes_the_cap() {
        // Long diagonals cross many cells: the visits outnumber the edges several times over, so
        // the visit list grows past its first reservation (n) through the clamped doubling.
        let mut fan = Edges::default();
        for i in 0..200 {
            fan.push(0, i * 7, 5000, 5000 - i * 11, 0, 1, -1);
        }
        let full = grid(&fan, false, GRID_ITEMS).ok().expect("fits the real cap");
        let visits = full.edge_cells.len();
        assert!(visits > 200 + 1024, "{visits}");
        assert!(full.edge_cells.capacity() <= GRID_ITEMS);
        // A cap of exactly the visits: the last reservation is clamped to it, and the grid is the same.
        let exact = grid(&fan, false, visits).ok().expect("exactly at the cap");
        assert_eq!(exact.edge_cells, full.edge_cells);
        assert_eq!(exact.edge_cells.capacity(), visits, "the clamped reservation stops at the cap");
        assert_eq!(exact.items, full.items);
        // One under: Fallback, for the scalar and the boxed grid.
        for boxed in [false, true] {
            assert!(matches!(grid(&fan, boxed, visits - 1), Err(Error::Fallback)));
        }
        // More edges than the cap: the first reservation is already the cap.
        assert!(matches!(grid(&fan, false, 64), Err(Error::Fallback)));
        // The boxed tables (items padded per cell, four box columns) stay within the cap.
        let boxed = grid(&fan, true, GRID_ITEMS).ok().expect("boxed grid");
        assert!(!boxed.boxes[0].is_empty() && boxed.items.len() <= GRID_ITEMS);
        assert!(boxed.boxes.iter().all(|b| b.len() == boxed.items.len()));
    }

    #[test]
    fn grid_tables_fall_back_when_they_cannot_be_allocated() {
        // The items, boxes, cell and sub-grid tables share this allocation: a size no allocator
        // can serve returns Fallback rather than aborting.
        assert!(matches!(try_filled(usize::MAX / 2, 0u32), Err(Error::Fallback)));
        assert!(matches!(try_filled(isize::MAX as usize / 4 + 1, i32::MAX), Err(Error::Fallback)));
        assert_eq!(try_filled(3, -1i32).ok(), Some(vec![-1, -1, -1]));
        assert!(matches!(CellPages::new(1 << 20, 1 << 20), Err(Error::Fallback)));
    }

    #[test]
    fn endpoint_filter_preserves_crossing_order_across_hit_pages() {
        let mut hits = Found::new(2);
        let end = 3 * HitPages::<sweep::Point>::SIZE + 1;
        for i in 0..end {
            hits.add(0, (i % 3 == 0).then_some(1), i as f64, 0.0);
        }
        hits.keep_pixels();
        let expected: Vec<_> = (0..end).step_by(3).map(|i| (i as i32, 0)).collect();
        assert_eq!(hits.points.iter().copied().collect::<Vec<_>>(), expected);
        assert_eq!(hits.points[HitPages::<sweep::Point>::SIZE], expected[HitPages::<sweep::Point>::SIZE]);
    }

    #[test]
    fn half_open_hot_pixels_are_routed_in_projection_order_in_every_octant() {
        for bx in -8i32..=8 {
            for by in -8i32..=8 {
                if (bx, by) == (0, 0) {
                    continue;
                }
                let (lx, hx, ly, hy) = (0.min(bx), 0.max(bx), 0.min(by), 0.max(by));
                let mut e = Edges::default();
                e.push(0, 0, bx, by, 2, -1, 19);
                let mut hits = Found::new(1);
                let mut expected = Vec::new();
                for x in lx..=hx {
                    for y in ly..=hy {
                        for _ in 0..2 {
                            hits.add(0, None, x as f64, y as f64);
                        }
                        if (x, y) == (0, 0) || (x, y) == (bx, by) {
                            continue;
                        }
                        // Independent four-corner definition of the half-open square.
                        let (l, b) = (x as f64 - 0.5, y as f64 - 0.5);
                        let side = |x, y| orient(0., 0., bx as f64, by as f64, x, y);
                        let corners = [side(l, b), side(l + 1., b), side(l + 1., b + 1.), side(l, b + 1.)];
                        if (corners.iter().any(|&v| v < 0.) && corners.iter().any(|&v| v > 0.))
                            || (corners[0] == 0. && (lx as f64) <= l && (ly as f64) <= b)
                        {
                            expected.push((x * bx + y * by, x, y));
                        }
                    }
                }
                expected.sort_unstable();
                let path = hot_pixels(&e, &hits).unwrap().edges::<1024>(&e).unwrap();
                assert_eq!(path.len(), expected.len() + 1);
                let mut previous = (0, 0);
                for (i, next) in expected.into_iter().map(|(_, x, y)| (x, y)).chain(std::iter::once((bx, by))).enumerate() {
                    assert_eq!(((path.x1[i], path.y1[i]), (path.x2[i], path.y2[i])), (previous, next), "{bx},{by}");
                    assert_eq!((path.c[i], path.s[i], path.t[i]), (2, -1, 19));
                    previous = next;
                }
            }
        }
    }

    #[test]
    fn sweep_certificates_agree_with_all_segment_pairs_on_lattice_graphs() {
        let mut random = 137u32;
        let mut coord = || {
            random = random.wrapping_mul(1664525).wrapping_add(1013904223);
            ((random >> 16) % 11) as i32 - 5
        };
        for size in (2..=12).cycle().take(2200) {
            let mut e = Edges::default();
            while e.len() < size {
                let (a, b) = ((coord(), coord()), (coord(), coord()));
                if a != b {
                    e.push(a.0, a.1, b.0, b.1, 0, 1, -1);
                }
            }
            let mut reference = Found::new(size);
            for i in 0..size {
                for j in i + 1..size {
                    pair(&e, &mut reference, i, j);
                }
            }
            let empty = Found::new(size);
            let planar = sweep::split::<1024>(&e, &empty, &[], 1, &|_| false, &mut Stats::default()).unwrap().is_some();
            assert_eq!(planar, reference.points.len == 0, "{:?} {:?}", e.x1, e.y1);
        }
    }

    #[test]
    fn js_number_helpers() {
        assert_eq!(js_round(2.5), 3.0);
        assert_eq!(js_round(-2.5), -2.0);
        assert_eq!(js_round(0.49999999999999994), 0.0);
        assert_eq!(js_round(-0.5), 0.0);
        assert_eq!(to_i32(4294967297.0), 1);
        assert_eq!(to_i32(-1.0), -1);
        assert_eq!(to_i32(2147483648.0), -2147483648);
    }

    #[test]
    fn polygon_minus_obstacle_has_a_hole() {
        let poly = square(0, 0, 1000);
        let hole = square(400, 400, 200);
        let task = Task {
            shapes: vec![Shape { cls: 0, sign: 1.0, ring: &poly, tags: None }, Shape { cls: 2, sign: 1.0, ring: &hole, tags: None }],
            k: 6, has_board: false, anchors: vec![&hole], remove_dead: false, min_area: 0.0, min_size: 0.0, morph: None, inside: 0,
        };
        let (isl, stats) = solve(&task).unwrap();
        assert_eq!(isl.len(), 1);
        assert_eq!(isl[0].holes.len(), 1);
        assert_eq!(isl[0].links, vec![0]);
        assert_eq!(stats.passes, 1);
        assert!(stats.faces.is_some());
    }

    fn task_of<'a>(shapes: &'a [(u32, f64, Vec<i32>)], k: usize, has_board: bool) -> Task<'a> {
        Task { shapes: shapes.iter().map(|(c, s, r)| Shape { cls: *c, sign: *s, ring: r, tags: None }).collect(),
            k, has_board, anchors: vec![], remove_dead: false, min_area: 0.0, min_size: 0.0, morph: None, inside: 0 }
    }

    // tests/fixtures/pour-fuzz/regressions.json seed-a4f45cfc: two outgoing edges in one half-plane
    // at a pinch vertex; trace took the far one and dropped every ring.
    #[test]
    fn pinch_vertex_rings_close() {
        let shapes = [(0, 1.0, vec![-1, 0, 15, 16, -1, 16]), (1, 1.0, vec![-1, 6, 10, 13, 3, 11]), (3, 1.0, vec![14, 7, 12, 11, 8, 13])];
        let (isl, stats) = solve(&task_of(&shapes, 7, true)).unwrap();
        assert_eq!(stats.broken_rings, 0);
        assert_eq!(isl.len(), 2);
    }

    // seed-3845cdb7: near-coincident slivers whose rounded crossings cascade; snap rounding settles them.
    #[test]
    fn cascading_crossings_are_snap_rounded() {
        let shapes = [(1, 1.0, vec![754, 119, 972, 90, 539, 71]), (4, 1.0, vec![558, 84, 920, 126, 602, 305]), (0, 1.0, vec![559, 84, 921, 126, 603, 305])];
        for blocked in [false, true] {
            let (_, stats) = solve_with(&task_of(&shapes, 7, true), blocked).unwrap();
            assert!(stats.passes > 12 && !stats.unresolved && stats.broken_rings == 0, "{stats:?}");
            assert!(stats.faces.is_some());
        }
    }

    // A fan of thin spokes through one small disk on a board-sized frame: crowded cells get
    // sub-grids (scalar loop only); the blocked and scalar paths still agree.
    #[test]
    fn crowded_cells_use_sub_grids() {
        let lim = 16_777_215;
        let mut shapes = vec![(0u32, 1.0, vec![-lim, -lim, lim, -lim, lim, lim, -lim, lim])];
        let mut s = 7u32;
        let mut rnd = || { s ^= s << 13; s ^= s >> 17; s ^= s << 5; s };
        for _ in 0..120 {
            let (cx, cy) = ((rnd() % 400) as f64 - 200.0, (rnd() % 400) as f64 - 200.0);
            let a = (rnd() % 3600) as f64 / 10.0 * core::f64::consts::PI / 180.0;
            let (c, sn, len, w) = (a.cos(), a.sin(), 60000.0, 3.0 + (rnd() % 4) as f64);
            let ring: Vec<i32> = [(0.0, -w / 2.0), (len, -w / 2.0), (len, w / 2.0), (0.0, w / 2.0)].iter()
                .flat_map(|&(u, v)| [js_round(cx + u * c - v * sn) as i32, js_round(cy + u * sn + v * c) as i32]).collect();
            shapes.push((2, 1.0, ring));
        }
        let t = task_of(&shapes, 6, false);
        let (a, sa) = solve_with(&t, false).unwrap();
        let (b, sb) = solve_with(&t, true).unwrap();
        assert_eq!(a, b);
        assert_eq!(sa, sb);
        assert_eq!(sa.broken_rings, 0);
        assert!(sa.edges > 10_000, "{sa:?}");
    }

    #[test]
    fn crossing_obstacles_split_and_dead_islands_go() {
        let poly = square(0, 0, 1000);
        // A bar across the polygon cuts it in two; an anchor touches only the left part.
        let bar = vec![480, -10, 520, -10, 520, 1010, 480, 1010];
        let anchor = square(10, 10, 5);
        let task = Task {
            shapes: vec![Shape { cls: 0, sign: 1.0, ring: &poly, tags: None }, Shape { cls: 2, sign: 1.0, ring: &bar, tags: None }],
            k: 6, has_board: false, anchors: vec![&anchor], remove_dead: true, min_area: 0.0, min_size: 0.0, morph: None, inside: 0,
        };
        let (isl, stats) = solve(&task).unwrap();
        assert_eq!(isl.len(), 1);
        assert_eq!(stats.dead_islands, 1);
        assert!(stats.passes >= 2);
    }

    /// The blocked loops (vector lanes in the simd128 module, their plain-Rust model here) give
    /// the scalar loops' islands and stats on random tasks full of crossings, shared and
    /// collinear edges, and on grids crowded enough that cells hold many candidates.
    #[test]
    fn blocked_loops_match_scalar() {
        let mut seed = 0x5eedu32;
        let mut int = |n: i32| { seed = seed.wrapping_mul(1664525).wrapping_add(1013904223); ((seed as f64 / 4294967296.0) * n as f64) as i32 };
        let (mut compared, mut copper) = (0, 0);
        for trial in 0..600 {
            let grid = [8, 40, 3000, 2_000_000, 16_000_000][trial % 5];
            let k = 6 + int(3) as usize;
            let mut rings: Vec<(u32, f64, Vec<i32>, Option<Vec<i32>>)> = vec![(0, 1.0, vec![0, 0, grid, 0, grid, grid, 0, grid], None)];
            if int(2) == 0 { rings.push((1, 1.0, vec![-1, -1, grid - 2, -1, grid - 2, grid + 1, -1, grid + 1], None)); }
            for _ in 0..int(40) {
                let (x, y, w, h) = (int(grid), int(grid), 1 + int(grid / 2), 1 + int(grid / 2));
                let mut r = Vec::new();
                match int(4) {
                    0 => r.extend([x, y, x + w, y, x + w, y + h, x, y + h]),
                    1 => for _ in 0..3 + int(5) { r.push(int(grid)); r.push(int(grid)); },
                    2 => { let n = 6 + int(30); let rad = 1 + int(grid / 3) as i64;
                        for i in 0..n { let a = 6.283 * i as f64 / n as f64;
                            r.push((x as f64 + rad as f64 * a.cos()).round() as i32); r.push((y as f64 + rad as f64 * a.sin()).round() as i32); } }
                    _ => r.extend([x, y, x + w, y, x + w, y + 1, x + 1, y + 1, x + 1, y + h, x, y + h]),
                }
                for v in r.iter_mut() { *v = (*v).clamp(-16_777_216, 16_777_216); }
                let tags = if int(3) == 0 { Some((0..r.len() / 2).map(|_| if int(2) == 0 { int(4) } else { -1 }).collect()) } else { None };
                rings.push(([2, 2, 3, 4, 5, 6, 7][int(7) as usize] % k as u32, if int(5) == 0 { -1.0 } else { 1.0 }, r, tags));
            }
            let anchors: Vec<Vec<i32>> = (0..int(5)).map(|_| { let (x, y) = (int(grid), int(grid)); vec![x, y, x + 1 + int(grid / 8), y, x, y + 1 + int(grid / 8)] }).collect();
            let task = Task {
                shapes: rings.iter().map(|(c, s, r, t)| Shape { cls: *c, sign: *s, ring: r, tags: t.as_deref() }).collect(),
                k, has_board: rings.get(1).is_some_and(|r| r.0 == 1), anchors: anchors.iter().map(|a| a.as_slice()).collect(),
                remove_dead: int(2) == 0, min_area: 0.0, min_size: 0.0, morph: None, inside: 0,
            };
            let (scalar, blocked) = (solve_with(&task, false), solve_with(&task, true));
            assert_eq!(scalar, blocked, "trial {trial}");
            compared += 1;
            if scalar.is_ok_and(|(isl, _)| !isl.is_empty()) { copper += 1; }
        }
        assert!(compared == 600 && copper > 150, "{copper} tasks with copper");
        // Rings of every length (both tails of the two-edge steps) and points on edges, at vertices,
        // inside and outside.
        for n in 0..12usize {
            let r: Vec<f64> = (0..n).flat_map(|i| { let a = 6.283 * i as f64 / n.max(1) as f64; [(100.0 * a.cos()).round(), (100.0 * a.sin()).round()] }).collect();
            for (px, py) in [(0.0, 0.0), (100.0, 0.0), (50.0, 0.0), (200.0, 5.0), (-100.0, 0.0), (99.0, 3.0), (0.0, 100.0)] {
                assert_eq!(point_in_ring(px, py, &r), RingIndex::new(&r).side(px, py, &r), "ring of {n}, ({px}, {py})");
            }
        }
    }

    #[test]
    fn refuses_bad_input() {
        let poly = square(0, 0, 10);
        let t = |cls, k| Task { shapes: vec![Shape { cls, sign: 1.0, ring: &poly, tags: None }], k, has_board: false, anchors: vec![], remove_dead: false, min_area: 0.0, min_size: 0.0, morph: None, inside: 0 };
        assert_eq!(solve(&t(6, 6)).err(), Some(Error::Invalid));
        assert_eq!(solve(&t(0, 3)).err(), Some(Error::Invalid));
        let big = square(0, 0, 20_000_000);
        let task = Task { shapes: vec![Shape { cls: 0, sign: 1.0, ring: &big, tags: None }], k: 6, has_board: false, anchors: vec![], remove_dead: false, min_area: 0.0, min_size: 0.0, morph: None, inside: 0 };
        assert_eq!(solve(&task).err(), Some(Error::Fallback));
        let tags = [1, 2];
        let task = Task { shapes: vec![Shape { cls: 0, sign: 1.0, ring: &poly, tags: Some(&tags) }], k: 6, has_board: false, anchors: vec![], remove_dead: false, min_area: 0.0, min_size: 0.0, morph: None, inside: 0 };
        assert_eq!(solve(&task).err(), Some(Error::Invalid));
    }

    // Remove Necks: two squares joined by a bar narrower than the template are cut apart; a wider
    // bar stays. Outlines Only leaves a band inside the boundary.
    #[test]
    fn necks_and_outlines() {
        let poly = vec![0, 0, 1000, 0, 1000, 400, 0, 400];
        let gap = |w: i32| (vec![480, -10, 520, -10, 520, 200 - w / 2, 480, 200 - w / 2], vec![480, 200 + w / 2, 520, 200 + w / 2, 520, 410, 480, 410]);
        // A 12-gon of narrowest half-width 20 (vertices at angle pi/12 + 2 pi i / 12, radius 20 / cos(pi / 12)).
        let tmpl = |r: f64| { let mut t = vec![0i32; 24]; let rr = r / (core::f64::consts::PI / 12.0).cos();
            for i in 0..6 { let a = core::f64::consts::PI / 12.0 + core::f64::consts::TAU * i as f64 / 12.0; let (x, y) = (js_round(rr * a.cos()) as i32, js_round(rr * a.sin()) as i32); t[2 * i] = x; t[2 * i + 1] = y; t[2 * (i + 6)] = -x; t[2 * (i + 6) + 1] = -y; } t };
        let (t, u) = (tmpl(20.0), tmpl(23.0));
        for (w, pieces) in [(30, 2), (60, 1)] {
            let (lo, hi) = gap(w);
            let task = Task { shapes: vec![Shape { cls: 0, sign: 1.0, ring: &poly, tags: None }, Shape { cls: 2, sign: 1.0, ring: &lo, tags: None }, Shape { cls: 2, sign: 1.0, ring: &hi, tags: None }],
                k: 6, has_board: false, anchors: vec![], remove_dead: false, min_area: 0.0, min_size: 0.0, morph: Some(Morph { mode: 1, t: &t, u: &u, keep: vec![] }), inside: 0 };
            let (isl, _) = solve(&task).unwrap();
            assert_eq!(isl.len(), pieces, "bar {w}");
        }
        let task = Task { shapes: vec![Shape { cls: 0, sign: 1.0, ring: &poly, tags: None }], k: 6, has_board: false, anchors: vec![], remove_dead: false,
            min_area: 0.0, min_size: 0.0, morph: Some(Morph { mode: 2, t: &t, u: &[], keep: vec![] }), inside: 0 };
        let (isl, _) = solve(&task).unwrap();
        assert_eq!(isl.len(), 1);
        assert_eq!(isl[0].holes.len(), 1);
        // The per-island steps on their own (erode, dilate) and the last overlay as a task of three
        // classes give the islands the one call gives: a plate with a square hole and a bar that
        // leaves a neck, Remove Necks.
        let hole = vec![200, 150, 300, 150, 300, 250, 200, 250];
        let (lo, hi) = gap(30);
        let cut = || vec![Shape { cls: 0, sign: 1.0, ring: &poly, tags: None }, Shape { cls: 2, sign: 1.0, ring: &lo, tags: None }, Shape { cls: 2, sign: 1.0, ring: &hi, tags: None },
            Shape { cls: 2, sign: 1.0, ring: &hole, tags: None }];
        let plain = |morph| Task { shapes: cut(), k: 6, has_board: false, anchors: vec![], remove_dead: false, min_area: 0.0, min_size: 0.0, morph, inside: 0 };
        let (whole, _) = solve(&plain(Some(Morph { mode: 1, t: &t, u: &u, keep: vec![] }))).unwrap();
        let (copper, _) = solve(&plain(None)).unwrap();
        let mut rings: Vec<(i32, &[i32], &[i32])> = Vec::new();
        for isl in &copper { rings.push((0, &isl.ring.ring, &isl.ring.tags)); for h in &isl.holes { rings.push((1, &h.ring, &h.tags)); } }
        let words = erode(&stage(&rings.iter().map(|&(c, r, _)| (c, r)).collect::<Vec<_>>(), &t, &u)).unwrap();
        // One island of the copper, its erosion in two pieces (the neck is gone), one closed hole (the
        // convex hole grown by T): Remove Necks leaves it out.
        let mut at = 0usize;
        let take = |at: &mut usize| { let n = words[*at] as usize; *at += 1; let r = &words[*at..*at + n]; *at += n; r };
        assert_eq!(copper.len(), 1);
        let pieces = words[at]; at += 1;
        assert_eq!(pieces, 2);
        let (mut eroded, mut closed): (Vec<(i32, &[i32])>, i32) = (Vec::new(), 0);
        for _ in 0..pieces { eroded.push((0, take(&mut at))); let holes = words[at]; at += 1; for _ in 0..holes { assert_eq!(words[at], 1); at += 1; let _grown_hole = take(&mut at); closed += 1; } }
        assert_eq!((closed, at), (1, words.len()));
        let grown = dilate(&stage(&eroded, &t, &u)).unwrap();
        let mut fin: Vec<Shape> = rings.iter().map(|&(_, r, t)| Shape { cls: 0, sign: 1.0, ring: r, tags: Some(t) }).collect();
        let mut at = 0usize;
        let mut added: Vec<&[i32]> = Vec::new();
        while at < grown.len() { let n = grown[at]; at += 1; for _ in 0..n { let len = grown[at] as usize; added.push(&grown[at + 1..at + 1 + len]); at += 1 + len; } }
        for r in &added { fin.push(Shape { cls: 1, sign: 1.0, ring: r, tags: None }); }
        let last = Task { shapes: fin, k: 3, has_board: false, anchors: vec![], remove_dead: false, min_area: 0.0, min_size: 0.0, morph: None, inside: 1 };
        assert_eq!(solve(&last).unwrap().0, whole);
        // The same plate as an island in the square hole of a frame, with the frame first and last in
        // the task: the neck goes there too, and the plate's copper is what it is alone.
        let (out, inn) = (vec![-300, -500, 1300, -500, 1300, 900, -300, 900], vec![-100, -300, -100, 700, 1100, 700, 1100, -300]);
        for frame_first in [true, false] {
            let frame = || vec![Shape { cls: 0, sign: 1.0, ring: &out, tags: None }, Shape { cls: 0, sign: 1.0, ring: &inn, tags: None }];
            let mut shapes = if frame_first { frame() } else { Vec::new() };
            shapes.extend(cut());
            if !frame_first { shapes.extend(frame()); }
            let (both, _) = solve(&Task { shapes, ..plain(Some(Morph { mode: 1, t: &t, u: &u, keep: vec![] })) }).unwrap();
            assert_eq!(both.len(), 1 + whole.len(), "frame first: {frame_first}");
            assert!(whole.iter().all(|isl| both.contains(isl)), "frame first: {frame_first}");
        }
        // The three-class predicate takes exactly three classes and no shaping of its own.
        assert!(matches!(solve(&Task { k: 6, ..solve_shell(&poly, 1) }), Err(Error::Invalid)));
        assert!(matches!(solve(&Task { inside: 3, ..solve_shell(&poly, 0) }), Err(Error::Invalid)));
        assert!(matches!(erode(&stage(&[(1, &poly[..])], &t, &u)), Err(Error::Invalid)));
    }

    fn stage<'a>(list: &[(i32, &'a [i32])], t: &'a [i32], u: &'a [i32]) -> Task<'a> {
        Task { shapes: list.iter().map(|&(c, r)| Shape { cls: c as u32, sign: 1.0, ring: r, tags: None }).collect(), k: 2, has_board: false, anchors: vec![],
            remove_dead: false, min_area: 0.0, min_size: 0.0, morph: Some(Morph { mode: 1, t, u, keep: vec![] }), inside: 0 }
    }

    fn solve_shell(ring: &[i32], inside: u32) -> Task<'_> {
        Task { shapes: vec![Shape { cls: 0, sign: 1.0, ring, tags: None }], k: if inside == 0 { 6 } else { 3 }, has_board: false, anchors: vec![], remove_dead: false, min_area: 0.0, min_size: 0.0, morph: None, inside }
    }

    #[test]
    fn box_tree_matches_naive_on_clustered_nested_and_edge_cases() {
        // Empty and single-box cases.
        let empty = BoxTree::new(&[]);
        let mut out = Vec::new();
        empty.query(&[0.0, 0.0, 1.0, 1.0], &mut out);
        assert!(out.is_empty());
        assert!(!empty.any(&[0.0, 0.0, 1.0, 1.0], |_| true));

        // Giant board box + nested concentric boxes + dense BGA cluster + non-finite boxes.
        let mut boxes = vec![
            [0.0, 0.0, 10_000_000.0, 10_000_000.0],
            [f64::NAN, 0.0, 1.0, 1.0],
            [0.0, 0.0, f64::INFINITY, 1.0],
        ];
        for i in 1..=64 {
            let s = i as f64 * 1000.0;
            boxes.push([s, s, 10_000_000.0 - s, 10_000_000.0 - s]);
        }
        let mut seed = 42u32;
        let mut rnd = || { seed = seed.wrapping_mul(1664525).wrapping_add(1013904223); seed >> 8 };
        for _ in 0..400 {
            let x = 50_000.0 + (rnd() % 500) as f64;
            let y = 50_000.0 + (rnd() % 500) as f64;
            let w = (rnd() % 10) as f64;
            let h = (rnd() % 10) as f64;
            boxes.push([x, y, x + w, y + h]);
        }
        let tree = BoxTree::new(&boxes);
        // Strictly O(N) storage: items <= N and leaves hold at least LEAF/2 + 1 items.
        assert!(tree.items.len() <= boxes.len());
        assert!(tree.nodes.len() <= 4 * boxes.len().div_ceil(BoxTree::LEAF));

        let queries = [
            [50_100.0, 50_100.0, 50_120.0, 50_120.0],
            [50_250.0, 50_250.0, 50_250.0, 50_250.0],
            [-5.0, -5.0, -1.0, -1.0],
            [0.0, 0.0, 10_000_000.0, 10_000_000.0],
            [f64::NAN, 0.0, 1.0, 1.0],
        ];
        for q in queries {
            tree.query(&q, &mut out);
            let q_finite = BoxTree::finite(&q);
            let want_ov: Vec<u32> = (0..boxes.len() as u32).filter(|&k| {
                !q_finite || !BoxTree::finite(&boxes[k as usize]) || BoxTree::overlaps(&boxes[k as usize], &q)
            }).collect();
            // Every overlapping box must appear in `out` in strictly ascending order.
            assert!(out.windows(2).all(|w| w[0] < w[1]));
            let got_ov: Vec<u32> = out.iter().copied().filter(|&k| {
                !q_finite || !BoxTree::finite(&boxes[k as usize]) || BoxTree::overlaps(&boxes[k as usize], &q)
            }).collect();
            assert_eq!(got_ov, want_ov);

            tree.query_containing(&q, &mut out);
            let want_ct: Vec<u32> = (0..boxes.len() as u32).filter(|&k| {
                !q_finite || !BoxTree::finite(&boxes[k as usize]) || contains(&boxes[k as usize], &q)
            }).collect();
            assert!(out.windows(2).all(|w| w[0] < w[1]));
            let got_ct: Vec<u32> = out.iter().copied().filter(|&k| {
                !q_finite || !BoxTree::finite(&boxes[k as usize]) || contains(&boxes[k as usize], &q)
            }).collect();
            assert_eq!(got_ct, want_ct);

            for target in [0usize, 1, 200, boxes.len() - 1] {
                let got_any = tree.any(&q, |k| k == target && (!q_finite || !BoxTree::finite(&boxes[k]) || BoxTree::overlaps(&boxes[k], &q)));
                let want_any = want_ov.contains(&(target as u32));
                assert_eq!(got_any, want_any);
            }
        }
    }

    #[test]
    fn islands_concentric_and_equal_area_ties_match_naive() {
        let rect = |x0: f64, y0: f64, x1: f64, y1: f64, cw: bool| -> Vec<f64> {
            if cw { vec![x0, y0, x0, y1, x1, y1, x1, y0] } else { vec![x0, y0, x1, y0, x1, y1, x0, y1] }
        };
        let mut rings = Vec::new();
        // 400 concentric rings (200 outers + 200 holes) sharing the exact same centroid (0, 0).
        for i in 0..400usize {
            let s = (400 - i) as f64 * 10.0;
            rings.push(Traced { ring: rect(-s, -s, s, s, i % 2 == 1), tags: vec![-1; 4] });
        }
        // Equal-area duplicate outers: tie-breaking must assign the hole to the FIRST outer.
        rings.push(Traced { ring: rect(10000.0, 10000.0, 10100.0, 10100.0, false), tags: vec![-1; 4] });
        rings.push(Traced { ring: rect(10000.0, 10000.0, 10100.0, 10100.0, false), tags: vec![-1; 4] });
        rings.push(Traced { ring: rect(10020.0, 10020.0, 10080.0, 10080.0, true), tags: vec![-1; 4] });

        let out = islands(rings);
        assert_eq!(out.len(), 202);
        // Every concentric outer gets its exact immediate inner hole.
        for i in 0..200 {
            assert_eq!(out[i].holes.len(), 1, "concentric outer {i}");
            let expected_s = (400 - (2 * i + 1)) as f64 * 10.0;
            assert_eq!(out[i].holes[0].bx, [-expected_s, -expected_s, expected_s, expected_s]);
        }
        // First equal-area duplicate outer gets the hole; second gets none.
        assert_eq!(out[200].holes.len(), 1);
        assert_eq!(out[201].holes.len(), 0);
    }
}
