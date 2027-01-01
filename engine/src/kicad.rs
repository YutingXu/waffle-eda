//! Zero-dependency KiCad S-expression parser and bulk PCB/points extractor.
//!
//! Parses raw UTF-8 `.kicad_pcb`, `.kicad_sch`, `.kicad_sym`, `.kicad_mod`, and `.kicad_dru`
//! bytes into a compact `u32` node tape, an interned UTF-8 string pool (with UTF-16 offsets
//! for single-call JS decoding), and flat `f64`/`u32` typed-array pools for high-volume
//! geometry (`pts`/`xy`, `fp_line`, `segment`, `via`).
//!
//! Error semantics match `app/shared/parsers/sexpr.js` exactly (depth, list count, merge
//! conflict markers, unbalanced parentheses with UTF-16 offset, truncated files, comments,
//! and KiCad string escapes). Any unusual record that does not match a fast-path predicate
//! atomically rewinds and falls back to the general S-expression tape with zero fidelity loss.

pub const MAX_BYTES: usize = 512 * 1024 * 1024;
pub const MAX_DEPTH: usize = 256;
pub const MAX_LISTS: usize = 20_000_000;

/// Fast-path feature flags passed from JS.
pub const FLAG_FAST_PTS: u32 = 1;
pub const FLAG_FAST_PCB: u32 = 2;

/// Tape node tags (top 3 bits of each node header word).
pub const TAG_ATOM: u32 = 0;
pub const TAG_LIST: u32 = 1;
pub const TAG_PTS_F64: u32 = 2;
pub const TAG_FP_LINE_RUN: u32 = 3;
pub const TAG_SEG_RUN: u32 = 4;
pub const TAG_VIA_RUN: u32 = 5;

pub const PAYLOAD_MASK: u32 = 0x1FFF_FFFF;
pub const NONE_ID: u32 = u32::MAX;

/// Header length (in `u32` words) at the start of `tape`.
pub const HEADER_WORDS: usize = 8;

/// Bit flags for fast `segment` and `via` records.
pub const REC_FLAG_LOCKED: u32 = 1;
pub const REC_FLAG_MICRO: u32 = 2;
pub const REC_FLAG_VALID_UUID: u32 = 4;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParseError {
    /// Invalid UTF-8 or internal capacity limit: let the JS fallback handle it.
    Fallback,
    TooLarge,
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
            ParseError::TooLarge => -10,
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
    /// Header (8 words) followed by encoded S-expression tape.
    pub tape: Vec<u32>,
    /// Concatenated valid UTF-8 bytes of all strings.
    pub str_bytes: Vec<u8>,
    /// UTF-16 code unit offsets into decoded `str_bytes` (length = str_count + 1).
    pub str_offsets: Vec<u32>,
    /// Flat `[x0, y0, x1, y1, ...]` coordinates for `TAG_PTS_F64`.
    pub pts_f64: Vec<f64>,
    /// Flat `[x1, y1, x2, y2, width, ...]` (stride 5) for `TAG_FP_LINE_RUN`.
    pub fp_lines_f64: Vec<f64>,
    /// Flat `[layer_str_id, ...]` (stride 1) for `TAG_FP_LINE_RUN`.
    pub fp_lines_u32: Vec<u32>,
    /// Flat `[x1, y1, x2, y2, width, ...]` (stride 5) for `TAG_SEG_RUN`.
    pub segs_f64: Vec<f64>,
    /// Flat `[sib_idx, layer_id, net_a_id, net_b_id, uuid_id, flags, ...]` (stride 6).
    pub segs_u32: Vec<u32>,
    /// Flat `[x, y, size, drill, ...]` (stride 4) for `TAG_VIA_RUN`.
    pub vias_f64: Vec<f64>,
    /// Flat `[sib_idx, layer_a_id, layer_b_id, net_a_id, net_b_id, uuid_id, flags, ...]` (stride 7).
    pub vias_u32: Vec<u32>,
}

const MAX_INTERN_LEN: usize = 64;

struct StringPool {
    bytes: Vec<u8>,
    offsets: Vec<u32>,      // UTF-16 offsets (len = count + 1)
    byte_offsets: Vec<u32>, // UTF-8 byte offsets (len = count + 1)
    table: Vec<u32>,        // open-addressing hash table storing (str_id + 1), 0 = empty
    interned: usize,
    utf16_len: u32,
    has_non_ascii: bool,
}

impl StringPool {
    fn new(cap_hint: usize) -> Self {
        let table_cap = 4096usize;
        let mut offsets = Vec::with_capacity(cap_hint.min(65536) + 1);
        offsets.push(0);
        let mut byte_offsets = Vec::with_capacity(cap_hint.min(65536) + 1);
        byte_offsets.push(0);
        Self {
            bytes: Vec::with_capacity((cap_hint * 8).min(256 * 1024)),
            offsets,
            byte_offsets,
            table: vec![0; table_cap],
            interned: 0,
            utf16_len: 0,
            has_non_ascii: false,
        }
    }

    #[inline]
    fn count(&self) -> u32 {
        (self.offsets.len() - 1) as u32
    }

    #[inline]
    fn slice_of(&self, id: u32) -> &[u8] {
        let i = id as usize;
        let a = self.byte_offsets[i] as usize;
        let b = self.byte_offsets[i + 1] as usize;
        &self.bytes[a..b]
    }

    fn grow_table(&mut self) -> Result<(), ParseError> {
        let new_cap = self.table.len().checked_mul(2).ok_or(ParseError::Fallback)?;
        let mut new_table = Vec::new();
        new_table.try_reserve_exact(new_cap).map_err(|_| ParseError::Fallback)?;
        new_table.resize(new_cap, 0);
        let mask = new_cap - 1;
        for &entry in &self.table {
            if entry == 0 {
                continue;
            }
            let id = entry - 1;
            let mut slot = (hash_bytes(self.slice_of(id)) as usize) & mask;
            while new_table[slot] != 0 {
                slot = (slot + 1) & mask;
            }
            new_table[slot] = entry;
        }
        self.table = new_table;
        Ok(())
    }

    fn push_raw(&mut self, s: &[u8]) -> Result<u32, ParseError> {
        let id = self.count();
        if id > PAYLOAD_MASK {
            return Err(ParseError::Fallback);
        }
        let delta = if s.is_ascii() {
            u32::try_from(s.len()).map_err(|_| ParseError::Fallback)?
        } else {
            self.has_non_ascii = true;
            utf16_len_of_valid_utf8(s)?
        };
        let next_utf16 = self.utf16_len.checked_add(delta).ok_or(ParseError::Fallback)?;
        let next_bytes = self.bytes.len().checked_add(s.len()).ok_or(ParseError::Fallback)?;
        let next_bytes_u32 = u32::try_from(next_bytes).map_err(|_| ParseError::Fallback)?;
        self.bytes.extend_from_slice(s);
        self.utf16_len = next_utf16;
        self.offsets.push(next_utf16);
        self.byte_offsets.push(next_bytes_u32);
        Ok(id)
    }

