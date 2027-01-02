//! Zero-dependency KiCad S-expression parser and tape encoder.
//!
//! Parses raw UTF-8 `.kicad_pcb`, `.kicad_sch`, `.kicad_sym`, `.kicad_mod`, and `.kicad_dru`
//! bytes into a compact `u32` node tape, a bounded-probe O(1)-interned UTF-8 string pool
//! (with UTF-16 offsets for single-call JS decoding), and flat `f64`/`u32` typed-array pools
//! populated by `crate::kicad_fast` for high-volume geometry (`pts`/`xy`, `fp_line`, `segment`,
//! `via`).
//!
//! Error semantics match `app/shared/parsers/sexpr.js` exactly (depth, list count, merge
//! conflict markers, unbalanced parentheses with UTF-16 offset, truncated files, comments,
//! and KiCad string escapes). Every dynamic allocation is fallible (`try_reserve`) so hostile
//! or huge inputs return `ParseError::Fallback` rather than trapping the WebAssembly instance.

use crate::kicad_fast::{try_fast_fp_line, try_fast_pts, try_fast_segment, try_fast_via};

pub const MAX_BYTES: usize = 512 * 1024 * 1024;
pub const MAX_DEPTH: usize = 256;
pub const MAX_LISTS: usize = 20_000_000;

/// Fast-path feature flags passed from JS.
pub const FLAG_FAST_PTS: u32 = 1;
pub const FLAG_FAST_PCB: u32 = 2;
pub const FLAG_STRIP_BOM: u32 = 4;

/// Tape node tags (top 3 bits of each node header word).
pub const TAG_ATOM: u32 = 0;
pub const TAG_LIST: u32 = 1;
pub const TAG_PTS_F64: u32 = 2;
pub const TAG_FP_LINE_RUN: u32 = 3;
pub const TAG_SEG_RUN: u32 = 4;
pub const TAG_VIA_RUN: u32 = 5;

pub const PAYLOAD_MASK: u32 = 0x1FFF_FFFF;
pub const NONE_ID: u32 = u32::MAX;

/// Header length (in `u32` words) at the start of `tape`:
/// `[tape_start, str_count, fp_line_count, seg_count, via_count, pts_f64_len]`.
pub const HEADER_WORDS: usize = 6;

/// Flat typed-array u32 strides shared with `engine/bridge.js` and `kicad-pcb-fast.js`.
pub const SEG_U32_STRIDE: usize = 6;
pub const VIA_U32_STRIDE: usize = 7;

/// Bit flags for fast `segment` and `via` records.
pub const REC_FLAG_LOCKED: u32 = 1;
pub const REC_FLAG_MICRO: u32 = 2;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParseError {
    /// Invalid UTF-8, oversized byte length, or allocation/capacity refusal: let the JS fallback handle it.
    Fallback,
    TooDeep,
    TooManyLists,
    UnbalancedParen(u32),
    EndedEarly,
    Conflict,
    NotSingleList,
}

impl ParseError {
    pub fn code(&self) -> i32 {
        match self {
            ParseError::Fallback => -2,
            ParseError::TooDeep => -11,
            ParseError::TooManyLists => -12,
            ParseError::UnbalancedParen(_) => -13,
            ParseError::EndedEarly => -14,
            ParseError::Conflict => -15,
            ParseError::NotSingleList => -16,
        }
    }
}

pub struct ParsedOutput {
    /// Header (6 words) followed by encoded S-expression tape.
    pub tape: Vec<u32>,
    /// Concatenated valid UTF-8 bytes of all strings.
    pub str_bytes: Vec<u8>,
    /// UTF-16 code unit offsets into decoded `str_bytes` (length = str_count + 1).
    pub str_offsets: Vec<u32>,
    /// Flat `[x0, y0, x1, y1, ...]` coordinates for `TAG_PTS_F64`.
    pub pts_f64: Vec<f64>,
    /// Flat `[x1, y1, x2, y2, width, ...]` for `TAG_FP_LINE_RUN`.
    pub fp_lines_f64: Vec<f64>,
    /// Flat `[layer_str_id, ...]` (stride 1) for `TAG_FP_LINE_RUN`.
    pub fp_lines_u32: Vec<u32>,
    /// Flat `[x1, y1, x2, y2, width, ...]` for `TAG_SEG_RUN`.
    pub segs_f64: Vec<f64>,
    /// Flat `[sib_idx, layer_id, net_a_id, net_b_id, uuid_id, flags, ...]` (`SEG_U32_STRIDE`).
    pub segs_u32: Vec<u32>,
    /// Flat `[x, y, size, drill, ...]` for `TAG_VIA_RUN`.
    pub vias_f64: Vec<f64>,
    /// Flat `[sib_idx, layer_a_id, layer_b_id, net_a_id, net_b_id, uuid_id, flags, ...]` (`VIA_U32_STRIDE`).
    pub vias_u32: Vec<u32>,
}

#[inline]
pub(crate) fn try_push<T>(v: &mut Vec<T>, val: T) -> Result<(), ParseError> {
    if v.len() == v.capacity() {
        v.try_reserve(1).map_err(|_| ParseError::Fallback)?;
    }
    v.push(val);
    Ok(())
}

