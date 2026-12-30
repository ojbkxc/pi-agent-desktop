//! Original LSP 3.17 position conversion and bounded transactional text edits.
//! https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/
//! Local strict policy: refuse out-of-line offsets instead of silently clamping;
//! CRLF is one line break, LF and lone CR also delimit lines. No offsets inside a break.
//! No files, processes, provider, workspace authorization or actual edit dispatch.
use crate::documents::{PositionEncoding, MAX_TEXT_BYTES};

pub const MAX_CONTENT_CHANGES: usize = 64;
pub const MAX_BATCH_POSITIONS: usize = 4096;
const MAX_UINTEGER: u32 = i32::MAX as u32;
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Position {
    pub line: u32,
    pub character: u32,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Range {
    pub start: Position,
    pub end: Position,
}
/// Whole text replacement has no range or range_length. Deprecated range_length,
/// if supplied for an incremental change, must exactly match the removed span in
/// the selected encoding (local consistency policy; never used to move the range).
pub struct Change {
    pub range: Option<Range>,
    pub range_length: Option<u32>,
    pub text: String,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EditError {
    TooLarge,
    TooManyChanges,
    TooManyPositions,
    EmptyChanges,
    InvalidPosition,
    LineOutside,
    CharacterOutside,
    SplitScalar,
    ReversedRange,
    RangeLengthMismatch,
    MissingRange,
}

fn line_end(bytes: &[u8], start: usize) -> usize {
    start
        + bytes[start..]
            .iter()
            .position(|b| matches!(*b, b'\r' | b'\n'))
            .unwrap_or(bytes.len() - start)
}
fn next_line(bytes: &[u8], end: usize) -> Option<usize> {
    if end == bytes.len() {
        return None;
    }
    let mut start = end + 1;
    if bytes[end] == b'\r' && bytes.get(start) == Some(&b'\n') {
        start += 1;
    }
    Some(start)
}
fn line_bounds(text: &str, target: u32) -> Result<(usize, usize), EditError> {
    let bytes = text.as_bytes();
    let mut start = 0usize;
    let mut line = 0u32;
    loop {
        let end = line_end(bytes, start);
        if line == target {
            return Ok((start, end));
        }
        start = next_line(bytes, end).ok_or(EditError::LineOutside)?;
        line += 1;
    }
}
/// Convert a position to an exact UTF-8 byte boundary in bounded in-memory text.
/// End-of-line/empty final line positions are valid, but never the middle of CRLF.
pub fn byte_offset(
    text: &str,
    position: Position,
    encoding: PositionEncoding,
) -> Result<usize, EditError> {
    if text.len() > MAX_TEXT_BYTES {
        return Err(EditError::TooLarge);
    }
    if position.line > MAX_UINTEGER || position.character > MAX_UINTEGER {
        return Err(EditError::InvalidPosition);
    }
    let (start, end) = line_bounds(text, position.line)?;
    let line = &text[start..end];
    let target = position.character as usize;
    if encoding == PositionEncoding::Utf8 {
        if target > line.len() {
            return Err(EditError::CharacterOutside);
        }
        if !line.is_char_boundary(target) {
            return Err(EditError::SplitScalar);
        }
        return Ok(start + target);
    }
    let mut units = 0usize;
    for (offset, ch) in line.char_indices() {
        if units == target {
            return Ok(start + offset);
        }
        let width = if encoding == PositionEncoding::Utf16 {
            ch.len_utf16()
        } else {
            1
        };
        units += width;
        if target < units {
            return Err(EditError::SplitScalar);
        }
    }
    if target == units {
        Ok(end)
    } else {
        Err(EditError::CharacterOutside)
    }
}
/// Validate bounded positions against one source and encoding, scanning each
/// needed line once. O(source bytes + positions log positions).
pub fn validate_positions(
    text: &str,
    positions: &[Position],
    encoding: PositionEncoding,
) -> Result<(), EditError> {
    if text.len() > MAX_TEXT_BYTES {
        return Err(EditError::TooLarge);
    }
    if positions.len() > MAX_BATCH_POSITIONS {
        return Err(EditError::TooManyPositions);
    }
    if positions
        .iter()
        .any(|p| p.line > MAX_UINTEGER || p.character > MAX_UINTEGER)
    {
        return Err(EditError::InvalidPosition);
    }
    if positions.is_empty() {
        return Ok(());
    }
    let mut sorted = positions.to_vec();
    sorted.sort_unstable_by_key(|p| (p.line, p.character));
    sorted.dedup();
    let bytes = text.as_bytes();
    let mut start = 0usize;
    let mut end = line_end(bytes, start);
    let mut number = 0u32;
    let mut index = 0usize;
    while index < sorted.len() {
        let target_line = sorted[index].line;
        while number < target_line {
            start = next_line(bytes, end).ok_or(EditError::LineOutside)?;
            end = line_end(bytes, start);
            number += 1;
        }
        let line = &text[start..end];
        let group_end = index + sorted[index..].partition_point(|p| p.line == target_line);
        if encoding == PositionEncoding::Utf8 {
            for p in &sorted[index..group_end] {
                let target = p.character as usize;
                if target > line.len() {
                    return Err(EditError::CharacterOutside);
                }
                if !line.is_char_boundary(target) {
                    return Err(EditError::SplitScalar);
                }
            }
        } else {
            let mut units = 0usize;
            let mut chars = line.chars();
            for p in &sorted[index..group_end] {
                let target = p.character as usize;
                while units < target {
                    let ch = chars.next().ok_or(EditError::CharacterOutside)?;
                    units += if encoding == PositionEncoding::Utf16 {
                        ch.len_utf16()
                    } else {
                        1
                    };
                    if units > target {
                        return Err(EditError::SplitScalar);
                    }
                }
            }
        }
        index = group_end;
    }
    Ok(())
}
fn span_units(text: &str, encoding: PositionEncoding) -> usize {
    match encoding {
        PositionEncoding::Utf8 => text.len(),
        PositionEncoding::Utf16 => text.encode_utf16().count(),
        PositionEncoding::Utf32 => text.chars().count(),
    }
}
/// Apply changes sequentially to a private temporary copy. Returns new text only
/// if every boundary, optional length and intermediate size is valid. Original
/// text is borrowed/unchanged; callers decide whether to commit a new revision.
pub fn apply_changes(
    original: &str,
    changes: &[Change],
    encoding: PositionEncoding,
) -> Result<String, EditError> {
    if original.len() > MAX_TEXT_BYTES {
        return Err(EditError::TooLarge);
    }
    if changes.is_empty() {
        return Err(EditError::EmptyChanges);
    }
    if changes.len() > MAX_CONTENT_CHANGES {
        return Err(EditError::TooManyChanges);
    }
    let mut text = original.to_owned();
    for change in changes {
        if change.text.len() > MAX_TEXT_BYTES {
            return Err(EditError::TooLarge);
        }
        if let Some(range) = change.range {
            let start = byte_offset(&text, range.start, encoding)?;
            let end = byte_offset(&text, range.end, encoding)?;
            if end < start {
                return Err(EditError::ReversedRange);
            }
            if let Some(length) = change.range_length {
                if span_units(&text[start..end], encoding) != length as usize {
                    return Err(EditError::RangeLengthMismatch);
                }
            }
            let next_len = text
                .len()
                .checked_sub(end - start)
                .and_then(|n| n.checked_add(change.text.len()))
                .ok_or(EditError::TooLarge)?;
            if next_len > MAX_TEXT_BYTES {
                return Err(EditError::TooLarge);
            }
            text.replace_range(start..end, &change.text);
        } else {
            if change.range_length.is_some() {
                return Err(EditError::MissingRange);
            }
            text.clone_from(&change.text);
        }
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use PositionEncoding::{Utf16, Utf32, Utf8};
    fn p(line: u32, character: u32) -> Position {
        Position { line, character }
    }
    fn change(start: Position, end: Position, text: &str, length: Option<u32>) -> Change {
        Change {
            range: Some(Range { start, end }),
            range_length: length,
            text: text.into(),
        }
    }
    fn full(text: &str) -> Change {
        Change {
            range: None,
            range_length: None,
            text: text.into(),
        }
    }
    #[test]
    fn exact_unicode_boundaries_all_encodings() {
        let text = "Aé😀中\r\nB\n\rC\r";
        for (encoding, positions) in [
            (Utf8, [0, 1, 3, 7, 10]),
            (Utf16, [0, 1, 2, 4, 5]),
            (Utf32, [0, 1, 2, 3, 4]),
        ] {
            for (character, offset) in positions.into_iter().zip([0, 1, 3, 7, 10]) {
                assert_eq!(byte_offset(text, p(0, character), encoding), Ok(offset));
            }
        }
        assert_eq!(
            byte_offset(text, p(0, 2), Utf8),
            Err(EditError::SplitScalar)
        );
        assert_eq!(
            byte_offset(text, p(0, 4), Utf8),
            Err(EditError::SplitScalar)
        );
        assert_eq!(
            byte_offset(text, p(0, 3), Utf16),
            Err(EditError::SplitScalar)
        );
        assert_eq!(
            byte_offset(text, p(0, 5), Utf32),
            Err(EditError::CharacterOutside)
        );
        assert_eq!(
            byte_offset(text, p(u32::MAX, 0), Utf16),
            Err(EditError::InvalidPosition)
        );
    }
    #[test]
    fn line_breaks_empty_lines_and_strict_outside() {
        let text = "Aé😀中\r\nB\n\rC\r";
        for encoding in [Utf8, Utf16, Utf32] {
            assert_eq!(byte_offset(text, p(1, 0), encoding), Ok(12));
            assert_eq!(byte_offset(text, p(1, 1), encoding), Ok(13));
            assert_eq!(byte_offset(text, p(2, 0), encoding), Ok(14));
            assert_eq!(byte_offset(text, p(3, 0), encoding), Ok(15));
            assert_eq!(byte_offset(text, p(3, 1), encoding), Ok(16));
            assert_eq!(byte_offset(text, p(4, 0), encoding), Ok(17));
            assert_eq!(
                byte_offset(text, p(4, 1), encoding),
                Err(EditError::CharacterOutside)
            );
            assert_eq!(
                byte_offset(text, p(5, 0), encoding),
                Err(EditError::LineOutside)
            );
            assert_eq!(byte_offset("", p(0, 0), encoding), Ok(0));
            assert_eq!(
                byte_offset("", p(1, 0), encoding),
                Err(EditError::LineOutside)
            );
        }
        assert_eq!(
            byte_offset("x\r\ny", p(0, 2), Utf8),
            Err(EditError::CharacterOutside)
        );
        assert_eq!(byte_offset("x\r\ny", p(1, 0), Utf8), Ok(3));
    }
    #[test]
    fn sequential_ranges_use_updated_text_and_whole_line_breaks() {
        let original = "a😀b\r\nc";
        let edits = [
            change(p(0, 1), p(0, 3), "界", Some(2)),
            change(p(0, 2), p(0, 3), "X", Some(1)),
            change(p(0, 3), p(1, 1), "\n尾", Some(3)),
        ];
        assert_eq!(
            apply_changes(original, &edits, Utf16),
            Ok("a界X\n尾".into())
        );
        assert_eq!(original, "a😀b\r\nc");
        assert_eq!(
            apply_changes("x\r\ny", &[change(p(0, 1), p(1, 0), "\n", Some(2))], Utf8),
            Ok("x\ny".into())
        );
        assert_eq!(
            apply_changes(
                "a",
                &[full("é😀"), change(p(0, 1), p(0, 2), "z", Some(1))],
                Utf32
            ),
            Ok("éz".into())
        );
    }
    #[test]
    fn invalid_ranges_and_length_mismatch_refused() {
        let text = "a😀b";
        assert_eq!(
            apply_changes(text, &[change(p(0, 2), p(0, 3), "x", None)], Utf16),
            Err(EditError::SplitScalar)
        );
        assert_eq!(
            apply_changes(text, &[change(p(0, 3), p(0, 1), "x", None)], Utf16),
            Err(EditError::ReversedRange)
        );
        assert_eq!(
            apply_changes(text, &[change(p(0, 1), p(0, 3), "x", Some(1))], Utf16),
            Err(EditError::RangeLengthMismatch)
        );
        let edits = [
            change(p(0, 1), p(0, 3), "Q", None),
            change(p(0, 2), p(9, 0), "x", None),
        ];
        assert_eq!(
            apply_changes(text, &edits, Utf16),
            Err(EditError::LineOutside)
        );
        assert_eq!(text, "a😀b");
        let bad = Change {
            range: None,
            range_length: Some(0),
            text: "x".into(),
        };
        assert_eq!(
            apply_changes(text, &[bad], Utf16),
            Err(EditError::MissingRange)
        );
    }
    #[test]
    fn every_intermediate_size_is_bounded() {
        let original = "x".repeat(MAX_TEXT_BYTES);
        let end = MAX_TEXT_BYTES as u32;
        let edits = [change(p(0, end), p(0, end), "x", None), full("small")];
        assert_eq!(
            apply_changes(&original, &edits, Utf8),
            Err(EditError::TooLarge)
        );
        assert_eq!(
            apply_changes("x", &[full(&"x".repeat(MAX_TEXT_BYTES + 1))], Utf8),
            Err(EditError::TooLarge)
        );
        assert_eq!(
            apply_changes(
                &original,
                &[change(p(0, end - 1), p(0, end), "y", Some(1))],
                Utf8
            )
            .unwrap()
            .len(),
            MAX_TEXT_BYTES
        );
    }
    #[test]
    fn bounded_change_count() {
        assert_eq!(apply_changes("x", &[], Utf16), Err(EditError::EmptyChanges));
        let mut edits: Vec<_> = (0..MAX_CONTENT_CHANGES).map(|_| full("x")).collect();
        assert_eq!(apply_changes("y", &edits, Utf16), Ok("x".into()));
        edits.push(full("x"));
        assert_eq!(
            apply_changes("y", &edits, Utf16),
            Err(EditError::TooManyChanges)
        );
    }

    #[test]
    fn batched_boundaries_match_single_position_without_repeated_scans() {
        let text = "Aé😀中\r\nB\n\rC\r";
        for encoding in [Utf8, Utf16, Utf32] {
            let valid: Vec<_> = (0..=4)
                .flat_map(|line| (0..=10).map(move |character| p(line, character)))
                .filter(|position| byte_offset(text, *position, encoding).is_ok())
                .collect();
            let mut unsorted = valid.clone();
            unsorted.reverse();
            unsorted.extend(valid);
            assert_eq!(validate_positions(text, &unsorted, encoding), Ok(()));
            for line in 0..=5 {
                for character in 0..=10 {
                    let position = p(line, character);
                    assert_eq!(
                        validate_positions(text, &[position], encoding),
                        byte_offset(text, position, encoding).map(|_| ())
                    );
                }
            }
        }
        assert_eq!(
            validate_positions(text, &[p(1, 0), p(0, 3)], Utf16),
            Err(EditError::SplitScalar)
        );
        assert_eq!(
            validate_positions(text, &[p(0, 0), p(5, 0)], Utf8),
            Err(EditError::LineOutside)
        );
        assert_eq!(
            validate_positions(text, &vec![p(0, 0); MAX_BATCH_POSITIONS + 1], Utf8),
            Err(EditError::TooManyPositions)
        );
        let long = "😀".repeat(MAX_TEXT_BYTES / 4);
        let points: Vec<_> = (0..MAX_BATCH_POSITIONS)
            .rev()
            .map(|index| p(0, (index as u32) * 2))
            .collect();
        assert_eq!(validate_positions(&long, &points, Utf16), Ok(()));
    }
}