    fn intern(&mut self, s: &[u8]) -> Result<u32, ParseError> {
        if s.len() > MAX_INTERN_LEN {
            return self.push_raw(s);
        }
        if self.interned * 2 >= self.table.len() {
            self.grow_table()?;
        }
        let mask = self.table.len() - 1;
        let mut slot = (hash_bytes(s) as usize) & mask;
        loop {
            let entry = self.table[slot];
            if entry == 0 {
                let id = self.push_raw(s)?;
                self.table[slot] = id + 1;
                self.interned += 1;
                return Ok(id);
            }
            let id = entry - 1;
            if self.slice_of(id) == s {
                return Ok(id);
            }
            slot = (slot + 1) & mask;
        }
    }
}

#[inline]
fn hash_bytes(s: &[u8]) -> u32 {
    let mut h = 2166136261u32;
    for &b in s {
        h ^= b as u32;
        h = h.wrapping_mul(16777619);
    }
    h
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

#[inline]
fn skip_ws_and_comments(src: &[u8], pos: &mut usize) {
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
fn is_conflict_atom(s: &[u8]) -> bool {
    s.len() == 7 && (s == b"<<<<<<<" || s == b">>>>>>>")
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

/// Parses a quoted string starting at `src[*pos] == b'"'`.
/// Returns either a zero-copy slice into `src` (when there are no escapes) or writes into `buf`.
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
    buf.extend_from_slice(&src[start..j]);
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
                buf.push(b'\\');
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
                buf.push(ch);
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
                    push_latin1_as_utf8(buf, val);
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
                push_latin1_as_utf8(buf, (val & 0xFF) as u8);
                j += adv;
                continue;
            }
            // Unknown escape: emit literal backslash, keep `e` for next iteration (matches sexpr.js).
            buf.push(b'\\');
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
        buf.extend_from_slice(&src[k..j]);
    }
}

#[inline]
fn push_latin1_as_utf8(buf: &mut Vec<u8>, v: u8) {
    if v < 0x80 {
        buf.push(v);
    } else {
        buf.push(0xC0 | (v >> 6));
        buf.push(0x80 | (v & 0x3F));
    }
}

/// Exact powers of 10 in IEEE-754 `f64` (10^0 ..= 10^22 are all exact).
const POW10: [f64; 23] = [
    1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11,
    1e12, 1e13, 1e14, 1e15, 1e16, 1e17, 1e18, 1e19, 1e20, 1e21, 1e22,
];

/// Strict decimal finite `f64` parser matching JS `Number(s)` bit-for-bit.
/// Rejects whitespace, NaN, Inf, hex/oct/bin, and empty strings.
#[inline]
pub fn parse_strict_f64(bytes: &[u8]) -> Option<f64> {
    let n = bytes.len();
    if n == 0 {
        return None;
    }
    let mut i = 0usize;
    let neg = match bytes[0] {
        b'-' => {
            i = 1;
            true
        }
        b'+' => {
            i = 1;
            false
        }
        _ => false,
    };
    if i >= n {
        return None;
    }
    let mut mant: u64 = 0;
    let mut sig_digits: usize = 0;
    let mut any_digit = false;
    let mut seen_dot = false;
    let mut frac_digits: usize = 0;
    let mut need_fallback = false;

    while i < n {
        let b = bytes[i];
        if b.is_ascii_digit() {
            any_digit = true;
            let d = (b - b'0') as u64;
            if mant != 0 || d != 0 {
                sig_digits += 1;
                if sig_digits <= 15 {
                    mant = mant * 10 + d;
                } else {
                    need_fallback = true;
                }
            }
            if seen_dot {
                frac_digits += 1;
            }
            i += 1;
        } else if b == b'.' && !seen_dot {
            seen_dot = true;
            i += 1;
        } else if b == b'e' || b == b'E' {
            need_fallback = true;
            i += 1;
            if i < n && (bytes[i] == b'+' || bytes[i] == b'-') {
                i += 1;
            }
            let exp_start = i;
            while i < n && bytes[i].is_ascii_digit() {
                i += 1;
            }
            if i == exp_start || i != n {
                return None;
            }
            break;
        } else {
            return None;
        }
    }
    if !any_digit {
        return None;
    }
    if !need_fallback && frac_digits <= 22 {
        let mut v = if frac_digits == 0 {
            mant as f64
        } else {
            (mant as f64) / POW10[frac_digits]
        };
        if neg {
            v = -v;
        }
        return Some(v);
    }
    let s = core::str::from_utf8(bytes).ok()?;
    let v = s.parse::<f64>().ok()?;
    if v.is_finite() { Some(v) } else { None }
}

/// Reads a simple atom (bare or backslash-free quoted string) without allocating.
/// Returns `Some((slice, was_quoted))` or `None` if next token is not a simple atom or is a conflict marker.
#[inline]
fn read_simple_atom<'a>(src: &'a [u8], pos: &mut usize) -> Option<(&'a [u8], bool)> {
    skip_ws_and_comments(src, pos);
    let n = src.len();
    let i = *pos;
    if i >= n {
        return None;
    }
    let c = src[i];
    if c == b'(' || c == b')' {
        return None;
    }
    if c == b'"' {
        let start = i + 1;
        let mut j = start;
        while j < n {
            let d = src[j];
            if d == b'"' {
                *pos = j + 1;
                return Some((&src[start..j], true));
            }
            if d == b'\\' {
                return None;
            }
            j += 1;
        }
        return None;
    }
    let mut j = i;
    while j < n {
        let x = src[j];
        if x <= 32 || x == b'(' || x == b')' {
            break;
        }
        j += 1;
    }
    let slice = &src[i..j];
    if is_conflict_atom(slice) {
        return None;
    }
    *pos = j;
    Some((slice, false))
}