#[inline]
pub(crate) fn try_extend<T: Copy>(v: &mut Vec<T>, slice: &[T]) -> Result<(), ParseError> {
    if v.capacity() - v.len() < slice.len() {
        v.try_reserve(slice.len()).map_err(|_| ParseError::Fallback)?;
    }
    v.extend_from_slice(slice);
    Ok(())
}

pub(crate) fn try_vec_cap<T>(cap: usize) -> Result<Vec<T>, ParseError> {
    let mut v = Vec::new();
    v.try_reserve(cap).map_err(|_| ParseError::Fallback)?;
    Ok(v)
}

pub(crate) fn try_vec_zeroed<T: Copy>(len: usize, zero: T) -> Result<Vec<T>, ParseError> {
    let mut v = Vec::new();
    v.try_reserve_exact(len).map_err(|_| ParseError::Fallback)?;
    v.resize(len, zero);
    Ok(v)
}

const MAX_INTERN_LEN: usize = 64;
const MAX_PROBES: usize = 8;

#[inline]
fn is_uuid_like(s: &[u8]) -> bool {
    s.len() == 36 && s[8] == b'-' && s[13] == b'-' && s[18] == b'-' && s[23] == b'-'
}

/// Murmur3 32-bit avalanche finalizer for uniform slot distribution.
#[inline]
fn fmix32(mut h: u32) -> u32 {
    h ^= h >> 16;
    h = h.wrapping_mul(0x85EB_CA6B);
    h ^= h >> 13;
    h = h.wrapping_mul(0xC2B2_AE35);
    h ^ (h >> 16)
}

/// Derives a per-input hash seed from length and sample bytes so adaptive collision inputs
/// cannot systematically defeat the bounded-probe intern cache.
fn input_seed(src: &[u8]) -> u32 {
    let n = src.len();
    let mut h = (n as u32) ^ 0x9E37_79B9;
    if n > 0 {
        for &idx in &[0, n / 4, n / 2, (3 * n) / 4, n - 1] {
            h = h.rotate_left(7) ^ (src[idx] as u32).wrapping_mul(0x27D4_EB2D);
        }
    }
    fmix32(h)
}

#[inline]
fn hash_bytes(s: &[u8], seed: u32) -> u32 {
    let mut h = seed ^ (s.len() as u32).wrapping_mul(0x9E37_79B1);
    for &b in s {
        h ^= b as u32;
        h = h.wrapping_mul(0x0100_0193);
    }
    fmix32(h)
}

#[derive(Clone, Copy)]
struct InternSlot {
    /// Stored as `str_id + 1`; `0` means empty.
    str_id: u32,
    byte_start: u32,
    byte_len: u16,
}

impl InternSlot {
    const EMPTY: Self = Self { str_id: 0, byte_start: 0, byte_len: 0 };
}

/// Strict O(1) worst-case bounded-probe string intern cache.
/// Eliminates both unbounded linear probing (HashDoS) and per-string `byte_offsets` / `grow_table`.
struct StringPool {
    bytes: Vec<u8>,
    offsets: Vec<u32>, // UTF-16 code unit offsets (len = count + 1)
    table: Vec<InternSlot>,
    seed: u32,
    utf16_len: u32,
}

impl StringPool {
    fn new(src: &[u8]) -> Result<Self, ParseError> {
        let cap_hint = (src.len() / 24).clamp(64, 65536);
        let mut offsets = try_vec_cap(cap_hint + 1)?;
        offsets.push(0);
        let table_len = (src.len() / 64).next_power_of_two().clamp(64, 32768);
        Ok(Self {
            bytes: try_vec_cap((cap_hint * 8).min(256 * 1024))?,
            offsets,
            table: try_vec_zeroed(table_len, InternSlot::EMPTY)?,
            seed: input_seed(src),
            utf16_len: 0,
        })
    }

    #[inline]
    fn count(&self) -> u32 {
        (self.offsets.len() - 1) as u32
    }

    fn push_raw(&mut self, s: &[u8]) -> Result<(u32, u32), ParseError> {
        let id = self.count();
        if id > PAYLOAD_MASK {
            return Err(ParseError::Fallback);
        }
        let delta = if s.is_ascii() {
            u32::try_from(s.len()).map_err(|_| ParseError::Fallback)?
        } else {
            utf16_len_of_valid_utf8(s)?
        };
        let byte_start = u32::try_from(self.bytes.len()).map_err(|_| ParseError::Fallback)?;
        let next_utf16 = self.utf16_len.checked_add(delta).ok_or(ParseError::Fallback)?;
        let next_bytes = self.bytes.len().checked_add(s.len()).ok_or(ParseError::Fallback)?;
        let _ = u32::try_from(next_bytes).map_err(|_| ParseError::Fallback)?;
        try_extend(&mut self.bytes, s)?;
        try_push(&mut self.offsets, next_utf16)?;
        self.utf16_len = next_utf16;
        Ok((id, byte_start))
    }

