//! KiCad PCB & points fast-path extractors (`pts`/`xy`, `fp_line`, `segment`, `via`).
//!
//! Uses a copyable `Cursor<'a>` so any unexpected, deprecated, or malformed token atomically
//! rewinds without mutating the parent parser's position or list count; the parent then parses
//! the record through the general S-expression tape with zero fidelity loss.

use crate::kicad::{
    is_conflict_atom, parse_strict_f64, scan_bare_atom, skip_ws_fast, try_extend, ParseError,
    MAX_DEPTH, MAX_LISTS, PAYLOAD_MASK, REC_FLAG_LOCKED, REC_FLAG_MICRO,
};

#[derive(Clone, Copy)]
enum Child<'a> {
    Close,
    Atom(&'a [u8]),
    List(&'a [u8]),
}

#[derive(Clone, Copy)]
struct Cursor<'a> {
    src: &'a [u8],
    pos: usize,
    lists: usize,
}

impl<'a> Cursor<'a> {
    #[inline]
    fn new(src: &'a [u8], pos: usize, lists: usize) -> Self {
        Self { src, pos, lists }
    }

    #[inline]
    fn skip_ws(&mut self) {
        skip_ws_fast(self.src, &mut self.pos);
    }

    /// Reads a bare or backslash-free quoted atom without allocating.
    #[inline]
    fn read_atom(&mut self) -> Option<&'a [u8]> {
        self.skip_ws();
        let n = self.src.len();
        let i = self.pos;
        if i >= n {
            return None;
        }
        let c = self.src[i];
        if c == b'(' || c == b')' {
            return None;
        }
        if c == b'"' {
            let start = i + 1;
            let mut j = start;
            while j < n {
                let d = self.src[j];
                if d == b'"' {
                    self.pos = j + 1;
                    return Some(&self.src[start..j]);
                }
                if d == b'\\' {
                    return None;
                }
                j += 1;
            }
            return None;
        }
        let j = scan_bare_atom(self.src, i);
        let slice = &self.src[i..j];
        if is_conflict_atom(slice) {
            return None;
        }
        self.pos = j;
        Some(slice)
    }

    #[inline]
    fn read_f64(&mut self) -> Option<f64> {
        self.read_atom().and_then(parse_strict_f64)
    }

    #[inline]
    fn close(&mut self) -> bool {
        self.skip_ws();
        if self.pos < self.src.len() && self.src[self.pos] == b')' {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    /// Advances to the next sublist `(<head> ...)` (`Some(Some(head))`) or closing `)` (`Some(None)`).
    #[inline]
    fn next_sublist(&mut self) -> Option<Option<&'a [u8]>> {
        self.skip_ws();
        let b = *self.src.get(self.pos)?;
        if b == b')' {
            self.pos += 1;
            return Some(None);
        }
        if b != b'(' {
            return None;
        }
        self.lists += 1;
        if self.lists > MAX_LISTS {
            return None;
        }
        self.pos += 1;
        Some(Some(self.read_atom()?))
    }

    /// Advances to the next child inside a list: closing `)`, bare/quoted atom, or sublist `(<head> ...)`.
    #[inline]
    fn next_child(&mut self) -> Option<Child<'a>> {
        self.skip_ws();
        let b = *self.src.get(self.pos)?;
        if b == b')' {
            self.pos += 1;
            return Some(Child::Close);
        }
        if b == b'(' {
            self.lists += 1;
            if self.lists > MAX_LISTS {
                return None;
            }
            self.pos += 1;
            return Some(Child::List(self.read_atom()?));
        }
        Some(Child::Atom(self.read_atom()?))
    }

    #[inline]
    fn read_atom_list(&mut self) -> Option<&'a [u8]> {
        let a = self.read_atom()?;
        self.close().then_some(a)
    }

    #[inline]
    fn read_f64_list(&mut self) -> Option<f64> {
        let v = self.read_f64()?;
        self.close().then_some(v)
    }

    #[inline]
    fn read_nonneg_f64_list(&mut self, slot: &mut Option<f64>) -> Option<()> {
        if slot.is_some() {
            return None;
        }
        let v = self.read_f64_list()?;
        if !(v >= 0.0) {
            return None;
        }
        *slot = Some(v);
        Some(())
    }

    #[inline]
    fn read_pair_f64(&mut self) -> Option<(f64, f64)> {
        let x = self.read_f64()?;
        let y = self.read_f64()?;
        self.close().then_some((x, y))
    }

    fn skip_atom_list(&mut self) -> Option<()> {
        loop {
            if self.close() {
                return Some(());
            }
            self.read_atom()?;
        }
    }
}