/// Fast UTF-8 validation: scans 8 bytes at a time for ASCII (common case for KiCad files),
/// delegating to `core::str::from_utf8` only from the first non-ASCII chunk.
#[inline]
fn is_valid_utf8(raw: &[u8]) -> bool {
    let mut i = 0usize;
    let n = raw.len();
    while i + 8 <= n {
        let word = u64::from_ne_bytes([
            raw[i],
            raw[i + 1],
            raw[i + 2],
            raw[i + 3],
            raw[i + 4],
            raw[i + 5],
            raw[i + 6],
            raw[i + 7],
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

/// Peeks the bare head atom of a list starting at `src[pos] == b'('` without mutating `pos`.
/// Returns `(head_slice, pos_after_head)`.
#[inline]
fn peek_list_head(src: &[u8], pos: usize) -> Option<(&[u8], usize)> {
    let mut p = pos + 1;
    skip_ws_and_comments(src, &mut p);
    let n = src.len();
    if p >= n {
        return None;
    }
    let c = src[p];
    if c == b'(' || c == b')' || c == b'"' {
        return None;
    }
    let mut j = p;
    while j < n {
        let x = src[j];
        if x <= 32 || x == b'(' || x == b')' {
            break;
        }
        j += 1;
    }
    Some((&src[p..j], j))
}

#[inline]
fn consume_close_paren(src: &[u8], pos: &mut usize) -> bool {
    skip_ws_and_comments(src, pos);
    if *pos < src.len() && src[*pos] == b')' {
        *pos += 1;
        true
    } else {
        false
    }
}

/// Fast inline numeric token reader (bare or backslash-free quoted decimal) without conflict checks.
#[inline]
fn read_f64_token(src: &[u8], pos: &mut usize) -> Option<f64> {
    let n = src.len();
    let mut i = *pos;
    while i < n && src[i] <= 32 {
        i += 1;
    }
    if i >= n {
        return None;
    }
    if src[i] == b'#' {
        *pos = i;
        skip_ws_and_comments(src, pos);
        i = *pos;
        if i >= n {
            return None;
        }
    }
    let c = src[i];
    if c == b'"' {
        let start = i + 1;
        let mut j = start;
        while j < n && src[j] != b'"' && src[j] != b'\\' {
            j += 1;
        }
        if j >= n || src[j] != b'"' {
            return None;
        }
        let v = parse_strict_f64(&src[start..j])?;
        *pos = j + 1;
        return Some(v);
    }
    if c == b'(' || c == b')' {
        return None;
    }
    let mut j = i;
    while j < n {
        let x = src[j];
        if x <= 32 || x == b'(' || x == b')' {
            break;
        }
        j += 1;
    }
    let v = parse_strict_f64(&src[i..j])?;
    *pos = j;
    Some(v)
}

#[inline]
fn read_pair_f64(src: &[u8], pos: &mut usize) -> Option<(f64, f64)> {
    let x = read_f64_token(src, pos)?;
    let y = read_f64_token(src, pos)?;
    if !consume_close_paren(src, pos) {
        return None;
    }
    Some((x, y))
}

#[inline]
fn is_kicad_copper_layer(s: &[u8]) -> bool {
    if s == b"F.Cu" || s == b"B.Cu" {
        return true;
    }
    if s.len() >= 6 && s.len() <= 7 && s.starts_with(b"In") && s.ends_with(b".Cu") {
        let mid = &s[2..s.len() - 3];
        if mid.len() == 1 {
            return (b'1'..=b'9').contains(&mid[0]);
        }
        if mid.len() == 2 {
            let a = mid[0];
            let b = mid[1];
            return ((a == b'1' || a == b'2') && b.is_ascii_digit()) || (a == b'3' && b == b'0');
        }
    }
    false
}

/// Statically verified KiCad non-Edge.Cuts layers guaranteed to map to a valid Waffle layer.
#[inline]
fn is_known_fp_layer(s: &[u8]) -> bool {
    if is_kicad_copper_layer(s) {
        return true;
    }
    if matches!(
        s,
        b"F.SilkS"
            | b"B.SilkS"
            | b"F.Silkscreen"
            | b"B.Silkscreen"
            | b"F.Fab"
            | b"B.Fab"
            | b"F.Fabrication"
            | b"B.Fabrication"
            | b"F.CrtYd"
            | b"B.CrtYd"
            | b"F.Courtyard"
            | b"B.Courtyard"
            | b"F.Mask"
            | b"B.Mask"
            | b"F.Paste"
            | b"B.Paste"
            | b"F.Adhes"
            | b"B.Adhes"
            | b"F.Adhesive"
            | b"B.Adhesive"
            | b"Dwgs.User"
            | b"User.Drawings"
            | b"Cmts.User"
            | b"User.Comments"
            | b"Eco1.User"
            | b"Eco2.User"
            | b"User.Eco1"
            | b"User.Eco2"
            | b"Margin"
            | b"User.Margin"
    ) {
        return true;
    }
    if let Some(rest) = s.strip_prefix(b"User.") {
        if !rest.is_empty() && rest.len() <= 4 && rest.iter().all(|b| b.is_ascii_digit()) {
            let mut val = 0u32;
            for &b in rest {
                val = val * 10 + (b - b'0') as u32;
            }
            return val >= 1;
        }
    }
    false
}

/// Matches `import-kicad.js` `sourceIdentity` for a UUID/tstamp already in lowercase hex+dash form.
#[inline]
fn is_valid_lowercase_source_id(s: &[u8]) -> bool {
    if s.is_empty() || s.len() > 64 {
        return false;
    }
    let mut has_nonzero = false;
    for &b in s {
        match b {
            b'0' | b'-' => {}
            b'1'..=b'9' | b'a'..=b'f' => has_nonzero = true,
            _ => return false,
        }
    }
    has_nonzero
}

/// Fast-path `(pts (xy x y) ...)` extractor.
/// On failure, atomically restores `pos`, `lists`, and `pts_f64`.
fn try_fast_pts(
    src: &[u8],
    after_head: usize,
    pos: &mut usize,
    depth: usize,
    lists: &mut usize,
    pts_f64: &mut Vec<f64>,
) -> Option<(u32, u32)> {
    // `(pts` is at depth + 1; each `(xy ...)` is at depth + 2.
    if depth + 2 > MAX_DEPTH {
        return None;
    }
    let saved_lists = *lists;
    let saved_f64 = pts_f64.len();
    let f64_offset = u32::try_from(saved_f64).ok()?;

    let mut p = after_head;
    let mut cur_lists = saved_lists + 1;
    if cur_lists > MAX_LISTS {
        return None;
    }
    let mut count = 0u32;
    let n = src.len();
    loop {
        while p < n && src[p] <= 32 {
            p += 1;
        }
        if p < n && src[p] == b'#' {
            skip_ws_and_comments(src, &mut p);
        }
        if p >= n {
            pts_f64.truncate(saved_f64);
            return None;
        }
        let c = src[p];
        if c == b')' {
            p += 1;
            break;
        }
        if c != b'(' {
            pts_f64.truncate(saved_f64);
            return None;
        }
        cur_lists += 1;
        if cur_lists > MAX_LISTS || count >= PAYLOAD_MASK {
            pts_f64.truncate(saved_f64);
            return None;
        }
        p += 1; // skip '('
        // Fast path for exact `(xy ` without whitespace/comments after `(`.
        if p + 3 <= n && src[p] == b'x' && src[p + 1] == b'y' && src[p + 2] <= 32 {
            p += 3;
        } else {
            let Some((xy_head, _)) = read_simple_atom(src, &mut p) else {
                pts_f64.truncate(saved_f64);
                return None;
            };
            if xy_head != b"xy" {
                pts_f64.truncate(saved_f64);
                return None;
            }
        }
        let Some((x, y)) = read_pair_f64(src, &mut p) else {
            pts_f64.truncate(saved_f64);
            return None;
        };
        pts_f64.push(x);
        pts_f64.push(y);
        count += 1;
    }
    if count == 0 {
        pts_f64.truncate(saved_f64);
        return None;
    }
    *pos = p;
    *lists = cur_lists;
    Some((count, f64_offset))
}

struct FastFpLine<'a> {
    x1: f64,
    y1: f64,
    x2: f64,
    y2: f64,
    width: f64,
    layer: &'a [u8],
}

/// Fast-path `(fp_line ...)` extractor (inside a top-level footprint/module).
fn try_fast_fp_line<'a>(
    src: &'a [u8],
    after_head: usize,
    pos: &mut usize,
    depth: usize,
    lists: &mut usize,
) -> Option<FastFpLine<'a>> {
    // `(fp_line` at depth+1, `(stroke` at depth+2, `(width`/`(color` at depth+3.
    if depth + 3 > MAX_DEPTH {
        return None;
    }
    let mut p = after_head;
    let mut cur_lists = *lists + 1;
    if cur_lists > MAX_LISTS {
        return None;
    }

    let mut start: Option<(f64, f64)> = None;
    let mut end: Option<(f64, f64)> = None;
    let mut layer: Option<&'a [u8]> = None;
    let mut direct_width: Option<f64> = None;
    let mut stroke_width: Option<f64> = None;
    let mut has_stroke = false;
    let n = src.len();

    loop {
        while p < n && src[p] <= 32 {
            p += 1;
        }
        if p < n && src[p] == b'#' {
            skip_ws_and_comments(src, &mut p);
        }
        if p >= n {
            return None;
        }
        let c = src[p];
        if c == b')' {
            p += 1;
            break;
        }
        if c != b'(' {
            return None;
        }
        cur_lists += 1;
        if cur_lists > MAX_LISTS {
            return None;
        }
        p += 1;
        let (ch, _) = read_simple_atom(src, &mut p)?;
        match ch {
            b"start" => {
                if start.is_some() {
                    return None;
                }
                start = Some(read_pair_f64(src, &mut p)?);
            }
            b"end" => {
                if end.is_some() {
                    return None;
                }
                end = Some(read_pair_f64(src, &mut p)?);
            }
            b"layer" => {
                if layer.is_some() {
                    return None;
                }
                let (ln, _) = read_simple_atom(src, &mut p)?;
                if !consume_close_paren(src, &mut p) || !is_known_fp_layer(ln) {
                    return None;
                }
                layer = Some(ln);
            }
            b"width" => {
                if direct_width.is_some() {
                    return None;
                }
                let w = read_f64_token(src, &mut p)?;
                if !consume_close_paren(src, &mut p) {
                    return None;
                }
                direct_width = Some(w);
            }
            b"stroke" => {
                if has_stroke {
                    return None;
                }
                has_stroke = true;
                loop {
                    while p < n && src[p] <= 32 {
                        p += 1;
                    }
                    if p < n && src[p] == b'#' {
                        skip_ws_and_comments(src, &mut p);
                    }
                    if p >= n {
                        return None;
                    }
                    if src[p] == b')' {
                        p += 1;
                        break;
                    }
                    if src[p] != b'(' {
                        return None;
                    }
                    cur_lists += 1;
                    if cur_lists > MAX_LISTS {
                        return None;
                    }
                    p += 1;
                    let (sh, _) = read_simple_atom(src, &mut p)?;
                    match sh {
                        b"width" => {
                            if stroke_width.is_some() {
                                return None;
                            }
                            let w = read_f64_token(src, &mut p)?;
                            if !consume_close_paren(src, &mut p) {
                                return None;
                            }
                            stroke_width = Some(w);
                        }
                        b"type" => {
                            let (t_tok, _) = read_simple_atom(src, &mut p)?;
                            if !consume_close_paren(src, &mut p)
                                || (t_tok != b"solid" && t_tok != b"default")
                            {
                                return None;
                            }
                        }
                        b"color" => {
                            loop {
                                skip_ws_and_comments(src, &mut p);
                                if p >= n {
                                    return None;
                                }
                                if src[p] == b')' {
                                    p += 1;
                                    break;
                                }
                                read_simple_atom(src, &mut p)?;
                            }
                        }
                        _ => return None,
                    }
                }
            }
            b"uuid" | b"tstamp" => {
                let _ = read_simple_atom(src, &mut p)?;
                if !consume_close_paren(src, &mut p) {
                    return None;
                }
            }
            _ => return None,
        }
    }

    let (x1, y1) = start?;
    let (x2, y2) = end?;
    let layer = layer?;
    let width = direct_width.or(stroke_width).unwrap_or(0.0);
    *pos = p;
    *lists = cur_lists;
    Some(FastFpLine { x1, y1, x2, y2, width, layer })
}

struct FastSegment<'a> {
    x1: f64,
    y1: f64,
    x2: f64,
    y2: f64,
    width: f64,
    layer: &'a [u8],
    net_a: Option<&'a [u8]>,
    net_b: Option<&'a [u8]>,
    uuid: Option<&'a [u8]>,
    flags: u32,
}