    fn intern(&mut self, s: &[u8]) -> Result<u32, ParseError> {
        // Unique 36-char UUIDs and long strings bypass the cache to avoid polluting hot slots.
        if s.len() > MAX_INTERN_LEN || is_uuid_like(s) {
            return Ok(self.push_raw(s)?.0);
        }
        let mask = self.table.len() - 1;
        let base = (hash_bytes(s, self.seed) as usize) & mask;
        for step in 0..MAX_PROBES {
            let idx = (base + step) & mask;
            let slot = self.table[idx];
            if slot.str_id == 0 {
                let (id, byte_start) = self.push_raw(s)?;
                self.table[idx] = InternSlot { str_id: id + 1, byte_start, byte_len: s.len() as u16 };
                return Ok(id);
            }
            if slot.byte_len as usize == s.len() {
                let a = slot.byte_start as usize;
                if &self.bytes[a..a + s.len()] == s {
                    return Ok(slot.str_id - 1);
                }
            }
        }
        // Probe cap reached: emit directly and replace the base slot (strictly O(1) worst case).
        let (id, byte_start) = self.push_raw(s)?;
        self.table[base] = InternSlot { str_id: id + 1, byte_start, byte_len: s.len() as u16 };
        Ok(id)
    }

    #[inline]
    fn intern_opt(&mut self, s: Option<&[u8]>) -> Result<u32, ParseError> {
        match s {
            Some(v) => self.intern(v),
            None => Ok(NONE_ID),
        }
    }

    #[inline]
    fn push_opt(&mut self, s: Option<&[u8]>) -> Result<u32, ParseError> {
        match s {
            Some(v) => Ok(self.push_raw(v)?.0),
            None => Ok(NONE_ID),
        }
    }
}

#[inline]
fn utf16_len_of_valid_utf8(bytes: &[u8]) -> Result<u32, ParseError> {
    let mut n = 0u64;
    for &b in bytes {
        if (b & 0xC0) != 0x80 {
            n += if b >= 0xF0 { 2 } else { 1 };
        }
    }
    u32::try_from(n).map_err(|_| ParseError::Fallback)
}

#[inline]
fn starts_line(src: &[u8], mut i: usize) -> bool {
    while i > 0 {
        i -= 1;
        let c = src[i];
        if c == b'\n' {
            return true;
        }
        if c > 32 {
            return false;
        }
    }
    true
}

#[cold]
fn skip_ws_and_comments_slow(src: &[u8], pos: &mut usize) {
    let n = src.len();
    let mut i = *pos;
    while i < n {
        let c = src[i];
        if c <= 32 {
            i += 1;
        } else if c == b'#' && starts_line(src, i) {
            i += 1;
            while i < n && src[i] != b'\n' {
                i += 1;
            }
            if i < n {
                i += 1;
            }
        } else {
            break;
        }
    }
    *pos = i;
}

#[inline]
pub(crate) fn skip_ws_fast(src: &[u8], pos: &mut usize) {
    let n = src.len();
    let mut i = *pos;
    while i < n && src[i] <= 32 {
        i += 1;
    }
    *pos = i;
    if i < n && src[i] == b'#' {
        skip_ws_and_comments_slow(src, pos);
    }
}

/// Scans a bare atom from `start` until whitespace or a parenthesis delimiter.
#[inline]
pub(crate) fn scan_bare_atom(src: &[u8], mut i: usize) -> usize {
    let n = src.len();
    while i < n {
        let x = src[i];
        if x <= 32 || x == b'(' || x == b')' {
            break;
        }
        i += 1;
    }
    i
}

#[inline]
pub(crate) fn is_conflict_atom(s: &[u8]) -> bool {
    s.len() == 7 && (s == b"<<<<<<<" || s == b">>>>>>>")
}

/// Peeks the bare head atom of a list starting at `src[pos] == b'('` without mutating `pos`.
#[inline]
fn peek_list_head(src: &[u8], pos: usize) -> Option<(&[u8], usize)> {
    let mut p = pos + 1;
    skip_ws_fast(src, &mut p);
    let c = *src.get(p)?;
    if c == b'(' || c == b')' || c == b'"' {
        return None;
    }
    let j = scan_bare_atom(src, p);
    Some((&src[p..j], j))
}

