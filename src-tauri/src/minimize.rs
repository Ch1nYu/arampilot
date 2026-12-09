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

/// Wait after the client's own `ShowMain` before minimizing it again.
pub(super) const SHOW_MAIN_DELAY: Duration = Duration::from_millis(300);
/// Minimizes answering `ShowMain`, per phase, so we never fight the player.
pub(super) const SHOW_MAIN_LIMIT: u32 = 4;

/// Counts the `ShowMain` answers in the current phase.
#[derive(Debug, Default)]
pub(super) struct ShowMainGuard {
    phase: String,
    count: u32,
}

impl ShowMainGuard {
    /// Take one slot for `phase`; a new phase starts a fresh count.
    /// Returns the attempt number, or `None` once the limit is used up.
    pub(super) fn take(&mut self, phase: &str) -> Option<u32> {
        if self.phase != phase {
            self.phase = phase.to_string();
            self.count = 0;
        }
        (self.count < SHOW_MAIN_LIMIT).then(|| {
            self.count += 1;
            self.count
        })
    }
}

/// Phases in which the client's `ShowMain` is answered with a minimize.
pub(super) fn show_main_phase(phase: Option<&str>) -> bool {
    matches!(phase, Some("ReadyCheck" | "ChampSelect"))
}

/// Gate for the minimize retries after an auto accept. It deliberately does
/// not look at the ready-check generation: our own `Accepted` update bumps it.
pub(super) fn after_accept_allowed(phase: Option<&str>, accepted_this_phase: bool, enabled: bool) -> bool {
    show_main_phase(phase) && accepted_this_phase && enabled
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

    #[test]
    fn show_main_guard_caps_each_phase_at_four() {
        let mut guard = ShowMainGuard::default();
        let taken: Vec<_> = (0..6).map(|_| guard.take("ChampSelect")).collect();
        assert_eq!(taken, [Some(1), Some(2), Some(3), Some(4), None, None]);
        // A new phase resets the count.
        assert_eq!(guard.take("ReadyCheck"), Some(1));
        assert_eq!(guard.take("ChampSelect"), Some(1));
    }

    #[test]
    fn show_main_only_in_ready_check_and_champ_select() {
        assert!(show_main_phase(Some("ReadyCheck")));
        assert!(show_main_phase(Some("ChampSelect")));
        for phase in [None, Some("Lobby"), Some("InProgress"), Some("Matchmaking")] {
            assert!(!show_main_phase(phase));
        }
    }

    #[test]
    fn after_accept_gate_ignores_generation_and_needs_accept() {
        assert!(after_accept_allowed(Some("ReadyCheck"), true, true));
        assert!(after_accept_allowed(Some("ChampSelect"), true, true));
        assert!(!after_accept_allowed(Some("ReadyCheck"), false, true));
        assert!(!after_accept_allowed(Some("ReadyCheck"), true, false));
        assert!(!after_accept_allowed(Some("Lobby"), true, true));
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