/// Fast-path `(segment ...)` extractor at top level of `kicad_pcb`.
fn try_fast_segment<'a>(
    src: &'a [u8],
    after_head: usize,
    pos: &mut usize,
    depth: usize,
    lists: &mut usize,
) -> Option<FastSegment<'a>> {
    if depth + 2 > MAX_DEPTH {
        return None;
    }
    let mut p = after_head;
    let mut cur_lists = *lists + 1;
    if cur_lists > MAX_LISTS {
        return None;
    }

    let mut start: Option<(f64, f64)> = None;
    let mut end: Option<(f64, f64)> = None;
    let mut width: Option<f64> = None;
    let mut layer: Option<&'a [u8]> = None;
    let mut has_net = false;
    let mut net_a: Option<&'a [u8]> = None;
    let mut net_b: Option<&'a [u8]> = None;
    let mut uuid: Option<&'a [u8]> = None;
    let mut locked = false;
    let mut has_locked_list = false;

    loop {
        skip_ws_and_comments(src, &mut p);
        if p >= src.len() {
            return None;
        }
        let c = src[p];
        if c == b')' {
            p += 1;
            break;
        }
        if c != b'(' {
            let (atom, _) = read_simple_atom(src, &mut p)?;
            if atom == b"locked" {
                locked = true;
                continue;
            }
            return None;
        }
        cur_lists += 1;
        if cur_lists > MAX_LISTS {
            return None;
        }
        p += 1;
        let (ch, _) = read_simple_atom(src, &mut p)?;
        match ch {
            b"start" => {
                if start.is_some() {
                    return None;
                }
                start = Some(read_pair_f64(src, &mut p)?);
            }
            b"end" => {
                if end.is_some() {
                    return None;
                }
                end = Some(read_pair_f64(src, &mut p)?);
            }
            b"width" => {
                if width.is_some() {
                    return None;
                }
                let (w_tok, _) = read_simple_atom(src, &mut p)?;
                let w = parse_strict_f64(w_tok)?;
                if !(w >= 0.0) || !consume_close_paren(src, &mut p) {
                    return None;
                }
                width = Some(w);
            }
            b"layer" => {
                if layer.is_some() {
                    return None;
                }
                let (ln, _) = read_simple_atom(src, &mut p)?;
                if !consume_close_paren(src, &mut p) || !is_kicad_copper_layer(ln) {
                    return None;
                }
                layer = Some(ln);
            }
            b"net" => {
                if has_net {
                    return None;
                }
                has_net = true;
                let (a, _) = read_simple_atom(src, &mut p)?;
                net_a = Some(a);
                if !consume_close_paren(src, &mut p) {
                    let (b, _) = read_simple_atom(src, &mut p)?;
                    net_b = Some(b);
                    if !consume_close_paren(src, &mut p) {
                        return None;
                    }
                }
            }
            b"uuid" | b"tstamp" => {
                if uuid.is_some() {
                    return None;
                }
                let (id, _) = read_simple_atom(src, &mut p)?;
                if !consume_close_paren(src, &mut p) {
                    return None;
                }
                uuid = Some(id);
            }
            b"locked" => {
                if has_locked_list {
                    return None;
                }
                has_locked_list = true;
                if consume_close_paren(src, &mut p) {
                    locked = true;
                } else {
                    let (v, _) = read_simple_atom(src, &mut p)?;
                    if !consume_close_paren(src, &mut p) {
                        return None;
                    }
                    if v == b"yes" {
                        locked = true;
                    } else if v != b"no" {
                        return None;
                    }
                }
            }
            b"status" => {
                let _ = read_simple_atom(src, &mut p)?;
                if !consume_close_paren(src, &mut p) {
                    return None;
                }
            }
            _ => return None,
        }
    }

    let (x1, y1) = start?;
    let (x2, y2) = end?;
    let layer = layer?;
    let mut flags = if locked { REC_FLAG_LOCKED } else { 0 };
    if let Some(id) = uuid {
        if is_valid_lowercase_source_id(id) {
            flags |= REC_FLAG_VALID_UUID;
        }
    }
    *pos = p;
    *lists = cur_lists;
    Some(FastSegment {
        x1,
        y1,
        x2,
        y2,
        width: width.unwrap_or(0.25),
        layer,
        net_a,
        net_b,
        uuid,
        flags,
    })
}