#[inline]
fn is_hex_digit(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[inline]
fn push_latin1_as_utf8(buf: &mut Vec<u8>, v: u8) -> Result<(), ParseError> {
    if v < 0x80 {
        try_push(buf, v)
    } else {
        try_extend(buf, &[0xC0 | (v >> 6), 0x80 | (v & 0x3F)])
    }
}

/// Parses a quoted string starting at `src[*pos] == b'"'`.
/// Returns a zero-copy slice into `src` when there are no escapes, else writes into `buf`.
fn parse_quoted<'a>(
    src: &'a [u8],
    pos: &mut usize,
    buf: &'a mut Vec<u8>,
) -> Result<&'a [u8], ParseError> {
    let n = src.len();
    let start = *pos + 1;
    let mut j = start;
    while j < n {
        let d = src[j];
        if d == b'"' || d == b'\\' {
            break;
        }
        j += 1;
    }
    if j >= n {
        return Err(ParseError::EndedEarly);
    }
    if src[j] == b'"' {
        *pos = j + 1;
        return Ok(&src[start..j]);
    }
    buf.clear();
    try_extend(buf, &src[start..j])?;
    loop {
        if j >= n {
            return Err(ParseError::EndedEarly);
        }
        let d = src[j];
        if d == b'"' {
            *pos = j + 1;
            return Ok(buf.as_slice());
        }
        if d == b'\\' {
            j += 1;
            if j >= n {
                try_push(buf, b'\\')?;
                continue;
            }
            let e = src[j];
            let simple = match e {
                b'"' => Some(b'"'),
                b'\\' => Some(b'\\'),
                b'a' => Some(0x07),
                b'b' => Some(0x08),
                b'f' => Some(0x0C),
                b'n' => Some(b'\n'),
                b'r' => Some(b'\r'),
                b't' => Some(b'\t'),
                b'v' => Some(0x0B),
                _ => None,
            };
            if let Some(ch) = simple {
                try_push(buf, ch)?;
                j += 1;
                continue;
            }
            if e == b'x' {
                if let Some(h1) = src.get(j + 1).copied().and_then(is_hex_digit) {
                    let (val, adv) = if let Some(h2) = src.get(j + 2).copied().and_then(is_hex_digit) {
                        ((h1 << 4) | h2, 3)
                    } else {
                        (h1, 2)
                    };
                    push_latin1_as_utf8(buf, val)?;
                    j += adv;
                    continue;
                }
            } else if (b'0'..=b'7').contains(&e) {
                let mut val = (e - b'0') as u32;
                let mut adv = 1usize;
                for k in 1..3 {
                    if let Some(&b) = src.get(j + k) {
                        if (b'0'..=b'7').contains(&b) {
                            val = (val << 3) | ((b - b'0') as u32);
                            adv += 1;
                            continue;
                        }
                    }
                    break;
                }
                push_latin1_as_utf8(buf, (val & 0xFF) as u8)?;
                j += adv;
                continue;
            }
            try_push(buf, b'\\')?;
            continue;
        }
        let k = j;
        while j < n {
            let x = src[j];
            if x == b'"' || x == b'\\' {
                break;
            }
            j += 1;
        }
        try_extend(buf, &src[k..j])?;
    }
}

/// Exact powers of 10 in IEEE-754 `f64` (10^0 ..= 10^22 are all exact).
const POW10: [f64; 23] = [
    1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11,
    1e12, 1e13, 1e14, 1e15, 1e16, 1e17, 1e18, 1e19, 1e20, 1e21, 1e22,
];

/// Exact single-rounding decimal `f64` parser without `core::num::dec2flt` tables.
/// Handles all finite KiCad decimal numbers (<= 15 significant digits and net exponent in
/// `-22..=22`, matching IEEE-754 `Number(s)` bit-for-bit); returns `None` for wider mantissas
/// or exponents so the caller atomically rewinds to the general S-expr tape.
#[inline]
pub fn parse_strict_f64(bytes: &[u8]) -> Option<f64> {
    let n = bytes.len();
    if n == 0 {
        return None;
    }
    let mut i = 0usize;
    let neg = match bytes[0] {
        b'-' => { i = 1; true }
        b'+' => { i = 1; false }
        _ => false,
    };
    if i >= n {
        return None;
    }
    let mut mant: u64 = 0;
    let mut sig_digits: usize = 0;
    let mut any_digit = false;
    let mut seen_dot = false;
    let mut frac_digits: i32 = 0;
    let mut exp: i32 = 0;
    let mut trailing_zeros: i32 = 0;

    while i < n {
        let b = bytes[i];
        if b.is_ascii_digit() {
            any_digit = true;
            let d = (b - b'0') as u64;
            if mant == 0 && d == 0 {
                // Leading zeros (integer or fractional) do not add significant digits.
            } else if d == 0 {
                trailing_zeros = trailing_zeros.checked_add(1)?;
            } else {
                while trailing_zeros > 0 {
                    sig_digits += 1;
                    if sig_digits > 15 {
                        return None;
                    }
                    mant *= 10;
                    trailing_zeros -= 1;
                }
                sig_digits += 1;
                if sig_digits > 15 {
                    return None;
                }
                mant = mant * 10 + d;
            }
            if seen_dot {
                frac_digits = frac_digits.checked_add(1)?;
            }
            i += 1;
        } else if b == b'.' && !seen_dot {
            seen_dot = true;
            i += 1;
        } else if b == b'e' || b == b'E' {
            i += 1;
            let exp_neg = if i < n && bytes[i] == b'-' {
                i += 1;
                true
            } else {
                if i < n && bytes[i] == b'+' {
                    i += 1;
                }
                false
            };
            let exp_start = i;
            let mut mag: i32 = 0;
            while i < n && bytes[i].is_ascii_digit() {
                mag = mag.saturating_mul(10).saturating_add((bytes[i] - b'0') as i32);
                i += 1;
            }
            if i == exp_start || i != n {
                return None;
            }
            exp = if exp_neg { -mag } else { mag };
            break;
        } else {
            return None;
        }
    }
    if !any_digit {
        return None;
    }
    if mant == 0 {
        return Some(if neg { -0.0 } else { 0.0 });
    }
    let net_exp = exp.checked_add(trailing_zeros)?.checked_sub(frac_digits)?;
    if !(-22..=22).contains(&net_exp) {
        return None;
    }
    let mut v = if net_exp == 0 {
        mant as f64
    } else if net_exp > 0 {
        (mant as f64) * POW10[net_exp as usize]
    } else {
        (mant as f64) / POW10[(-net_exp) as usize]
    };
    if neg {
        v = -v;
    }
    Some(v)
}

