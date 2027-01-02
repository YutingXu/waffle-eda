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
//! Every dynamic allocation is fallible (`try_reserve`) so hostile or huge inputs return
//! `ParseError::Fallback` rather than trapping the WebAssembly instance.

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

/// Flat typed-array strides shared with `engine/bridge.js` and `import-kicad.js`.
pub const FP_LINE_F64_STRIDE: usize = 5;
pub const SEG_F64_STRIDE: usize = 5;
pub const SEG_U32_STRIDE: usize = 6;
pub const VIA_F64_STRIDE: usize = 4;
pub const VIA_U32_STRIDE: usize = 7;

/// Bit flags for fast `segment` and `via` records.
pub const REC_FLAG_LOCKED: u32 = 1;
pub const REC_FLAG_MICRO: u32 = 2;
pub const REC_FLAG_VALID_UUID: u32 = 4;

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
    /// Flat `[x1, y1, x2, y2, width, ...]` (`FP_LINE_F64_STRIDE`) for `TAG_FP_LINE_RUN`.
    pub fp_lines_f64: Vec<f64>,
    /// Flat `[layer_str_id, ...]` (stride 1) for `TAG_FP_LINE_RUN`.
    pub fp_lines_u32: Vec<u32>,
    /// Flat `[x1, y1, x2, y2, width, ...]` (`SEG_F64_STRIDE`) for `TAG_SEG_RUN`.
    pub segs_f64: Vec<f64>,
    /// Flat `[sib_idx, layer_id, net_a_id, net_b_id, uuid_id, flags, ...]` (`SEG_U32_STRIDE`).
    pub segs_u32: Vec<u32>,
    /// Flat `[x, y, size, drill, ...]` (`VIA_F64_STRIDE`) for `TAG_VIA_RUN`.
    pub vias_f64: Vec<f64>,
    /// Flat `[sib_idx, layer_a_id, layer_b_id, net_a_id, net_b_id, uuid_id, flags, ...]` (`VIA_U32_STRIDE`).
    pub vias_u32: Vec<u32>,
}

#[inline]
fn try_push<T>(v: &mut Vec<T>, val: T) -> Result<(), ParseError> {
    if v.len() == v.capacity() {
        v.try_reserve(1).map_err(|_| ParseError::Fallback)?;
    }
    v.push(val);
    Ok(())
}

#[inline]
fn try_extend<T: Copy>(v: &mut Vec<T>, slice: &[T]) -> Result<(), ParseError> {
    if v.capacity() - v.len() < slice.len() {
        v.try_reserve(slice.len()).map_err(|_| ParseError::Fallback)?;
    }
    v.extend_from_slice(slice);
    Ok(())
}

fn try_vec_cap<T>(cap: usize) -> Result<Vec<T>, ParseError> {
    let mut v = Vec::new();
    v.try_reserve(cap).map_err(|_| ParseError::Fallback)?;
    Ok(v)
}

fn try_vec_zeroed<T: Copy>(len: usize, zero: T) -> Result<Vec<T>, ParseError> {
    let mut v = Vec::new();
    v.try_reserve_exact(len).map_err(|_| ParseError::Fallback)?;
    v.resize(len, zero);
    Ok(v)
}

const MAX_INTERN_LEN: usize = 64;

#[inline]
fn is_uuid_like(s: &[u8]) -> bool {
    s.len() == 36 && s[8] == b'-' && s[13] == b'-' && s[18] == b'-' && s[23] == b'-'
}

struct StringPool {
    bytes: Vec<u8>,
    offsets: Vec<u32>,      // UTF-16 offsets (len = count + 1)
    byte_offsets: Vec<u32>, // UTF-8 byte offsets (len = count + 1)
    table: Vec<u32>,        // open-addressing hash table storing (str_id + 1), 0 = empty
    interned: usize,
    utf16_len: u32,
}