/// Shared metadata sublists (`net`, `uuid`, `tstamp`, `locked`) for fast `segment` and `via`.
#[derive(Default)]
struct BoardRecordMeta<'a> {
    has_net: bool,
    net: (Option<&'a [u8]>, Option<&'a [u8]>),
    uuid: Option<&'a [u8]>,
    locked: bool,
    has_locked_list: bool,
}

impl<'a> BoardRecordMeta<'a> {
    /// Parses a shared metadata sublist. Returns `Some(true)` if consumed, `Some(false)` if not
    /// a metadata head, or `None` if malformed/duplicated (triggering atomic rewind).
    fn parse_sublist(&mut self, c: &mut Cursor<'a>, head: &[u8]) -> Option<bool> {
        match head {
            b"net" => {
                if self.has_net {
                    return None;
                }
                self.has_net = true;
                let a = c.read_atom()?;
                self.net.0 = Some(a);
                if c.close() {
                    return Some(true);
                }
                let b = c.read_atom()?;
                if !c.close() {
                    return None;
                }
                self.net.1 = Some(b);
                Some(true)
            }
            b"uuid" | b"tstamp" => {
                if self.uuid.is_some() {
                    return None;
                }
                self.uuid = Some(c.read_atom_list()?);
                Some(true)
            }
            b"locked" => {
                if self.has_locked_list {
                    return None;
                }
                self.has_locked_list = true;
                if c.close() {
                    self.locked = true;
                    return Some(true);
                }
                let v = c.read_atom_list()?;
                if v == b"yes" {
                    self.locked = true;
                    Some(true)
                } else if v == b"no" {
                    Some(true)
                } else {
                    None
                }
            }
            _ => Some(false),
        }
    }

    #[inline]
    fn flags(&self, extra: u32) -> u32 {
        extra | if self.locked { REC_FLAG_LOCKED } else { 0 }
    }
}

fn read_stroke_list(c: &mut Cursor<'_>, has_stroke: &mut bool, stroke_width: &mut Option<f64>) -> Option<()> {
    if *has_stroke {
        return None;
    }
    *has_stroke = true;
    while let Some(sh) = c.next_sublist()? {
        match sh {
            b"width" => {
                if stroke_width.is_some() {
                    return None;
                }
                *stroke_width = Some(c.read_f64_list()?);
            }
            b"type" => {
                let t_tok = c.read_atom_list()?;
                if t_tok != b"solid" && t_tok != b"default" {
                    return None;
                }
            }
            b"color" => c.skip_atom_list()?,
            _ => return None,
        }
    }
    Some(())
}