/// Fast UTF-8 validation: scans 8 bytes at a time for ASCII (common case for KiCad files),
/// delegating to `core::str::from_utf8` only from the first non-ASCII byte.
fn is_valid_utf8(raw: &[u8]) -> bool {
    let mut i = 0usize;
    let n = raw.len();
    while i + 8 <= n {
        let word = u64::from_ne_bytes([
            raw[i], raw[i + 1], raw[i + 2], raw[i + 3],
            raw[i + 4], raw[i + 5], raw[i + 6], raw[i + 7],
        ]);
        if (word & 0x8080_8080_8080_8080) != 0 {
            return core::str::from_utf8(&raw[i..]).is_ok();
        }
        i += 8;
    }
    while i < n {
        if raw[i] >= 0x80 {
            return core::str::from_utf8(&raw[i..]).is_ok();
        }
        i += 1;
    }
    true
}

struct Frame {
    header_pos: usize,
    child_count: u32,
    sib_count: u32, // 1-based sibling count of children (excluding the list head at child_count == 0)
    last_run_pos: usize,
    last_run_tag: u32,
    is_footprint: bool,
}

#[inline]
fn bump_parent(parent: &mut Frame) -> Result<(), ParseError> {
    if parent.child_count > 0 {
        parent.sib_count = parent.sib_count.checked_add(1).ok_or(ParseError::Fallback)?;
    }
    parent.child_count = parent.child_count.checked_add(1).ok_or(ParseError::Fallback)?;
    parent.last_run_tag = 0;
    Ok(())
}

#[inline]
fn emit_or_coalesce_run(
    tape: &mut Vec<u32>,
    parent: &mut Frame,
    tag: u32,
    item_idx: u32,
) -> Result<(), ParseError> {
    parent.sib_count = parent.sib_count.checked_add(1).ok_or(ParseError::Fallback)?;
    if parent.last_run_tag == tag {
        let cur_count = tape[parent.last_run_pos] & PAYLOAD_MASK;
        if cur_count < PAYLOAD_MASK {
            tape[parent.last_run_pos] = (tag << 29) | (cur_count + 1);
            return Ok(());
        }
    }
    parent.child_count = parent.child_count.checked_add(1).ok_or(ParseError::Fallback)?;
    parent.last_run_pos = tape.len();
    parent.last_run_tag = tag;
    try_extend(tape, &[(tag << 29) | 1, item_idx])
}

struct Parser<'a> {
    src: &'a [u8],
    pos: usize,
    lists: usize,
    fast_pts: bool,
    fast_pcb: bool,
    root_is_pcb: bool,
    tape: Vec<u32>,
    pool: StringPool,
    pts_f64: Vec<f64>,
    fp_lines_f64: Vec<f64>,
    fp_lines_u32: Vec<u32>,
    segs_f64: Vec<f64>,
    segs_u32: Vec<u32>,
    vias_f64: Vec<f64>,
    vias_u32: Vec<u32>,
    frames: Vec<Frame>,
    str_scratch: Vec<u8>,
    last_fp_layer: (&'a [u8], u32),
}

impl<'a> Parser<'a> {
    fn new(src: &'a [u8], flags: u32) -> Result<Self, ParseError> {
        let mut tape = try_vec_cap((src.len() / 8).clamp(64, 1 << 20))?;
        try_extend(&mut tape, &[0u32; HEADER_WORDS])?;
        Ok(Self {
            src,
            pos: 0,
            lists: 0,
            fast_pts: (flags & FLAG_FAST_PTS) != 0,
            fast_pcb: (flags & FLAG_FAST_PCB) != 0,
            root_is_pcb: false,
            tape,
            pool: StringPool::new(src)?,
            pts_f64: Vec::new(),
            fp_lines_f64: Vec::new(),
            fp_lines_u32: Vec::new(),
            segs_f64: Vec::new(),
            segs_u32: Vec::new(),
            vias_f64: Vec::new(),
            vias_u32: Vec::new(),
            frames: try_vec_cap(32)?,
            str_scratch: try_vec_cap(128)?,
            last_fp_layer: (&[], NONE_ID),
        })
    }