impl StringPool {
    fn new(cap_hint: usize) -> Result<Self, ParseError> {
        let mut offsets = try_vec_cap(cap_hint.min(65536) + 1)?;
        offsets.push(0);
        let mut byte_offsets = try_vec_cap(cap_hint.min(65536) + 1)?;
        byte_offsets.push(0);
        Ok(Self {
            bytes: try_vec_cap((cap_hint * 8).min(256 * 1024))?,
            offsets,
            byte_offsets,
            table: try_vec_zeroed(4096, 0)?,
            interned: 0,
            utf16_len: 0,
        })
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
        let mut new_table = try_vec_zeroed(new_cap, 0u32)?;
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
            utf16_len_of_valid_utf8(s)?
        };
        let next_utf16 = self.utf16_len.checked_add(delta).ok_or(ParseError::Fallback)?;
        let next_bytes = self.bytes.len().checked_add(s.len()).ok_or(ParseError::Fallback)?;
        let next_bytes_u32 = u32::try_from(next_bytes).map_err(|_| ParseError::Fallback)?;
        try_extend(&mut self.bytes, s)?;
        try_push(&mut self.offsets, next_utf16)?;
        try_push(&mut self.byte_offsets, next_bytes_u32)?;
        self.utf16_len = next_utf16;
        Ok(id)
    }

    fn intern(&mut self, s: &[u8]) -> Result<u32, ParseError> {
        // Unique 36-char UUIDs and long strings bypass the hash table to avoid rehash churn.
        if s.len() > MAX_INTERN_LEN || is_uuid_like(s) {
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
            Some(v) => self.push_raw(v),
            None => Ok(NONE_ID),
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
fn skip_ws_fast(src: &[u8], pos: &mut usize) {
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
    // `trailing_zeros` after the last non-zero digit: each contributes +1 to power of 10,
    // while each digit after '.' contributed +1 to `frac_digits`.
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

/// Reads a simple atom (bare or backslash-free quoted string) without allocating.
#[inline]
fn read_simple_atom<'a>(src: &'a [u8], pos: &mut usize) -> Option<(&'a [u8], bool)> {
    skip_ws_fast(src, pos);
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

/// Peeks the bare head atom of a list starting at `src[pos] == b'('` without mutating `pos`.
#[inline]
fn peek_list_head(src: &[u8], pos: usize) -> Option<(&[u8], usize)> {
    let mut p = pos + 1;
    skip_ws_fast(src, &mut p);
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
    skip_ws_fast(src, pos);
    if *pos < src.len() && src[*pos] == b')' {
        *pos += 1;
        true
    } else {
        false
    }
}

/// Fast inline numeric token reader (bare or backslash-free quoted decimal).
#[inline]
fn read_f64_token(src: &[u8], pos: &mut usize) -> Option<f64> {
    skip_ws_fast(src, pos);
    let n = src.len();
    let i = *pos;
    if i >= n {
        return None;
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
fn read_nonneg_f64_list(src: &[u8], pos: &mut usize, slot: &mut Option<f64>) -> bool {
    if slot.is_some() {
        return false;
    }
    let Some(v) = read_f64_token(src, pos) else { return false };
    if !(v >= 0.0) || !consume_close_paren(src, pos) {
        return false;
    }
    *slot = Some(v);
    true
}

#[inline]
fn read_net_list<'a>(
    src: &'a [u8],
    pos: &mut usize,
    has_net: &mut bool,
    net_a: &mut Option<&'a [u8]>,
    net_b: &mut Option<&'a [u8]>,
) -> bool {
    if *has_net {
        return false;
    }
    *has_net = true;
    let Some((a, _)) = read_simple_atom(src, pos) else { return false };
    *net_a = Some(a);
    if consume_close_paren(src, pos) {
        return true;
    }
    let Some((b, _)) = read_simple_atom(src, pos) else { return false };
    *net_b = Some(b);
    consume_close_paren(src, pos)
}

#[inline]
fn read_uuid_list<'a>(src: &'a [u8], pos: &mut usize, slot: &mut Option<&'a [u8]>) -> bool {
    if slot.is_some() {
        return false;
    }
    let Some((id, _)) = read_simple_atom(src, pos) else { return false };
    if !consume_close_paren(src, pos) {
        return false;
    }
    *slot = Some(id);
    true
}

#[inline]
fn read_locked_list(src: &[u8], pos: &mut usize, seen: &mut bool, locked: &mut bool) -> bool {
    if *seen {
        return false;
    }
    *seen = true;
    if consume_close_paren(src, pos) {
        *locked = true;
        return true;
    }
    let Some((v, _)) = read_simple_atom(src, pos) else { return false };
    if !consume_close_paren(src, pos) {
        return false;
    }
    if v == b"yes" {
        *locked = true;
        true
    } else {
        v == b"no"
    }
}

#[inline]
fn skip_single_atom_list(src: &[u8], pos: &mut usize) -> bool {
    read_simple_atom(src, pos).is_some() && consume_close_paren(src, pos)
}

fn skip_atom_list(src: &[u8], pos: &mut usize) -> bool {
    loop {
        skip_ws_fast(src, pos);
        if *pos >= src.len() {
            return false;
        }
        if src[*pos] == b')' {
            *pos += 1;
            return true;
        }
        if read_simple_atom(src, pos).is_none() {
            return false;
        }
    }
}

fn read_stroke_list(
    src: &[u8],
    pos: &mut usize,
    cur_lists: &mut usize,
    has_stroke: &mut bool,
    stroke_width: &mut Option<f64>,
) -> bool {
    if *has_stroke {
        return false;
    }
    *has_stroke = true;
    loop {
        skip_ws_fast(src, pos);
        if *pos >= src.len() {
            return false;
        }
        if src[*pos] == b')' {
            *pos += 1;
            return true;
        }
        if src[*pos] != b'(' {
            return false;
        }
        *cur_lists += 1;
        if *cur_lists > MAX_LISTS {
            return false;
        }
        *pos += 1;
        let Some((sh, _)) = read_simple_atom(src, pos) else { return false };
        match sh {
            b"width" => {
                if stroke_width.is_some() {
                    return false;
                }
                let Some(w) = read_f64_token(src, pos) else { return false };
                if !consume_close_paren(src, pos) {
                    return false;
                }
                *stroke_width = Some(w);
            }
            b"type" => {
                let Some((t_tok, _)) = read_simple_atom(src, pos) else { return false };
                if !consume_close_paren(src, pos) || (t_tok != b"solid" && t_tok != b"default") {
                    return false;
                }
            }
            b"color" => {
                if !skip_atom_list(src, pos) {
                    return false;
                }
            }
            _ => return false,
        }
    }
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
            let (a, b) = (mid[0], mid[1]);
            return ((a == b'1' || a == b'2') && b.is_ascii_digit()) || (a == b'3' && b == b'0');
        }
    }
    false
}

/// Statically verified KiCad non-Edge.Cuts layers guaranteed to map to a valid Waffle layer.
fn is_known_fp_layer(s: &[u8]) -> bool {
    if is_kicad_copper_layer(s) {
        return true;
    }
    if matches!(
        s,
        b"F.SilkS" | b"B.SilkS" | b"F.Silkscreen" | b"B.Silkscreen"
            | b"F.Fab" | b"B.Fab" | b"F.Fabrication" | b"B.Fabrication"
            | b"F.CrtYd" | b"B.CrtYd" | b"F.Courtyard" | b"B.Courtyard"
            | b"F.Mask" | b"B.Mask" | b"F.Paste" | b"B.Paste"
            | b"F.Adhes" | b"B.Adhes" | b"F.Adhesive" | b"B.Adhesive"
            | b"Dwgs.User" | b"User.Drawings" | b"Cmts.User" | b"User.Comments"
            | b"Eco1.User" | b"Eco2.User" | b"User.Eco1" | b"User.Eco2"
            | b"Margin" | b"User.Margin"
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

/// Fast-path `(pts (xy x y) ...)` extractor. Atomically restores `pts_f64` on bail-out.
fn try_fast_pts(
    src: &[u8],
    after_head: usize,
    pos: &mut usize,
    depth: usize,
    lists: &mut usize,
    pts_f64: &mut Vec<f64>,
) -> Result<Option<(u32, u32)>, ParseError> {
    if depth + 2 > MAX_DEPTH {
        return Ok(None);
    }
    let saved_f64 = pts_f64.len();
    let Ok(f64_offset) = u32::try_from(saved_f64) else { return Ok(None) };
    let mut p = after_head;
    let mut cur_lists = *lists + 1;
    if cur_lists > MAX_LISTS {
        return Ok(None);
    }
    let mut count = 0u32;
    let n = src.len();
    loop {
        skip_ws_fast(src, &mut p);
        if p >= n {
            pts_f64.truncate(saved_f64);
            return Ok(None);
        }
        let c = src[p];
        if c == b')' {
            p += 1;
            break;
        }
        if c != b'(' {
            pts_f64.truncate(saved_f64);
            return Ok(None);
        }
        cur_lists += 1;
        if cur_lists > MAX_LISTS || count >= PAYLOAD_MASK {
            pts_f64.truncate(saved_f64);
            return Ok(None);
        }
        p += 1;
        if p + 3 <= n && src[p] == b'x' && src[p + 1] == b'y' && src[p + 2] <= 32 {
            p += 3;
        } else {
            let Some((xy_head, _)) = read_simple_atom(src, &mut p) else {
                pts_f64.truncate(saved_f64);
                return Ok(None);
            };
            if xy_head != b"xy" {
                pts_f64.truncate(saved_f64);
                return Ok(None);
            }
        }
        let Some((x, y)) = read_pair_f64(src, &mut p) else {
            pts_f64.truncate(saved_f64);
            return Ok(None);
        };
        if try_extend(pts_f64, &[x, y]).is_err() {
            pts_f64.truncate(saved_f64);
            return Err(ParseError::Fallback);
        }
        count += 1;
    }
    if count == 0 {
        pts_f64.truncate(saved_f64);
        return Ok(None);
    }
    *pos = p;
    *lists = cur_lists;
    Ok(Some((count, f64_offset)))
}

struct FastFpLine<'a> {
    x1: f64,
    y1: f64,
    x2: f64,
    y2: f64,
    width: f64,
    layer: &'a [u8],
}

fn try_fast_fp_line<'a>(
    src: &'a [u8],
    after_head: usize,
    pos: &mut usize,
    depth: usize,
    lists: &mut usize,
) -> Option<FastFpLine<'a>> {
    if depth + 3 > MAX_DEPTH {
        return None;
    }
    let mut p = after_head;
    let mut cur_lists = *lists + 1;
    if cur_lists > MAX_LISTS {
        return None;
    }
    let (mut start, mut end, mut layer) = (None, None, None);
    let (mut direct_width, mut stroke_width, mut has_stroke) = (None, None, false);
    loop {
        skip_ws_fast(src, &mut p);
        if p >= src.len() {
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
        let (ch, _) = read_simple_atom(src, &mut p)?;
        match ch {
            b"start" if start.is_none() => start = Some(read_pair_f64(src, &mut p)?),
            b"end" if end.is_none() => end = Some(read_pair_f64(src, &mut p)?),
            b"layer" if layer.is_none() => {
                let (ln, _) = read_simple_atom(src, &mut p)?;
                if !consume_close_paren(src, &mut p) || !is_known_fp_layer(ln) {
                    return None;
                }
                layer = Some(ln);
            }
            b"width" if direct_width.is_none() => {
                let w = read_f64_token(src, &mut p)?;
                if !consume_close_paren(src, &mut p) {
                    return None;
                }
                direct_width = Some(w);
            }
            b"stroke" => {
                if !read_stroke_list(src, &mut p, &mut cur_lists, &mut has_stroke, &mut stroke_width) {
                    return None;
                }
            }
            b"uuid" | b"tstamp" => {
                if !skip_single_atom_list(src, &mut p) {
                    return None;
                }
            }
            _ => return None,
        }
    }
    let ((x1, y1), (x2, y2), layer) = (start?, end?, layer?);
    *pos = p;
    *lists = cur_lists;
    Some(FastFpLine { x1, y1, x2, y2, width: direct_width.or(stroke_width).unwrap_or(0.0), layer })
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
    let (mut start, mut end, mut width, mut layer) = (None, None, None, None);
    let (mut has_net, mut net_a, mut net_b, mut uuid) = (false, None, None, None);
    let (mut locked, mut has_locked_list) = (false, false);
    loop {
        skip_ws_fast(src, &mut p);
        if p >= src.len() {
            return None;
        }
        if src[p] == b')' {
            p += 1;
            break;
        }
        if src[p] != b'(' {
            let (atom, _) = read_simple_atom(src, &mut p)?;
            if atom != b"locked" {
                return None;
            }
            locked = true;
            continue;
        }
        cur_lists += 1;
        if cur_lists > MAX_LISTS {
            return None;
        }
        p += 1;
        let (ch, _) = read_simple_atom(src, &mut p)?;
        let ok = match ch {
            b"start" if start.is_none() => { start = Some(read_pair_f64(src, &mut p)?); true }
            b"end" if end.is_none() => { end = Some(read_pair_f64(src, &mut p)?); true }
            b"width" => read_nonneg_f64_list(src, &mut p, &mut width),
            b"layer" if layer.is_none() => {
                let (ln, _) = read_simple_atom(src, &mut p)?;
                layer = Some(ln);
                consume_close_paren(src, &mut p) && is_kicad_copper_layer(ln)
            }
            b"net" => read_net_list(src, &mut p, &mut has_net, &mut net_a, &mut net_b),
            b"uuid" | b"tstamp" => read_uuid_list(src, &mut p, &mut uuid),
            b"locked" => read_locked_list(src, &mut p, &mut has_locked_list, &mut locked),
            b"status" => skip_single_atom_list(src, &mut p),
            _ => false,
        };
        if !ok {
            return None;
        }
    }
    let ((x1, y1), (x2, y2), layer) = (start?, end?, layer?);
    let mut flags = if locked { REC_FLAG_LOCKED } else { 0 };
    if uuid.is_some_and(is_valid_lowercase_source_id) {
        flags |= REC_FLAG_VALID_UUID;
    }
    *pos = p;
    *lists = cur_lists;
    Some(FastSegment { x1, y1, x2, y2, width: width.unwrap_or(0.25), layer, net_a, net_b, uuid, flags })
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
    let (mut at, mut size, mut drill) = (None, None, None);
    let (mut has_layers, mut layer_a, mut layer_b) = (false, None, None);
    let (mut has_net, mut net_a, mut net_b, mut uuid) = (false, None, None, None);
    let (mut locked, mut has_locked_list, mut micro) = (false, false, false);
    loop {
        skip_ws_fast(src, &mut p);
        if p >= src.len() {
            return None;
        }
        if src[p] == b')' {
            p += 1;
            break;
        }
        if src[p] != b'(' {
            let (atom, _) = read_simple_atom(src, &mut p)?;
            match atom {
                b"locked" => locked = true,
                b"micro" => micro = true,
                b"blind" => {}
                _ => return None,
            }
            continue;
        }
        cur_lists += 1;
        if cur_lists > MAX_LISTS {
            return None;
        }
        p += 1;
        let (ch, _) = read_simple_atom(src, &mut p)?;
        let ok = match ch {
            b"at" if at.is_none() => { at = Some(read_pair_f64(src, &mut p)?); true }
            b"size" => read_nonneg_f64_list(src, &mut p, &mut size),
            b"drill" => read_nonneg_f64_list(src, &mut p, &mut drill),
            b"layers" if !has_layers => {
                has_layers = true;
                let (la, _) = read_simple_atom(src, &mut p)?;
                let (lb, _) = read_simple_atom(src, &mut p)?;
                layer_a = Some(la);
                layer_b = Some(lb);
                consume_close_paren(src, &mut p)
            }
            b"net" => read_net_list(src, &mut p, &mut has_net, &mut net_a, &mut net_b),
            b"uuid" | b"tstamp" => read_uuid_list(src, &mut p, &mut uuid),
            b"locked" => read_locked_list(src, &mut p, &mut has_locked_list, &mut locked),
            b"status" => skip_single_atom_list(src, &mut p),
            _ => false,
        };
        if !ok {
            return None;
        }
    }
    let (x, y) = at?;
    let mut flags = (if locked { REC_FLAG_LOCKED } else { 0 }) | (if micro { REC_FLAG_MICRO } else { 0 });
    if uuid.is_some_and(is_valid_lowercase_source_id) {
        flags |= REC_FLAG_VALID_UUID;
    }
    *pos = p;
    *lists = cur_lists;
    Some(FastVia {
        x, y, size: size.unwrap_or(0.6), drill: drill.unwrap_or(0.3),
        layer_a, layer_b, net_a, net_b, uuid, flags,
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
fn bump_parent(parent: &mut Frame) -> Result<(), ParseError> {
    if parent.child_count >= PAYLOAD_MASK {
        return Err(ParseError::Fallback);
    }
    parent.child_count += 1;
    parent.sib_count = parent.sib_count.checked_add(1).ok_or(ParseError::Fallback)?;
    parent.last_run_tag = 0;
    Ok(())
}

#[inline]
fn emit_or_coalesce_run(
    tape: &mut Vec<u32>,
    frame: &mut Frame,
    tag: u32,
    item_index: u32,
) -> Result<(), ParseError> {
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
    try_extend(tape, &[(tag << 29) | 1, item_index])?;
    frame.child_count += 1;
    frame.sib_count = frame.sib_count.checked_add(1).ok_or(ParseError::Fallback)?;
    Ok(())
}

struct Parser<'a> {
    src: &'a [u8],
    fast_pts: bool,
    fast_pcb: bool,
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
    pos: usize,
    lists: usize,
    root_is_pcb: bool,
}

impl<'a> Parser<'a> {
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
                    header_pos, child_count: 0, sib_count: 0, last_run_pos: 0, last_run_tag: 0, is_footprint: false,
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
                while self.pos < n {
                    let x = self.src[self.pos];
                    if x <= 32 || x == b'(' || x == b')' {
                        break;
                    }
                    self.pos += 1;
                }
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
    let mut tape = try_vec_cap(HEADER_WORDS + (src.len() / 16).min(1 << 20))?;
    tape.resize(HEADER_WORDS, 0);
    let parser = Parser {
        src,
        fast_pts: (flags & FLAG_FAST_PTS) != 0,
        fast_pcb: (flags & FLAG_FAST_PCB) != 0,
        tape,
        pool: StringPool::new((src.len() / 64).max(256))?,
        pts_f64: Vec::new(),
        fp_lines_f64: Vec::new(),
        fp_lines_u32: Vec::new(),
        segs_f64: Vec::new(),
        segs_u32: Vec::new(),
        vias_f64: Vec::new(),
        vias_u32: Vec::new(),
        frames: try_vec_cap(32)?,
        str_scratch: try_vec_cap(256)?,
        last_fp_layer: (&[], NONE_ID),
        pos: 0,
        lists: 0,
        root_is_pcb: false,
    };
    parser.run()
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
            "1e-6", "1E+6", "2.5e-3", "0e99", "-0e-50", "0.1", "0.2", "0.3",
            "00000000000000000001.25", "123456789012345.0", "12000000000000000000000",
        ];
        for s in cases {
            let got = parse_strict_f64(s.as_bytes()).expect(s);
            let want: f64 = s.parse().unwrap();
            assert_eq!(got.to_bits(), want.to_bits(), "mismatch on {s}");
        }
        for bad in [
            "", "+", "-", ".", "NaN", "inf", "Infinity", "0x10", " 1", "1 ", "1e", "1e+", "1.2.3",
            "1234567890123456.0", "1.234567890123456789012345", "1e30", "1e-30",
        ] {
            assert!(parse_strict_f64(bad.as_bytes()).is_none(), "expected None for {bad:?}");
        }
    }

    #[test]
    fn string_escapes_and_leading_bom_pool() {
        let input = br#"(root "a\"b\\c" "\a\b\f\n\r\t\v" "\x41\xff\xag" "\101\377\777\8" "\q\xG")"#;
        let out = parse(input, 0).unwrap();
        assert_eq!(out.tape[HEADER_WORDS] >> 29, TAG_LIST);
        assert_eq!(out.tape[HEADER_WORDS] & PAYLOAD_MASK, 6);
        let strs: Vec<String> = (0..6)
            .map(|i| decode_str(&out, out.tape[HEADER_WORDS + 1 + i] & PAYLOAD_MASK))
            .collect();
        assert_eq!(strs, ["root", "a\"b\\c", "\x07\x08\x0C\n\r\t\x0B", "A\u{00FF}\ng", "A\u{00FF}\u{00FF}\\8", "\\q\\xG"]);

        // First string in pool starting with U+FEFF must preserve exact UTF-16 offsets.
        let feff = "(\"\u{FEFF}\" \"hello\" \"world\")".as_bytes();
        let out2 = parse(feff, 0).unwrap();
        assert_eq!(decode_str(&out2, 0), "\u{FEFF}");
        assert_eq!(decode_str(&out2, 1), "hello");
        assert_eq!(decode_str(&out2, 2), "world");

        // Double BOM with FLAG_STRIP_BOM strips only the first BOM; second remains as root atom.
        let dbl = [0xEF, 0xBB, 0xBF, 0xEF, 0xBB, 0xBF, b'(', b'a', b')'];
        assert_eq!(parse(&dbl, FLAG_STRIP_BOM).err(), Some(ParseError::NotSingleList));
    }

    #[test]
    fn comments_and_hash_in_atoms() {
        let input = b"# leading comment\n  # indented comment\n(kicad_pcb (net 1 #PWR01) #notcomment\n)";
        let out = parse(input, 0).unwrap();
        assert_eq!(out.tape[HEADER_WORDS] & PAYLOAD_MASK, 3);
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
        assert!(parse(b"(a \"<<<<<<<\")", 0).is_ok());
        let emoji_input = "(a \"\u{1F600}\"))".as_bytes();
        assert_eq!(parse(emoji_input, 0).err(), Some(ParseError::UnbalancedParen(8)));
        let bom_input = [0xEF, 0xBB, 0xBF, b'(', b')', b')'];
        assert_eq!(parse(&bom_input, FLAG_STRIP_BOM).err(), Some(ParseError::UnbalancedParen(2)));
        assert_eq!(parse(&bom_input, 0).err(), Some(ParseError::UnbalancedParen(3)));
        let mut deep = vec![b'('; 257];
        deep.extend(vec![b')'; 257]);
        assert_eq!(parse(&deep, 0).err(), Some(ParseError::TooDeep));
        let mut ok_deep = vec![b'('; 256];
        ok_deep.extend(vec![b')'; 256]);
        assert!(parse(&ok_deep, 0).is_ok());
        assert_eq!(parse(&[b'(', 0xFF, b')'], 0).err(), Some(ParseError::Fallback));
    }

    #[test]
    fn fast_paths_extract_and_fallback_cleanly() {
        let pcb = br#"(kicad_pcb (version 20240108)
          (footprint "R_0603" (layer "F.Cu") (at 10 20)
            (fp_line (start -1 -0.5) (end 1 -0.5) (stroke (width 0.12) (type solid) (color 0 0 0 0)) (layer "F.SilkS") (uuid "11111111-1111-1111-1111-111111111111"))
            (fp_line (start 1 -0.5) (end 1 0.5) (width 0.12) (layer "User.9"))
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
        assert_eq!(out.tape[2], 2);
        assert_eq!(out.fp_lines_f64, vec![-1.0, -0.5, 1.0, -0.5, 0.12, 1.0, -0.5, 1.0, 0.5, 0.12]);
        assert_eq!(out.tape[3], 2);
        assert_eq!(out.segs_u32[0], 3);
        assert_eq!(out.segs_u32[5] & REC_FLAG_VALID_UUID, REC_FLAG_VALID_UUID);
        assert_eq!(out.segs_u32[SEG_U32_STRIDE], 4);
        assert_eq!(out.segs_u32[SEG_U32_STRIDE + 5] & REC_FLAG_LOCKED, REC_FLAG_LOCKED);
        assert_eq!(out.tape[4], 1);
        assert_eq!(out.vias_u32[0], 6);
        assert_eq!(out.tape[5], 14);
        assert_eq!(out.pts_f64.len(), 14);
        // Malformed nameless footprint: fp[1] is the fp_line list itself, so fast fp_line must NOT fire.
        let nameless = b"(kicad_pcb (footprint (fp_line (start 0 0) (end 1 1) (width 0.12) (layer \"F.SilkS\"))))";
        let out_nl = parse(nameless, FLAG_FAST_PTS | FLAG_FAST_PCB).unwrap();
        assert_eq!(out_nl.tape[2], 0);
        assert!(out_nl.fp_lines_u32.is_empty());
    }

    #[test]
    fn fast_paths_rewind_on_errors() {
        let bad1 = b"(kicad_pcb (footprint \"A\" (fp_line (start 0 0) (end 1 1) (layer \"F.SilkS\") <<<<<<<)))";
        assert_eq!(parse(bad1, FLAG_FAST_PTS | FLAG_FAST_PCB).err(), Some(ParseError::Conflict));
        let bad2 = b"(kicad_pcb (zone (polygon (pts (xy 0 0) (xy \"1 2)))))";
        assert_eq!(parse(bad2, FLAG_FAST_PTS | FLAG_FAST_PCB).err(), Some(ParseError::EndedEarly));
        let bad_seg = b"(kicad_pcb (segment (start 0 0) (end 1 1) (layer \"F.Cu\") <<<<<<<))";
        assert_eq!(parse(bad_seg, FLAG_FAST_PTS | FLAG_FAST_PCB).err(), Some(ParseError::Conflict));
        let bad_via = b"(kicad_pcb (via (at 1 2) (size 0.6) (uuid \"unclosed)))";
        assert_eq!(parse(bad_via, FLAG_FAST_PTS | FLAG_FAST_PCB).err(), Some(ParseError::EndedEarly));

        let mut ok3 = vec![b'('; 255];
        ok3.extend_from_slice(b"pts (xy 1 2)");
        ok3.extend(vec![b')'; 255]);
        assert!(parse(&ok3, FLAG_FAST_PTS).is_ok());

        let mut bad3 = vec![b'('; 256];
        bad3.extend_from_slice(b"pts (xy 1 2)");
        bad3.extend(vec![b')'; 256]);
        assert_eq!(parse(&bad3, FLAG_FAST_PTS).err(), Some(ParseError::TooDeep));
    }

    #[test]
    fn known_fp_layers_cover_all_tech_and_user_layers() {
        for layer in [
            "F.Cu", "B.Cu", "In1.Cu", "In15.Cu", "In30.Cu",
            "F.SilkS", "B.SilkS", "F.Silkscreen", "B.Silkscreen",
            "F.Fab", "B.Fab", "F.Fabrication", "B.Fabrication",
            "F.CrtYd", "B.CrtYd", "F.Courtyard", "B.Courtyard",
            "F.Mask", "B.Mask", "F.Paste", "B.Paste",
            "F.Adhes", "B.Adhes", "F.Adhesive", "B.Adhesive",
            "Dwgs.User", "User.Drawings", "Cmts.User", "User.Comments",
            "Eco1.User", "Eco2.User", "User.Eco1", "User.Eco2",
            "Margin", "User.Margin",
            "User.1", "User.2", "User.3", "User.4", "User.5", "User.6", "User.7", "User.8", "User.9",
        ] {
            assert!(is_known_fp_layer(layer.as_bytes()), "missing layer {layer}");
        }
        for rejected in ["Edge.Cuts", "In0.Cu", "In31.Cu", "User.0", "Foo.Bar"] {
            assert!(!is_known_fp_layer(rejected.as_bytes()), "should reject {rejected}");
        }
    }
}