#[inline]
pub(crate) fn is_kicad_copper_layer(s: &[u8]) -> bool {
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
pub(crate) fn is_known_fp_layer(s: &[u8]) -> bool {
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

/// Fast-path `(pts (xy x y) ...)` extractor. Atomically restores `pts_f64` on bail-out.
pub(crate) fn try_fast_pts(
    src: &[u8],
    after_head: usize,
    pos: &mut usize,
    depth: usize,
    lists: &mut usize,
    pts_f64: &mut Vec<f64>,
) -> Result<Option<(u32, u32)>, ParseError> {
    if depth + 2 > MAX_DEPTH || *lists + 1 > MAX_LISTS {
        return Ok(None);
    }
    let saved_f64 = pts_f64.len();
    let Ok(f64_off) = u32::try_from(saved_f64) else {
        return Ok(None);
    };
    let mut c = Cursor::new(src, after_head, *lists + 1);
    let mut count = 0u32;
    let parsed = (|| -> Result<Option<u32>, ParseError> {
        loop {
            let Some(next) = c.next_sublist() else { return Ok(None); };
            let Some(head) = next else { break; };
            if head != b"xy" {
                return Ok(None);
            }
            let Some((x, y)) = c.read_pair_f64() else { return Ok(None); };
            try_extend(pts_f64, &[x, y])?;
            count += 1;
            if count > PAYLOAD_MASK {
                return Ok(None);
            }
        }
        if count == 0 {
            return Ok(None);
        }
        Ok(Some(count))
    })()?;
    match parsed {
        Some(n) => {
            *pos = c.pos;
            *lists = c.lists;
            Ok(Some((n, f64_off)))
        }
        None => {
            pts_f64.truncate(saved_f64);
            Ok(None)
        }
    }
}

pub(crate) struct FastFpLine<'a> {
    pub x1: f64,
    pub y1: f64,
    pub x2: f64,
    pub y2: f64,
    pub width: f64,
    pub layer: &'a [u8],
}

/// Fast-path `(fp_line (start x1 y1) (end x2 y2) (stroke (width w) (type solid|default)) (layer L) ...)`
/// extractor for standard unlocked, solid/default, non-Edge.Cuts footprint lines.
pub(crate) fn try_fast_fp_line<'a>(
    src: &'a [u8],
    after_head: usize,
    pos: &mut usize,
    depth: usize,
    lists: &mut usize,
) -> Option<FastFpLine<'a>> {
    if depth + 3 > MAX_DEPTH || *lists + 1 > MAX_LISTS {
        return None;
    }
    let mut c = Cursor::new(src, after_head, *lists + 1);
    let (mut start, mut end, mut layer) = (None, None, None);
    let (mut stroke_width, mut plain_width, mut has_stroke) = (None, None, false);

    while let Some(head) = c.next_sublist()? {
        match head {
            b"start" => { if start.is_some() { return None; } start = Some(c.read_pair_f64()?); }
            b"end" => { if end.is_some() { return None; } end = Some(c.read_pair_f64()?); }
            b"layer" => { if layer.is_some() { return None; } layer = Some(c.read_atom_list()?); }
            b"width" => { if plain_width.is_some() { return None; } plain_width = Some(c.read_f64_list()?); }
            b"stroke" => read_stroke_list(&mut c, &mut has_stroke, &mut stroke_width)?,
            b"uuid" | b"tstamp" => { c.read_atom_list()?; }
            b"locked" => {
                if c.read_atom_list()? != b"no" {
                    return None;
                }
            }
            _ => return None,
        }
    }
    let ((x1, y1), (x2, y2), layer) = (start?, end?, layer?);
    if !is_known_fp_layer(layer) {
        return None;
    }
    // Match KR.strokeWidth(k) = num(val(k, "width") ?? val(one(k, "stroke"), "width"), 0).
    let width = plain_width.or(stroke_width).unwrap_or(0.0);
    *pos = c.pos;
    *lists = c.lists;
    Some(FastFpLine { x1, y1, x2, y2, width, layer })
}

pub(crate) struct FastSegment<'a> {
    pub x1: f64,
    pub y1: f64,
    pub x2: f64,
    pub y2: f64,
    pub width: f64,
    pub layer: &'a [u8],
    pub net_a: Option<&'a [u8]>,
    pub net_b: Option<&'a [u8]>,
    pub uuid: Option<&'a [u8]>,
    pub flags: u32,
}

/// Fast-path top-level `(segment ...)` extractor for standard copper tracks.
pub(crate) fn try_fast_segment<'a>(
    src: &'a [u8],
    after_head: usize,
    pos: &mut usize,
    depth: usize,
    lists: &mut usize,
) -> Option<FastSegment<'a>> {
    if depth + 2 > MAX_DEPTH || *lists + 1 > MAX_LISTS {
        return None;
    }
    let mut c = Cursor::new(src, after_head, *lists + 1);
    let (mut start, mut end, mut width, mut layer) = (None, None, None, None);
    let mut meta = BoardRecordMeta::default();

    loop {
        match c.next_child()? {
            Child::Close => break,
            Child::Atom(b"locked") => meta.locked = true,
            Child::Atom(_) => return None,
            Child::List(head) => match head {
                b"start" => { if start.is_some() { return None; } start = Some(c.read_pair_f64()?); }
                b"end" => { if end.is_some() { return None; } end = Some(c.read_pair_f64()?); }
                b"width" => c.read_nonneg_f64_list(&mut width)?,
                b"layer" => { if layer.is_some() { return None; } layer = Some(c.read_atom_list()?); }
                b"status" => { c.read_atom_list()?; }
                _ => if !meta.parse_sublist(&mut c, head)? { return None; },
            },
        }
    }
    let ((x1, y1), (x2, y2), layer) = (start?, end?, layer?);
    if !is_kicad_copper_layer(layer) {
        return None;
    }
    *pos = c.pos;
    *lists = c.lists;
    Some(FastSegment {
        x1, y1, x2, y2,
        width: width.unwrap_or(0.25),
        layer,
        net_a: meta.net.0,
        net_b: meta.net.1,
        uuid: meta.uuid,
        flags: meta.flags(0),
    })
}

