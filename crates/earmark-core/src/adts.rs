//! Reading the length of a raw AAC (ADTS) file. While recording, the app also writes the
//! sound to a `.aac` file frame by frame, so if the phone stops the app mid-recording the
//! audio up to that moment can still be played; this works out how long it is.

const RATES: [u32; 13] = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

/// (duration in ms, sample rate, bytes of whole frames). A torn last frame is not counted.
pub fn aac_duration_ms(data: &[u8]) -> (u64, u32, usize) {
    let mut i = 0usize;
    let mut frames = 0u64;
    let mut rate = 0u32;
    while i + 7 <= data.len() {
        if data[i] != 0xFF || data[i + 1] & 0xF0 != 0xF0 {
            break;
        }
        let rate_index = ((data[i + 2] >> 2) & 0x0F) as usize;
        let len = (((data[i + 3] & 0x03) as usize) << 11) | ((data[i + 4] as usize) << 3) | ((data[i + 5] as usize) >> 5);
        let blocks = (data[i + 6] & 0x03) as u64 + 1;
        if len < 7 || i + len > data.len() || rate_index >= RATES.len() {
            break;
        }
        rate = RATES[rate_index];
        frames += blocks;
        i += len;
    }
    let ms = if rate == 0 { 0 } else { frames * 1024 * 1000 / rate as u64 };
    (ms, rate, i)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(rate_index: u8, payload: usize) -> Vec<u8> {
        let len = payload + 7;
        let mut f = vec![
            0xFF,
            0xF1,
            (1 << 6) | (rate_index << 2),
            (1 << 6) | ((len >> 11) as u8 & 0x03),
            ((len >> 3) & 0xFF) as u8,
            (((len & 7) << 5) as u8) | 0x1F,
            0xFC,
        ];
        f.extend(std::iter::repeat(0x21).take(payload));
        f
    }

    #[test]
    fn counts_frames() {
        // 48 kHz (index 3): 1024 samples per frame.
        let mut d = vec![];
        for _ in 0..375 {
            d.extend(frame(3, 100));
        }
        let (ms, rate, used) = aac_duration_ms(&d);
        assert_eq!(rate, 48000);
        assert_eq!(ms, 8000);
        assert_eq!(used, d.len());
        // A torn final frame is ignored.
        let whole = d.len();
        d.extend(&frame(3, 100)[..50]);
        assert_eq!(aac_duration_ms(&d).2, whole);
        assert_eq!(aac_duration_ms(&[]).0, 0);
    }
}