    fn try_fast_record(&mut self, head: &[u8], after_head: usize) -> Result<bool, ParseError> {
        let depth = self.frames.len();
        if self.fast_pts && head == b"pts" {
            if let Some((count, f64_off)) =
                try_fast_pts(self.src, after_head, &mut self.pos, depth, &mut self.lists, &mut self.pts_f64)?
            {
                let parent = self.frames.last_mut().ok_or(ParseError::Fallback)?;
                bump_parent(parent)?;
                try_extend(&mut self.tape, &[(TAG_PTS_F64 << 29) | count, f64_off])?;
                return Ok(true);
            }
            return Ok(false);
        }
        if !self.fast_pcb || !self.root_is_pcb {
            return Ok(false);
        }
        if depth == 2 && self.frames[1].is_footprint && self.frames[1].child_count >= 2 && head == b"fp_line" {
            let Some(rec) = try_fast_fp_line(self.src, after_head, &mut self.pos, depth, &mut self.lists) else {
                return Ok(false);
            };
            let layer_id = if self.last_fp_layer.1 != NONE_ID && self.last_fp_layer.0 == rec.layer {
                self.last_fp_layer.1
            } else {
                let id = self.pool.intern(rec.layer)?;
                self.last_fp_layer = (rec.layer, id);
                id
            };
            let item_idx = u32::try_from(self.fp_lines_u32.len()).map_err(|_| ParseError::Fallback)?;
            try_extend(&mut self.fp_lines_f64, &[rec.x1, rec.y1, rec.x2, rec.y2, rec.width])?;
            try_push(&mut self.fp_lines_u32, layer_id)?;
            let parent = self.frames.last_mut().ok_or(ParseError::Fallback)?;
            emit_or_coalesce_run(&mut self.tape, parent, TAG_FP_LINE_RUN, item_idx)?;
            return Ok(true);
        }
        if depth == 1 && head == b"segment" {
            let Some(rec) = try_fast_segment(self.src, after_head, &mut self.pos, depth, &mut self.lists) else {
                return Ok(false);
            };
            let layer_id = self.pool.intern(rec.layer)?;
            let net_a_id = self.pool.intern_opt(rec.net_a)?;
            let net_b_id = self.pool.intern_opt(rec.net_b)?;
            let uuid_id = self.pool.push_opt(rec.uuid)?;
            let item_idx = u32::try_from(self.segs_u32.len() / SEG_U32_STRIDE).map_err(|_| ParseError::Fallback)?;
            let sib_idx = self.frames[0].sib_count;
            try_extend(&mut self.segs_f64, &[rec.x1, rec.y1, rec.x2, rec.y2, rec.width])?;
            try_extend(&mut self.segs_u32, &[sib_idx, layer_id, net_a_id, net_b_id, uuid_id, rec.flags])?;
            let parent = self.frames.last_mut().ok_or(ParseError::Fallback)?;
            emit_or_coalesce_run(&mut self.tape, parent, TAG_SEG_RUN, item_idx)?;
            return Ok(true);
        }
        if depth == 1 && head == b"via" {
            let Some(rec) = try_fast_via(self.src, after_head, &mut self.pos, depth, &mut self.lists) else {
                return Ok(false);
            };
            let layer_a_id = self.pool.intern_opt(rec.layer_a)?;
            let layer_b_id = self.pool.intern_opt(rec.layer_b)?;
            let net_a_id = self.pool.intern_opt(rec.net_a)?;
            let net_b_id = self.pool.intern_opt(rec.net_b)?;
            let uuid_id = self.pool.push_opt(rec.uuid)?;
            let item_idx = u32::try_from(self.vias_u32.len() / VIA_U32_STRIDE).map_err(|_| ParseError::Fallback)?;
            let sib_idx = self.frames[0].sib_count;
            try_extend(&mut self.vias_f64, &[rec.x, rec.y, rec.size, rec.drill])?;
            try_extend(&mut self.vias_u32, &[sib_idx, layer_a_id, layer_b_id, net_a_id, net_b_id, uuid_id, rec.flags])?;
            let parent = self.frames.last_mut().ok_or(ParseError::Fallback)?;
            emit_or_coalesce_run(&mut self.tape, parent, TAG_VIA_RUN, item_idx)?;
            return Ok(true);
        }
        Ok(false)
    }

    fn run(mut self) -> Result<ParsedOutput, ParseError> {
        let n = self.src.len();
        let (mut root_lists, mut root_atoms) = (0usize, 0usize);
        while self.pos < n {
            skip_ws_fast(self.src, &mut self.pos);
            if self.pos >= n {
                break;
            }
            let c = self.src[self.pos];
            if c == b'(' {
                let depth = self.frames.len();
                if depth >= MAX_DEPTH {
                    return Err(ParseError::TooDeep);
                }
                if self.lists >= MAX_LISTS {
                    return Err(ParseError::TooManyLists);
                }
                if depth > 0 {
                    if let Some((head, after_head)) = peek_list_head(self.src, self.pos) {
                        if self.try_fast_record(head, after_head)? {
                            continue;
                        }
                    }
                }
                self.lists += 1;
                self.pos += 1;
                let header_pos = self.tape.len();
                try_push(&mut self.tape, 0)?;
                try_push(&mut self.frames, Frame {
                    header_pos, child_count: 0, sib_count: 1, last_run_pos: 0, last_run_tag: 0, is_footprint: false,
                })?;
            } else if c == b')' {
                let Some(frame) = self.frames.pop() else {
                    return Err(ParseError::UnbalancedParen(utf16_len_of_valid_utf8(&self.src[..self.pos])?));
                };
                if frame.child_count > PAYLOAD_MASK {
                    return Err(ParseError::Fallback);
                }
                self.tape[frame.header_pos] = (TAG_LIST << 29) | frame.child_count;
                self.pos += 1;
                if let Some(parent) = self.frames.last_mut() {
                    bump_parent(parent)?;
                } else {
                    root_lists += 1;
                }
            } else if c == b'"' {
                let s = parse_quoted(self.src, &mut self.pos, &mut self.str_scratch)?;
                if self.frames.is_empty() {
                    root_atoms += 1;
                    continue;
                }
                let str_id = self.pool.intern(s)?;
                let parent = self.frames.last_mut().ok_or(ParseError::Fallback)?;
                bump_parent(parent)?;
                try_push(&mut self.tape, (TAG_ATOM << 29) | str_id)?;
            } else {
                let start = self.pos;
                self.pos = scan_bare_atom(self.src, start);
                let atom = &self.src[start..self.pos];
                if is_conflict_atom(atom) {
                    return Err(ParseError::Conflict);
                }
                if self.frames.is_empty() {
                    root_atoms += 1;
                    continue;
                }
                let depth = self.frames.len();
                if depth == 1 && self.frames[0].child_count == 0 && atom == b"kicad_pcb" {
                    self.root_is_pcb = true;
                } else if depth == 2
                    && self.root_is_pcb
                    && self.frames[1].child_count == 0
                    && (atom == b"footprint" || atom == b"module")
                {
                    self.frames[1].is_footprint = true;
                }
                let str_id = self.pool.intern(atom)?;
                let parent = self.frames.last_mut().ok_or(ParseError::Fallback)?;
                bump_parent(parent)?;
                try_push(&mut self.tape, (TAG_ATOM << 29) | str_id)?;
            }
        }
        if !self.frames.is_empty() {
            return Err(ParseError::EndedEarly);
        }
        if root_lists != 1 || root_atoms != 0 {
            return Err(ParseError::NotSingleList);
        }
        self.tape[0] = HEADER_WORDS as u32;
        self.tape[1] = self.pool.count();
        self.tape[2] = u32::try_from(self.fp_lines_u32.len()).map_err(|_| ParseError::Fallback)?;
        self.tape[3] = u32::try_from(self.segs_u32.len() / SEG_U32_STRIDE).map_err(|_| ParseError::Fallback)?;
        self.tape[4] = u32::try_from(self.vias_u32.len() / VIA_U32_STRIDE).map_err(|_| ParseError::Fallback)?;
        self.tape[5] = u32::try_from(self.pts_f64.len()).map_err(|_| ParseError::Fallback)?;
        Ok(ParsedOutput {
            tape: self.tape,
            str_bytes: self.pool.bytes,
            str_offsets: self.pool.offsets,
            pts_f64: self.pts_f64,
            fp_lines_f64: self.fp_lines_f64,
            fp_lines_u32: self.fp_lines_u32,
            segs_f64: self.segs_f64,
            segs_u32: self.segs_u32,
            vias_f64: self.vias_f64,
            vias_u32: self.vias_u32,
        })
    }
}