pub(crate) struct FastVia<'a> {
    pub x: f64,
    pub y: f64,
    pub size: f64,
    pub drill: f64,
    pub layer_a: Option<&'a [u8]>,
    pub layer_b: Option<&'a [u8]>,
    pub net_a: Option<&'a [u8]>,
    pub net_b: Option<&'a [u8]>,
    pub uuid: Option<&'a [u8]>,
    pub flags: u32,
}

/// Fast-path top-level `(via ...)` extractor for standard vias without padstack/backdrill/protection overrides.
pub(crate) fn try_fast_via<'a>(
    src: &'a [u8],
    after_head: usize,
    pos: &mut usize,
    depth: usize,
    lists: &mut usize,
) -> Option<FastVia<'a>> {
    if depth + 2 > MAX_DEPTH || *lists + 1 > MAX_LISTS {
        return None;
    }
    let mut c = Cursor::new(src, after_head, *lists + 1);
    let (mut at, mut size, mut drill, mut layers, mut micro) = (None, None, None, None, false);
    let mut meta = BoardRecordMeta::default();

    loop {
        match c.next_child()? {
            Child::Close => break,
            Child::Atom(b"blind") => {}
            Child::Atom(b"micro") => micro = true,
            Child::Atom(b"locked") => meta.locked = true,
            Child::Atom(_) => return None,
            Child::List(head) => match head {
                b"at" => { if at.is_some() { return None; } at = Some(c.read_pair_f64()?); }
                b"size" => c.read_nonneg_f64_list(&mut size)?,
                b"drill" => c.read_nonneg_f64_list(&mut drill)?,
                b"layers" => {
                    if layers.is_some() {
                        return None;
                    }
                    let la = c.read_atom()?;
                    let lb = c.read_atom()?;
                    if !c.close() {
                        return None;
                    }
                    layers = Some((la, lb));
                }
                b"status" => { c.read_atom_list()?; }
                _ => if !meta.parse_sublist(&mut c, head)? { return None; },
            },
        }
    }
    let (x, y) = at?;
    let (layer_a, layer_b) = match layers {
        Some((a, b)) => (Some(a), Some(b)),
        None => (None, None),
    };
    *pos = c.pos;
    *lists = c.lists;
    Some(FastVia {
        x, y,
        size: size.unwrap_or(0.6),
        drill: drill.unwrap_or(0.3),
        layer_a,
        layer_b,
        net_a: meta.net.0,
        net_b: meta.net.1,
        uuid: meta.uuid,
        flags: meta.flags(if micro { REC_FLAG_MICRO } else { 0 }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kicad::{
        parse, FLAG_FAST_PCB, FLAG_FAST_PTS, SEG_U32_STRIDE,
    };

    #[test]
    fn fast_paths_extract_and_fallback_cleanly() {
        let pcb = br#"(kicad_pcb (version 20240108)
          (footprint "R_0603" (layer "F.Cu") (at 10 20)
            (fp_line (start -1 -0.5) (end 1 -0.5) (stroke (width 0.12) (type solid) (color 0 0 0 0)) (layer "F.SilkS") (uuid "11111111-1111-4000-8000-000000000001"))
            (fp_line (start 1 -0.5) (end 1 0.5) (stroke (width 0.12) (type default)) (layer "F.SilkS"))
            (fp_line (start 1 0.5) (end -1 0.5) (stroke (width 0.12) (type dash)) (layer "F.SilkS"))
            (fp_line (start -1 0.5) (end -1 -0.5) (width 0.12) (layer "Edge.Cuts"))
            (fp_line (start 0 0) (end 1 1) (width 0.12) (layer "F.SilkS") locked)
          )
          (segment (start 0 0) (end 10 0) (width 0.25) (layer "F.Cu") (net 1) (uuid "22222222-2222-4000-8000-000000000001"))
          (segment (start 10 0) (end 20 0) (width 0.25) (layer "B.Cu") (net 1) locked)
          (segment (start 0 0) (end 1 0) (width 0.25) (layers "F.Cu" "F.Mask") (net 1))
          (via (at 5 5) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1) (uuid "33333333-3333-4000-8000-000000000001"))
          (via (at 6 6) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1) (tenting (front no)))
          (zone (net 1) (net_name "GND") (layer "F.Cu")
            (polygon (pts (xy 0 0) (xy 10 0) (xy 10 10) (xy 0 10)))
            (filled_polygon (layer "F.Cu") (pts (xy 1 1) (xy 9 1) (xy 9 9)))
            (polygon (pts (xy 0 0) (arc (start 1 0) (mid 2 1) (end 3 0))))
          )
        )"#;
        let out = parse(pcb, FLAG_FAST_PTS | FLAG_FAST_PCB).unwrap();
        assert_eq!(out.tape[2], 2);
        assert_eq!(out.fp_lines_f64, vec![-1.0, -0.5, 1.0, -0.5, 0.12, 1.0, -0.5, 1.0, 0.5, 0.12]);
        assert_eq!(out.tape[3], 2);
        assert_eq!(out.segs_u32[0], 3);
        assert_eq!(out.segs_u32[5], 0);
        assert_eq!(out.segs_u32[SEG_U32_STRIDE], 4);
        assert_eq!(out.segs_u32[SEG_U32_STRIDE + 5], REC_FLAG_LOCKED);
        assert_eq!(out.tape[4], 1);
        assert_eq!(out.vias_u32[0], 6);
        assert_eq!(out.tape[5], 14);
        assert_eq!(out.pts_f64.len(), 14);
        // Malformed nameless footprint: fp[1] is the fp_line list itself, so fast fp_line must NOT fire.
        let nameless = b"(kicad_pcb (footprint (fp_line (start 0 0) (end 1 1) (width 0.12) (layer \"F.SilkS\"))))";
        let out_nl = parse(nameless, FLAG_FAST_PTS | FLAG_FAST_PCB).unwrap();
        assert_eq!(out_nl.tape[2], 0);
        assert!(out_nl.fp_lines_u32.is_empty());
        // Plain (width ...) takes precedence over (stroke (width ...)), matching KR.strokeWidth.
        let both_w = b"(kicad_pcb (footprint \"W\" (fp_line (start 0 0) (end 1 1) (width 0.12) (stroke (width 0.25) (type solid)) (layer \"F.SilkS\"))))";
        let out_w = parse(both_w, FLAG_FAST_PTS | FLAG_FAST_PCB).unwrap();
        assert_eq!(out_w.tape[2], 1);
        assert_eq!(out_w.fp_lines_f64[4], 0.12);
        // Empty (pts) stays on general tape (pts_f64 empty); mixed empty + non-empty only extracts non-empty.
        let empty_pts = b"(kicad_pcb (gr_poly (pts) (layer \"F.SilkS\")))";
        let out_ep = parse(empty_pts, FLAG_FAST_PTS | FLAG_FAST_PCB).unwrap();
        assert_eq!(out_ep.tape[5], 0);
        assert!(out_ep.pts_f64.is_empty());
        let mixed_pts = b"(kicad_pcb (gr_poly (pts) (layer \"F.SilkS\")) (gr_poly (pts (xy 1 2) (xy 3 4)) (layer \"F.SilkS\")))";
        let out_mp = parse(mixed_pts, FLAG_FAST_PTS | FLAG_FAST_PCB).unwrap();
        assert_eq!(out_mp.tape[5], 4);
        assert_eq!(out_mp.pts_f64, vec![1.0, 2.0, 3.0, 4.0]);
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
