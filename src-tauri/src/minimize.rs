use std::{future::Future, time::Duration};

const RETRIES_MS: [u64; 4] = [800, 2_000, 4_000, 7_000];
const RECENT_INPUT: Duration = Duration::from_millis(1_500);

pub(super) async fn run<Wait, Check, Minimize>(
    initial_delay: Duration,
    mut wait_until: impl FnMut(Duration) -> Wait,
    mut can_minimize: impl FnMut(bool) -> Check,
    idle: impl Fn() -> Option<Duration>,
    mut minimize: impl FnMut(usize) -> Minimize,
) where
    Wait: Future<Output = ()>,
    Check: Future<Output = bool>,
    Minimize: Future<Output = ()>,
{
    let offsets = std::iter::once(0).chain(RETRIES_MS);
    for (step, offset) in offsets.enumerate() {
        wait_until(initial_delay + Duration::from_millis(offset)).await;
        let retry = step > 0;
        if !can_minimize(retry).await
            || (retry && idle().is_none_or(|elapsed| elapsed < RECENT_INPUT))
        {
            break;
        }
        minimize(step + 1).await;
    }
}

#[cfg(windows)]
pub(super) fn input_idle_time() -> Option<Duration> {
    #[repr(C)]
    struct LastInputInfo {
        size: u32,
        tick: u32,
    }

    #[link(name = "user32")]
    unsafe extern "system" {
        fn GetLastInputInfo(info: *mut LastInputInfo) -> i32;
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetTickCount() -> u32;
    }

    let mut info = LastInputInfo {
        size: std::mem::size_of::<LastInputInfo>() as u32,
        tick: 0,
    };
    // GetLastInputInfo fills an initialized Win32 structure on success. Its
    // timestamp uses the same wrapping 32-bit tick counter as GetTickCount.
    unsafe {
        (GetLastInputInfo(&mut info) != 0)
            .then(|| Duration::from_millis(u64::from(GetTickCount().wrapping_sub(info.tick))))
    }
}

#[cfg(not(windows))]
pub(super) fn input_idle_time() -> Option<Duration> {
    Some(RECENT_INPUT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::ready;

    async fn run_test(phases: &[bool], idle: Option<Duration>) -> (Vec<Duration>, Vec<usize>) {
        let mut offsets = Vec::new();
        let mut attempts = Vec::new();
        let mut phases = phases.iter().copied();
        run(
            Duration::ZERO,
            |offset| {
                offsets.push(offset);
                ready(())
            },
            |_| ready(phases.next().unwrap_or(true)),
            || idle,
            |attempt| {
                attempts.push(attempt);
                ready(())
            },
        )
        .await;
        (offsets, attempts)
    }

    #[tokio::test]
    async fn stops_on_phase_change() {
        let (offsets, attempts) = run_test(&[true, true, false], Some(RECENT_INPUT)).await;
        assert_eq!(offsets.len(), 3);
        assert_eq!(attempts, [1, 2]);
    }

    #[tokio::test]
    async fn recent_input_or_unavailable_idle_time_ends_retries() {
        for idle in [Some(Duration::from_millis(1_499)), None] {
            let (offsets, attempts) = run_test(&[], idle).await;
            assert_eq!(offsets.len(), 2);
            assert_eq!(attempts, [1]);
        }
    }

    #[tokio::test]
    async fn caps_attempts_at_one_initial_and_four_retries() {
        let (offsets, attempts) = run_test(&[], Some(RECENT_INPUT)).await;
        assert_eq!(
            offsets,
            [0, 800, 2_000, 4_000, 7_000].map(Duration::from_millis)
        );
        assert_eq!(attempts, [1, 2, 3, 4, 5]);
    }
}