pub fn parse(raw: &[u8], flags: u32) -> Result<ParsedOutput, ParseError> {
    if raw.len() > MAX_BYTES {
        return Err(ParseError::Fallback);
    }
    if !is_valid_utf8(raw) {
        return Err(ParseError::Fallback);
    }
    let src = if (flags & FLAG_STRIP_BOM) != 0 && raw.starts_with(&[0xEF, 0xBB, 0xBF]) {
        &raw[3..]
    } else {
        raw
    };
    Parser::new(src, flags)?.run()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decode_strings(out: &ParsedOutput) -> Vec<String> {
        let s = core::str::from_utf8(&out.str_bytes).unwrap();
        let utf16: Vec<u16> = s.encode_utf16().collect();
        let count = out.tape[1] as usize;
        assert_eq!(out.str_offsets.len(), count + 1);
        (0..count)
            .map(|i| {
                let a = out.str_offsets[i] as usize;
                let b = out.str_offsets[i + 1] as usize;
                String::from_utf16(&utf16[a..b]).unwrap()
            })
            .collect()
    }

    #[test]
    fn string_escapes_and_utf16_offsets() {
        let input = br#"(root "a\"b\\c" "\a\b\f\n\r\t\v" "\x41\xff\xag" "\101\377\777\8" "\q\xG")"#;
        let out = parse(input, 0).unwrap();
        let strs = decode_strings(&out);
        assert_eq!(strs[0], "root");
        assert_eq!(strs[1], "a\"b\\c");
        assert_eq!(strs[2], "\x07\x08\x0c\n\r\t\x0b");
        assert_eq!(strs[3], "A\u{00ff}\ng");
        assert_eq!(strs[4], "A\u{00ff}\u{00ff}\\8");
        assert_eq!(strs[5], "\\q\\xG");

        // Leading U+FEFF inside string pool preserves exact UTF-16 offsets for subsequent strings.
        let feff = "(\"\u{FEFF}\" \"hello\" \"world\")".as_bytes();
        let out_feff = parse(feff, 0).unwrap();
        assert_eq!(decode_strings(&out_feff), vec!["\u{FEFF}", "hello", "world"]);
        assert_eq!(out_feff.str_offsets, vec![0, 1, 6, 11]);

        // 4-byte emoji surrogate pairs advance UTF-16 str_offsets by 2 code units per codepoint.
        let emoji = "(\"a\" \"\u{1F600}\u{1F680}\" \"z\")".as_bytes();
        let out_emoji = parse(emoji, 0).unwrap();
        assert_eq!(decode_strings(&out_emoji), vec!["a", "\u{1F600}\u{1F680}", "z"]);
        assert_eq!(out_emoji.str_offsets, vec![0, 1, 5, 6]);

        // FLAG_STRIP_BOM strips at most one leading BOM; a double BOM keeps the second U+FEFF.
        let bom_ok = "\u{FEFF}(a)".as_bytes();
        assert!(parse(bom_ok, FLAG_STRIP_BOM).is_ok());
        assert_eq!(parse(bom_ok, 0).err(), Some(ParseError::NotSingleList));
        let dbl_bom = "\u{FEFF}\u{FEFF}(a)".as_bytes();
        assert_eq!(parse(dbl_bom, FLAG_STRIP_BOM).err(), Some(ParseError::NotSingleList));
    }

    #[test]
    fn comments_and_hash_in_atoms() {
        let input = b"# first comment\n  # indented comment\n(kicad_pcb (net 1 #PWR01) #not-a-comment)";
        let out = parse(input, 0).unwrap();
        let strs = decode_strings(&out);
        assert!(strs.contains(&"#PWR01".to_string()));
        assert!(strs.contains(&"#not-a-comment".to_string()));
    }

    #[test]
    fn error_semantics() {
        assert_eq!(parse(b"", 0).err(), Some(ParseError::NotSingleList));
        assert_eq!(parse(b"bare", 0).err(), Some(ParseError::NotSingleList));
        assert_eq!(parse(b"(a) (b)", 0).err(), Some(ParseError::NotSingleList));
        assert_eq!(parse(b"(a", 0).err(), Some(ParseError::EndedEarly));
        assert_eq!(parse(b"(a \"abc)", 0).err(), Some(ParseError::EndedEarly));
        assert_eq!(parse(b"(a \"abc\\", 0).err(), Some(ParseError::EndedEarly));
        assert_eq!(parse(b"(a <<<<<<< b)", 0).err(), Some(ParseError::Conflict));
        assert_eq!(parse(b"(a >>>>>>> b)", 0).err(), Some(ParseError::Conflict));
        assert_eq!(parse(b"(a \"<<<<<<<\")", 0).is_ok(), true);
        assert_eq!(parse(b"())", 0).err(), Some(ParseError::UnbalancedParen(2)));
        assert_eq!(parse("(a \"\u{1F600}\"))".as_bytes(), 0).err(), Some(ParseError::UnbalancedParen(8)));

        let mut ok_depth = vec![b'('; MAX_DEPTH];
        ok_depth.extend(vec![b')'; MAX_DEPTH]);
        assert!(parse(&ok_depth, 0).is_ok());

        let mut bad_depth = vec![b'('; MAX_DEPTH + 1];
        bad_depth.extend(vec![b')'; MAX_DEPTH + 1]);
        assert_eq!(parse(&bad_depth, 0).err(), Some(ParseError::TooDeep));
    }

    #[test]
    fn strict_f64_matches_std_parse() {
        for s in [
            "0", "-0", "+0", "0.0", "-0.0", "1", "-123.456789", "0.000001", "1000000",
            "123456789012345", "0.123456789012345", "1e-5", "-2.5E+3", "1000000000000000000000",
            "1.50000000000000000000",
        ] {
            let got = parse_strict_f64(s.as_bytes()).expect(s);
            let want: f64 = s.parse().unwrap();
            assert_eq!(got.to_bits(), want.to_bits(), "mismatch on {s}");
        }
        for s in ["", "-", "+", ".", "abc", "NaN", "Infinity", "1e30", "12345678901234567890", "1.2.3", "1e"] {
            assert_eq!(parse_strict_f64(s.as_bytes()), None, "expected None on {s}");
        }
    }

    #[test]
    fn bounded_probe_intern_cache_and_bypasses() {
        // Small input gets a 64-slot cache; saturate > 256 distinct short strings to exercise
        // probe-cap eviction cleanly without panicking, looping, or losing data.
        let mut pool = StringPool::new(b"(small)").unwrap();
        assert_eq!(pool.table.len(), 64);
        let id_a1 = pool.intern(b"F.Cu").unwrap();
        let id_a2 = pool.intern(b"F.Cu").unwrap();
        assert_eq!(id_a1, id_a2, "repeated short string hits cache");

        // Strings > MAX_INTERN_LEN bypass cache and push raw each time.
        let long = [b'x'; MAX_INTERN_LEN + 1];
        let l1 = pool.intern(&long).unwrap();
        let l2 = pool.intern(&long).unwrap();
        assert_ne!(l1, l2, "long string bypasses cache");

        // 36-char UUIDs bypass cache and push raw each time.
        let uuid = b"11111111-2222-4000-8000-000000000001";
        let u1 = pool.intern(uuid).unwrap();
        let u2 = pool.intern(uuid).unwrap();
        assert_ne!(u1, u2, "UUID bypasses cache");

        // Saturate the 64-slot table with 260 distinct short keys: must stay bounded and valid.
        for i in 0..260u32 {
            let key = format!("k{i}");
            let id = pool.intern(key.as_bytes()).unwrap();
            assert_eq!(pool.intern(key.as_bytes()).unwrap(), id, "immediately re-interned key hits");
        }
        assert_eq!(pool.table.len(), 64, "cache never grows or rehashes");
    }

    #[test]
    fn swar_utf8_validation_past_byte_8() {
        // Valid ASCII > 16 bytes + valid multi-byte UTF-8 past byte 8.
        let valid = "0123456789abcdef café \u{1F600} trailing".as_bytes();
        assert!(is_valid_utf8(valid));
        // Invalid byte at offset 12 (past the first 8-byte SWAR word) must be rejected.
        let mut bad = b"0123456789abcdef".to_vec();
        bad[12] = 0xFF;
        assert!(!is_valid_utf8(&bad));
        assert_eq!(parse(&bad, 0).err(), Some(ParseError::Fallback));
        // Invalid byte in tail (< 8 remaining bytes after SWAR loop) must also be rejected.
        let mut bad_tail = b"0123456789a".to_vec();
        bad_tail[10] = 0xC0;
        assert!(!is_valid_utf8(&bad_tail));
    }
}