struct FastVia<'a> {
    x: f64,
    y: f64,
    size: f64,
    drill: f64,
    layer_a: Option<&'a [u8]>,
    layer_b: Option<&'a [u8]>,
    net_a: Option<&'a [u8]>,
    net_b: Option<&'a [u8]>,
    uuid: Option<&'a [u8]>,
    flags: u32,
}

/// Fast-path `(via ...)` extractor at top level of `kicad_pcb`.
fn try_fast_via<'a>(
    src: &'a [u8],
    after_head: usize,
    pos: &mut usize,
    depth: usize,
    lists: &mut usize,
) -> Option<FastVia<'a>> {
    if depth + 2 > MAX_DEPTH {
        return None;
    }
    let mut p = after_head;
    let mut cur_lists = *lists + 1;
    if cur_lists > MAX_LISTS {
        return None;
    }

    let mut at: Option<(f64, f64)> = None;
    let mut size: Option<f64> = None;
    let mut drill: Option<f64> = None;
    let mut has_layers = false;
    let mut layer_a: Option<&'a [u8]> = None;
    let mut layer_b: Option<&'a [u8]> = None;
    let mut has_net = false;
    let mut net_a: Option<&'a [u8]> = None;
    let mut net_b: Option<&'a [u8]> = None;
    let mut uuid: Option<&'a [u8]> = None;
    let mut locked = false;
    let mut has_locked_list = false;
    let mut micro = false;

    loop {
        skip_ws_and_comments(src, &mut p);
        if p >= src.len() {
            return None;
        }
        let c = src[p];
        if c == b')' {
            p += 1;
            break;
        }
        if c != b'(' {
            let (atom, _) = read_simple_atom(src, &mut p)?;
            if atom == b"locked" {
                locked = true;
                continue;
            }
            if atom == b"micro" {
                micro = true;
                continue;
            }
            if atom == b"blind" {
                continue;
            }
            return None;
        }
        cur_lists += 1;
        if cur_lists > MAX_LISTS {
            return None;
        }
        p += 1;
        let (ch, _) = read_simple_atom(src, &mut p)?;
        match ch {
            b"at" => {
                if at.is_some() {
                    return None;
                }
                at = Some(read_pair_f64(src, &mut p)?);
            }
            b"size" => {
                if size.is_some() {
                    return None;
                }
                let (tok, _) = read_simple_atom(src, &mut p)?;
                let v = parse_strict_f64(tok)?;
                if !(v >= 0.0) || !consume_close_paren(src, &mut p) {
                    return None;
                }
                size = Some(v);
            }
            b"drill" => {
                if drill.is_some() {
                    return None;
                }
                let (tok, _) = read_simple_atom(src, &mut p)?;
                let v = parse_strict_f64(tok)?;
                if !(v >= 0.0) || !consume_close_paren(src, &mut p) {
                    return None;
                }
                drill = Some(v);
            }
            b"layers" => {
                if has_layers {
                    return None;
                }
                has_layers = true;
                let (la, _) = read_simple_atom(src, &mut p)?;
                let (lb, _) = read_simple_atom(src, &mut p)?;
                if !consume_close_paren(src, &mut p) {
                    return None;
                }
                layer_a = Some(la);
                layer_b = Some(lb);
            }
            b"net" => {
                if has_net {
                    return None;
                }
                has_net = true;
                let (a, _) = read_simple_atom(src, &mut p)?;
                net_a = Some(a);
                if !consume_close_paren(src, &mut p) {
                    let (b, _) = read_simple_atom(src, &mut p)?;
                    net_b = Some(b);
                    if !consume_close_paren(src, &mut p) {
                        return None;
                    }
                }
            }
            b"uuid" | b"tstamp" => {
                if uuid.is_some() {
                    return None;
                }
                let (id, _) = read_simple_atom(src, &mut p)?;
                if !consume_close_paren(src, &mut p) {
                    return None;
                }
                uuid = Some(id);
            }
            b"locked" => {
                if has_locked_list {
                    return None;
                }
                has_locked_list = true;
                if consume_close_paren(src, &mut p) {
                    locked = true;
                } else {
                    let (v, _) = read_simple_atom(src, &mut p)?;
                    if !consume_close_paren(src, &mut p) {
                        return None;
                    }
                    if v == b"yes" {
                        locked = true;
                    } else if v != b"no" {
                        return None;
                    }
                }
            }
            b"status" => {
                let _ = read_simple_atom(src, &mut p)?;
                if !consume_close_paren(src, &mut p) {
                    return None;
                }
            }
            _ => return None,
        }
    }

    let (x, y) = at?;
    let mut flags = 0u32;
    if locked {
        flags |= REC_FLAG_LOCKED;
    }
    if micro {
        flags |= REC_FLAG_MICRO;
    }
    if let Some(id) = uuid {
        if is_valid_lowercase_source_id(id) {
            flags |= REC_FLAG_VALID_UUID;
        }
    }
    *pos = p;
    *lists = cur_lists;
    Some(FastVia {
        x,
        y,
        size: size.unwrap_or(0.6),
        drill: drill.unwrap_or(0.3),
        layer_a,
        layer_b,
        net_a,
        net_b,
        uuid,
        flags,
    })
}

struct Frame {
    header_pos: usize,
    child_count: u32,
    sib_count: u32,
    last_run_pos: usize,
    last_run_tag: u32,
    is_footprint: bool,
}

