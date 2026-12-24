//! Waveforms: the `.wave` loudness file the recorder writes, squeezed into a number of bars.

/// Milliseconds of sound per byte in a `.wave` file.
pub const WAVE_MS: u32 = 50;

/// `n` bars (0–255) from the loudness bytes: each bar is the loudest moment in its slice,
/// so short words still show.
pub fn bars(wave: &[u8], n: usize) -> Vec<u8> {
    if n == 0 {
        return vec![];
    }
    if wave.is_empty() {
        return vec![0; n];
    }
    (0..n)
        .map(|i| {
            let a = i * wave.len() / n;
            let b = ((i + 1) * wave.len() / n).max(a + 1).min(wave.len());
            wave[a.min(wave.len() - 1)..b].iter().copied().max().unwrap_or(0)
        })
        .collect()
}

/// The part of a waveform between two times (for a trimmed copy).
pub fn slice(wave: &[u8], start_ms: u64, end_ms: u64) -> Vec<u8> {
    let a = (start_ms / WAVE_MS as u64) as usize;
    let b = ((end_ms / WAVE_MS as u64) as usize).min(wave.len());
    if a >= b {
        vec![]
    } else {
        wave[a..b].to_vec()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bars_take_the_peak() {
        let w = [0, 10, 200, 0, 5, 5, 90, 0];
        assert_eq!(bars(&w, 4), vec![10, 200, 5, 90]);
        assert_eq!(bars(&w, 2), vec![200, 90]);
        assert_eq!(bars(&w, 1), vec![200]);
        // More bars than samples: samples repeat.
        assert_eq!(bars(&[7, 9], 4), vec![7, 7, 9, 9]);
        assert_eq!(bars(&[], 3), vec![0, 0, 0]);
    }

    #[test]
    fn slices() {
        let w: Vec<u8> = (0..100).collect();
        assert_eq!(slice(&w, 1000, 1500), (20..30).collect::<Vec<u8>>());
        assert_eq!(slice(&w, 4900, 99_999), vec![98, 99]);
        assert!(slice(&w, 5000, 4000).is_empty());
    }
}
