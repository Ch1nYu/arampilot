//! The alert sound (ready check accepted, surrender reminder), played by the
//! backend so it never depends on the webview.
//!
//! It used to be a Web Audio beep in the page, which stayed silent whenever the
//! window had been closed to the tray (the webview is destroyed then) and right
//! after it was reopened without a click (autoplay keeps the AudioContext
//! suspended). The tone is the same two-note beep, rendered once into a WAV.

use std::sync::LazyLock;

const SAMPLE_RATE: u32 = 22_050;

/// `(frequency Hz, start s, end s, start gain)`: the page's old Web Audio beep.
/// Each note decays exponentially to 0.001 by its end, like
/// `exponentialRampToValueAtTime(0.001, end)`.
const NOTES: [(f64, f64, f64, f64); 2] = [(880.0, 0.0, 0.18, 0.2), (1320.0, 0.2, 0.52, 0.25)];

/// 16-bit mono PCM WAV of the alert beep.
pub fn alert_wav() -> Vec<u8> {
    let end = NOTES.iter().map(|n| n.2).fold(0.0, f64::max);
    let frames = (end * SAMPLE_RATE as f64).ceil() as usize;
    let mut pcm = Vec::with_capacity(frames * 2);
    for i in 0..frames {
        let t = i as f64 / SAMPLE_RATE as f64;
        let mut sample = 0.0;
        for &(freq, start, stop, gain) in &NOTES {
            if t >= start && t < stop {
                let progress = (t - start) / (stop - start);
                let envelope = gain * (0.001 / gain).powf(progress);
                sample += envelope * (std::f64::consts::TAU * freq * (t - start)).sin();
            }
        }
        let value = (sample.clamp(-1.0, 1.0) * i16::MAX as f64) as i16;
        pcm.extend_from_slice(&value.to_le_bytes());
    }

    let data_len = pcm.len() as u32;
    let mut wav = Vec::with_capacity(44 + pcm.len());
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data_len).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes()); // fmt chunk size
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
    wav.extend_from_slice(&1u16.to_le_bytes()); // mono
    wav.extend_from_slice(&SAMPLE_RATE.to_le_bytes());
    wav.extend_from_slice(&(SAMPLE_RATE * 2).to_le_bytes()); // byte rate
    wav.extend_from_slice(&2u16.to_le_bytes()); // block align
    wav.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_len.to_le_bytes());
    wav.extend_from_slice(&pcm);
    wav
}

/// Built on first use and kept: `SND_ASYNC` reads it while the sound plays.
static ALERT_WAV: LazyLock<Vec<u8>> = LazyLock::new(alert_wav);

/// Play the alert beep without waiting for it to finish.
#[cfg(target_os = "windows")]
pub fn play_alert() {
    #[link(name = "winmm")]
    unsafe extern "system" {
        fn PlaySoundW(sound: *const u16, module: *mut std::ffi::c_void, flags: u32) -> i32;
    }
    const SND_ASYNC: u32 = 0x0001;
    const SND_NODEFAULT: u32 = 0x0002;
    const SND_MEMORY: u32 = 0x0004;
    let wav: &'static [u8] = &ALERT_WAV;
    // SAFETY: with SND_MEMORY the pointer is a complete in-memory WAV that
    // lives for the whole process (a static), as SND_ASYNC requires.
    unsafe {
        let _ = PlaySoundW(
            wav.as_ptr().cast(),
            std::ptr::null_mut(),
            SND_ASYNC | SND_NODEFAULT | SND_MEMORY,
        );
    }
}

#[cfg(not(target_os = "windows"))]
pub fn play_alert() {}

#[cfg(test)]
mod tests {
    use super::*;

    // Only the bytes are checked: tests never call `play_alert`, so no sound plays.
    #[test]
    fn alert_wav_is_a_complete_pcm_file_of_the_old_beep() {
        let wav = alert_wav();
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..16], b"WAVEfmt ");
        assert_eq!(&wav[36..40], b"data");
        let data_len = u32::from_le_bytes(wav[40..44].try_into().unwrap()) as usize;
        assert_eq!(wav.len(), 44 + data_len);
        let riff_len = u32::from_le_bytes(wav[4..8].try_into().unwrap()) as usize;
        assert_eq!(riff_len, wav.len() - 8);
        // 0.52 s of 16-bit mono at 22.05 kHz.
        assert_eq!(data_len, (0.52 * SAMPLE_RATE as f64).ceil() as usize * 2);

        let samples: Vec<i16> = wav[44..]
            .chunks_exact(2)
            .map(|b| i16::from_le_bytes([b[0], b[1]]))
            .collect();
        let peak = |from: f64, to: f64| {
            let range = (from * SAMPLE_RATE as f64) as usize..(to * SAMPLE_RATE as f64) as usize;
            samples[range].iter().map(|s| s.unsigned_abs()).max().unwrap()
        };
        // Both notes are audible, at the old gains (0.2 and 0.25 of full scale).
        assert!(peak(0.0, 0.02) > 5_000 && peak(0.0, 0.02) <= 6_600);
        assert!(peak(0.2, 0.22) > 7_000 && peak(0.2, 0.22) <= 8_200);
        // The gap between the notes is silent.
        assert!(peak(0.181, 0.199) < 50);
    }
}