#[inline]
fn emit_or_coalesce_run(tape: &mut Vec<u32>, frame: &mut Frame, tag: u32, item_index: u32) -> Result<(), ParseError> {
    if frame.last_run_tag == tag {
        let word = tape[frame.last_run_pos];
        let count = word & PAYLOAD_MASK;
        if count < PAYLOAD_MASK {
            tape[frame.last_run_pos] = (tag << 29) | (count + 1);
            frame.sib_count = frame.sib_count.checked_add(1).ok_or(ParseError::Fallback)?;
            return Ok(());
        }
    }
    if frame.child_count >= PAYLOAD_MASK {
        return Err(ParseError::Fallback);
    }
    frame.last_run_pos = tape.len();
    frame.last_run_tag = tag;
    tape.push((tag << 29) | 1);
    tape.push(item_index);
    frame.child_count += 1;
    frame.sib_count = frame.sib_count.checked_add(1).ok_or(ParseError::Fallback)?;
    Ok(())
}

pub fn parse(raw: &[u8], flags: u32) -> Result<ParsedOutput, ParseError> {
    if raw.len() > MAX_BYTES {
        return Err(ParseError::TooLarge);
    }
    if !is_valid_utf8(raw) {
        return Err(ParseError::Fallback);
    }
    let src = if raw.starts_with(&[0xEF, 0xBB, 0xBF]) {
        &raw[3..]
    } else {
        raw
    };
    let fast_pts = (flags & FLAG_FAST_PTS) != 0;
    let fast_pcb = (flags & FLAG_FAST_PCB) != 0;

    let mut tape = Vec::with_capacity(HEADER_WORDS + (src.len() / 16).min(1 << 20));
    tape.resize(HEADER_WORDS, 0);
    let mut pool = StringPool::new((src.len() / 64).max(256));
    let mut pts_f64: Vec<f64> = Vec::new();
    let mut fp_lines_f64: Vec<f64> = Vec::new();
    let mut fp_lines_u32: Vec<u32> = Vec::new();
    let mut segs_f64: Vec<f64> = Vec::new();
    let mut segs_u32: Vec<u32> = Vec::new();
    let mut vias_f64: Vec<f64> = Vec::new();
    let mut vias_u32: Vec<u32> = Vec::new();

    let mut frames: Vec<Frame> = Vec::with_capacity(32);
    let mut str_scratch: Vec<u8> = Vec::with_capacity(256);
    let mut last_fp_layer: (&[u8], u32) = (&[], NONE_ID);

    let mut pos = 0usize;
    let n = src.len();
    let mut lists = 0usize;
    let mut root_lists = 0usize;
    let mut root_atoms = 0usize;
    let mut root_is_pcb = false;

    while pos < n {
        while pos < n && src[pos] <= 32 {
            pos += 1;
        }
        if pos < n && src[pos] == b'#' {
            skip_ws_and_comments(src, &mut pos);
        }
        if pos >= n {
            break;
        }
        let c = src[pos];
        if c == b'(' {
            let depth = frames.len();
            if depth >= MAX_DEPTH {
                return Err(ParseError::TooDeep);
            }
            if lists >= MAX_LISTS {
                return Err(ParseError::TooManyLists);
            }
            if depth > 0 {
                if let Some((head, after_head)) = peek_list_head(src, pos) {
                    if fast_pts && head == b"pts" {
                        if let Some((count, f64_off)) =
                            try_fast_pts(src, after_head, &mut pos, depth, &mut lists, &mut pts_f64)
                        {
                            let parent = frames.last_mut().ok_or(ParseError::Fallback)?;
                            if parent.child_count >= PAYLOAD_MASK {
                                return Err(ParseError::Fallback);
                            }
                            tape.push((TAG_PTS_F64 << 29) | count);
                            tape.push(f64_off);
                            parent.child_count += 1;
                            parent.sib_count =
                                parent.sib_count.checked_add(1).ok_or(ParseError::Fallback)?;
                            parent.last_run_tag = 0;
                            continue;
                        }
                    } else if fast_pcb && root_is_pcb {
                        if depth == 2 && frames[1].is_footprint && head == b"fp_line" {
                            if let Some(rec) =
                                try_fast_fp_line(src, after_head, &mut pos, depth, &mut lists)
                            {
                                let layer_id = if last_fp_layer.1 != NONE_ID && last_fp_layer.0 == rec.layer {
                                    last_fp_layer.1
                                } else {
                                    let id = pool.intern(rec.layer)?;
                                    last_fp_layer = (rec.layer, id);
                                    id
                                };
                                let item_idx = u32::try_from(fp_lines_u32.len())
                                    .map_err(|_| ParseError::Fallback)?;
                                fp_lines_f64.extend_from_slice(&[
                                    rec.x1, rec.y1, rec.x2, rec.y2, rec.width,
                                ]);
                                fp_lines_u32.push(layer_id);
                                let parent = frames.last_mut().ok_or(ParseError::Fallback)?;
                                emit_or_coalesce_run(
                                    &mut tape,
                                    parent,
                                    TAG_FP_LINE_RUN,
                                    item_idx,
                                )?;
                                continue;
                            }
                        } else if depth == 1 && head == b"segment" {
                            if let Some(rec) =
                                try_fast_segment(src, after_head, &mut pos, depth, &mut lists)
                            {
                                let layer_id = pool.intern(rec.layer)?;
                                let net_a_id = match rec.net_a {
                                    Some(s) => pool.intern(s)?,
                                    None => NONE_ID,
                                };
                                let net_b_id = match rec.net_b {
                                    Some(s) => pool.intern(s)?,
                                    None => NONE_ID,
                                };
                                let uuid_id = match rec.uuid {
                                    Some(s) => pool.push_raw(s)?,
                                    None => NONE_ID,
                                };
                                let item_idx = u32::try_from(segs_u32.len() / 6)
                                    .map_err(|_| ParseError::Fallback)?;
                                let sib_idx = frames[0].sib_count;
                                segs_f64.extend_from_slice(&[
                                    rec.x1, rec.y1, rec.x2, rec.y2, rec.width,
                                ]);
                                segs_u32.extend_from_slice(&[
                                    sib_idx, layer_id, net_a_id, net_b_id, uuid_id, rec.flags,
                                ]);
                                let parent = frames.last_mut().ok_or(ParseError::Fallback)?;
                                emit_or_coalesce_run(&mut tape, parent, TAG_SEG_RUN, item_idx)?;
                                continue;
                            }
                        } else if depth == 1 && head == b"via" {
                            if let Some(rec) =
                                try_fast_via(src, after_head, &mut pos, depth, &mut lists)
                            {
                                let layer_a_id = match rec.layer_a {
                                    Some(s) => pool.intern(s)?,
                                    None => NONE_ID,
                                };
                                let layer_b_id = match rec.layer_b {
                                    Some(s) => pool.intern(s)?,
                                    None => NONE_ID,
                                };
                                let net_a_id = match rec.net_a {
                                    Some(s) => pool.intern(s)?,
                                    None => NONE_ID,
                                };
                                let net_b_id = match rec.net_b {
                                    Some(s) => pool.intern(s)?,
                                    None => NONE_ID,
                                };
                                let uuid_id = match rec.uuid {
                                    Some(s) => pool.push_raw(s)?,
                                    None => NONE_ID,
                                };
                                let item_idx = u32::try_from(vias_u32.len() / 7)
                                    .map_err(|_| ParseError::Fallback)?;
                                let sib_idx = frames[0].sib_count;
                                vias_f64
                                    .extend_from_slice(&[rec.x, rec.y, rec.size, rec.drill]);
                                vias_u32.extend_from_slice(&[
                                    sib_idx,
                                    layer_a_id,
                                    layer_b_id,
                                    net_a_id,
                                    net_b_id,
                                    uuid_id,
                                    rec.flags,
                                ]);
                                let parent = frames.last_mut().ok_or(ParseError::Fallback)?;
                                emit_or_coalesce_run(&mut tape, parent, TAG_VIA_RUN, item_idx)?;
                                continue;
                            }
                        }
                    }
                }
            }
            lists += 1;
            pos += 1;
            let header_pos = tape.len();
            tape.push(0);
            frames.push(Frame {
                header_pos,
                child_count: 0,
                sib_count: 0,
                last_run_pos: 0,
                last_run_tag: 0,
                is_footprint: false,
            });
        } else if c == b')' {
            let Some(frame) = frames.pop() else {
                let char_idx = utf16_len_of_valid_utf8(&src[..pos])?;
                return Err(ParseError::UnbalancedParen(char_idx));
            };
            if frame.child_count > PAYLOAD_MASK {
                return Err(ParseError::Fallback);
            }
            tape[frame.header_pos] = (TAG_LIST << 29) | frame.child_count;
            pos += 1;
            if let Some(parent) = frames.last_mut() {
                if parent.child_count >= PAYLOAD_MASK {
                    return Err(ParseError::Fallback);
                }
                parent.child_count += 1;
                parent.sib_count = parent.sib_count.checked_add(1).ok_or(ParseError::Fallback)?;
                parent.last_run_tag = 0;
            } else {
                root_lists += 1;
            }
        } else if c == b'"' {
            let s = parse_quoted(src, &mut pos, &mut str_scratch)?;
            if frames.is_empty() {
                root_atoms += 1;
                continue;
            }
            let str_id = pool.intern(s)?;
            let parent = frames.last_mut().ok_or(ParseError::Fallback)?;
            if parent.child_count >= PAYLOAD_MASK {
                return Err(ParseError::Fallback);
            }
            tape.push((TAG_ATOM << 29) | str_id);
            parent.child_count += 1;
            parent.sib_count = parent.sib_count.checked_add(1).ok_or(ParseError::Fallback)?;
            parent.last_run_tag = 0;
        } else {
            let start = pos;
            while pos < n {
                let x = src[pos];
                if x <= 32 || x == b'(' || x == b')' {
                    break;
                }
                pos += 1;
            }
            let atom = &src[start..pos];
            if is_conflict_atom(atom) {
                return Err(ParseError::Conflict);
            }
            if frames.is_empty() {
                root_atoms += 1;
                continue;
            }
            let depth = frames.len();
            if depth == 1 && frames[0].child_count == 0 && atom == b"kicad_pcb" {
                root_is_pcb = true;
            } else if depth == 2
                && root_is_pcb
                && frames[1].child_count == 0
                && (atom == b"footprint" || atom == b"module")
            {
                frames[1].is_footprint = true;
            }
            let str_id = pool.intern(atom)?;
            let parent = frames.last_mut().ok_or(ParseError::Fallback)?;
            if parent.child_count >= PAYLOAD_MASK {
                return Err(ParseError::Fallback);
            }
            tape.push((TAG_ATOM << 29) | str_id);
            parent.child_count += 1;
            parent.sib_count = parent.sib_count.checked_add(1).ok_or(ParseError::Fallback)?;
            parent.last_run_tag = 0;
        }
    }

    if !frames.is_empty() {
        return Err(ParseError::EndedEarly);
    }
    if root_lists != 1 || root_atoms != 0 {
        return Err(ParseError::NotSingleList);
    }

    tape[0] = HEADER_WORDS as u32;
    tape[1] = pool.count();
    tape[2] = u32::try_from(fp_lines_u32.len()).map_err(|_| ParseError::Fallback)?;
    tape[3] = u32::try_from(segs_u32.len() / 6).map_err(|_| ParseError::Fallback)?;
    tape[4] = u32::try_from(vias_u32.len() / 7).map_err(|_| ParseError::Fallback)?;
    tape[5] = u32::try_from(pts_f64.len()).map_err(|_| ParseError::Fallback)?;
    tape[6] = pool.has_non_ascii as u32;
    tape[7] = 0;

    Ok(ParsedOutput {
        tape,
        str_bytes: pool.bytes,
        str_offsets: pool.offsets,
        pts_f64,
        fp_lines_f64,
        fp_lines_u32,
        segs_f64,
        segs_u32,
        vias_f64,
        vias_u32,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decode_str(out: &ParsedOutput, id: u32) -> String {
        let full = core::str::from_utf8(&out.str_bytes).unwrap();
        let utf16: Vec<u16> = full.encode_utf16().collect();
        let a = out.str_offsets[id as usize] as usize;
        let b = out.str_offsets[id as usize + 1] as usize;
        String::from_utf16(&utf16[a..b]).unwrap()
    }

    #[test]
    fn strict_f64_matches_std_parse() {
        let cases = [
            "0", "-0", "+0", "0.0", "-0.0", "1", "-1", "+1.5", ".5", "5.",
            "123.456789", "-987.654321", "0.000001", "2147.483647", "-2147.483647",
            "1e-6", "1E+6", "3.141592653589793", "0.1", "0.2", "0.3",
            "00000000000000000001.25", "123456789012345.0", "1234567890123456.0",
            "1.234567890123456789012345",
        ];
        for s in cases {
            let got = parse_strict_f64(s.as_bytes()).expect(s);
            let want: f64 = s.parse().unwrap();
            assert_eq!(got.to_bits(), want.to_bits(), "mismatch on {s}");
        }
        for bad in ["", "+", "-", ".", "NaN", "inf", "Infinity", "0x10", " 1", "1 ", "1e", "1e+", "1.2.3"] {
            assert!(parse_strict_f64(bad.as_bytes()).is_none(), "expected None for {bad:?}");
        }
    }

    #[test]
    fn string_escapes_match_sexpr() {
        let input = br#"(root "a\"b\\c" "\a\b\f\n\r\t\v" "\x41\xff\xag" "\101\377\777\8" "\q\xG")"#;
        let out = parse(input, 0).unwrap();
        assert_eq!(out.tape[8] >> 29, TAG_LIST);
        assert_eq!(out.tape[8] & PAYLOAD_MASK, 6);
        let mut strs = Vec::new();
        for i in 0..6 {
            let w = out.tape[9 + i];
            assert_eq!(w >> 29, TAG_ATOM);
            strs.push(decode_str(&out, w & PAYLOAD_MASK));
        }
        assert_eq!(strs[0], "root");
        assert_eq!(strs[1], "a\"b\\c");
        assert_eq!(strs[2], "\x07\x08\x0C\n\r\t\x0B");
        assert_eq!(strs[3], "A\u{00FF}\ng");
        assert_eq!(strs[4], "A\u{00FF}\u{00FF}\\8");
        assert_eq!(strs[5], "\\q\\xG");
    }

    #[test]
    fn comments_and_hash_in_atoms() {
        let input = b"# leading comment\n  # indented comment\n(kicad_pcb (net 1 #PWR01) #notcomment\n)";
        let out = parse(input, 0).unwrap();
        assert_eq!(out.tape[8] & PAYLOAD_MASK, 3); // kicad_pcb, (net ...), #notcomment
    }

    #[test]
    fn error_semantics() {
        assert_eq!(parse(b"", 0).err(), Some(ParseError::NotSingleList));
        assert_eq!(parse(b"atom", 0).err(), Some(ParseError::NotSingleList));
        assert_eq!(parse(b"(a) (b)", 0).err(), Some(ParseError::NotSingleList));
        assert_eq!(parse(b"(a", 0).err(), Some(ParseError::EndedEarly));
        assert_eq!(parse(b"(a \"unterminated)", 0).err(), Some(ParseError::EndedEarly));
        assert_eq!(parse(b"(a \"trailing\\", 0).err(), Some(ParseError::EndedEarly));
        assert_eq!(parse(b"(a <<<<<<< HEAD)", 0).err(), Some(ParseError::Conflict));
        assert_eq!(parse(b"(a >>>>>>> branch)", 0).err(), Some(ParseError::Conflict));
        // Conflict marker inside quotes is NOT a conflict error (matches sexpr.js).
        assert!(parse(b"(a \"<<<<<<<\")", 0).is_ok());
        // Unbalanced ')' reports exact UTF-16 offset (including emoji surrogate pair = 2 units).
        let emoji_input = "(a \"\u{1F600}\"))".as_bytes();
        // UTF-16: '('=0, 'a'=1, ' '=2, '"'=3, hi=4, lo=5, '"'=6, ')'=7, ')'=8
        assert_eq!(parse(emoji_input, 0).err(), Some(ParseError::UnbalancedParen(8)));
        // BOM stripped before counting UTF-16 offset.
        let bom_input = [0xEF, 0xBB, 0xBF, b'(', b')', b')'];
        assert_eq!(parse(&bom_input, 0).err(), Some(ParseError::UnbalancedParen(2)));
        // Depth > 256.
        let mut deep = vec![b'('; 257];
        deep.extend(vec![b')'; 257]);
        assert_eq!(parse(&deep, 0).err(), Some(ParseError::TooDeep));
        // Depth == 256 succeeds.
        let mut ok_deep = vec![b'('; 256];
        ok_deep.extend(vec![b')'; 256]);
        assert!(parse(&ok_deep, 0).is_ok());
        // Invalid UTF-8 triggers Fallback.
        assert_eq!(parse(&[b'(', 0xFF, b')'], 0).err(), Some(ParseError::Fallback));
    }

    #[test]
    fn fast_paths_extract_and_fallback_cleanly() {
        let pcb = br#"(kicad_pcb (version 20240108)
          (footprint "R_0603" (layer "F.Cu") (at 10 20)
            (fp_line (start -1 -0.5) (end 1 -0.5) (stroke (width 0.12) (type solid)) (layer "F.SilkS") (uuid "11111111-1111-1111-1111-111111111111"))
            (fp_line (start 1 -0.5) (end 1 0.5) (width 0.12) (layer "F.Fab"))
            (fp_line (start 0 0) (end 5 0) (stroke (width 0.1) (type dash)) (layer "F.SilkS"))
            (fp_line (start 0 0) (end 5 0) (layer "Edge.Cuts") (width 0.1))
          )
          (segment (start 0 0) (end 10 0) (width 0.25) (layer "F.Cu") (net 1) (uuid "22222222-2222-2222-2222-222222222222"))
          (segment (start 10 0) (end 20 0) (width 0.25) (layer "In1.Cu") (net 2) locked)
          (segment (start 0 0) (end 5 0) (width 0.2) (layers "F.Cu" "F.Mask") (net 1))
          (via (at 5 5) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1) (uuid "33333333-3333-3333-3333-333333333333"))
          (via (at 6 6) (size 0.5) (drill 0.25) (layers "F.Cu" "B.Cu") (net 1) (tenting front))
          (zone (net 1) (polygon (pts (xy 0 0) (xy 10 0) (xy 10 10)))
            (filled_polygon (layer "F.Cu") (pts (xy 1 1) (xy 9 1) (xy 9 9) (xy 1 9))))
          (zone (net 1) (polygon (pts (xy 0 0) (arc (start 1 0) (mid 2 1) (end 3 0)))))
        )"#;
        let out = parse(pcb, FLAG_FAST_PTS | FLAG_FAST_PCB).unwrap();
        // 2 fast fp_lines (dashed + Edge.Cuts fell back to normal list).
        assert_eq!(out.tape[2], 2);
        assert_eq!(out.fp_lines_f64, vec![-1.0, -0.5, 1.0, -0.5, 0.12, 1.0, -0.5, 1.0, 0.5, 0.12]);
        // 2 fast segments (layers F.Cu F.Mask fell back).
        assert_eq!(out.tape[3], 2);
        assert_eq!(out.segs_u32[0], 3); // sibling index #3 (after version=1, footprint=2)
        assert_eq!(out.segs_u32[5] & REC_FLAG_VALID_UUID, REC_FLAG_VALID_UUID);
        assert_eq!(out.segs_u32[6], 4); // sibling index #4
        assert_eq!(out.segs_u32[11] & REC_FLAG_LOCKED, REC_FLAG_LOCKED);
        // 1 fast via (tenting fell back).
        assert_eq!(out.tape[4], 1);
        assert_eq!(out.vias_u32[0], 6); // sibling index #6 (version=1, fp=2, seg=3,4,5)
        // 7 fast pts (3 + 4; arc zone fell back).
        assert_eq!(out.tape[5], 14);
        assert_eq!(out.pts_f64.len(), 14);
    }

    #[test]
    fn fast_paths_rewind_on_errors() {
        // Conflict inside a candidate fp_line must still report Conflict!
        let bad1 = b"(kicad_pcb (footprint \"A\" (fp_line (start 0 0) (end 1 1) (layer \"F.SilkS\") <<<<<<<)))";
        assert_eq!(parse(bad1, FLAG_FAST_PTS | FLAG_FAST_PCB).err(), Some(ParseError::Conflict));
        // Unclosed string inside candidate pts must report EndedEarly!
        let bad2 = b"(kicad_pcb (zone (polygon (pts (xy 0 0) (xy \"1 2)))))";
        assert_eq!(parse(bad2, FLAG_FAST_PTS | FLAG_FAST_PCB).err(), Some(ParseError::EndedEarly));
        // Depth == 255 + (xy) = 256 succeeds; depth == 256 + (xy) = 257 reports TooDeep!
        let mut ok3 = vec![b'('; 255];
        ok3.extend_from_slice(b"pts (xy 1 2)");
        ok3.extend(vec![b')'; 255]);
        assert!(parse(&ok3, FLAG_FAST_PTS).is_ok());

        let mut bad3 = vec![b'('; 256];
        bad3.extend_from_slice(b"pts (xy 1 2)");
        bad3.extend(vec![b')'; 256]);
        assert_eq!(parse(&bad3, FLAG_FAST_PTS).err(), Some(ParseError::TooDeep));
    }
}
