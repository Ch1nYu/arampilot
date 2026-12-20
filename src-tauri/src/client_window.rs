//! Read-only watch for the LoL client window being restored from minimized.
//!
//! The client asks to show itself through LCU (`ShowMain`); a player opening it
//! from the taskbar has no LCU signal at all. A WinEvent hook (out of context:
//! nothing is injected, no input is sent) reports every restore of a top-level
//! window; the ones owned by `LeagueClientUx.exe` are passed on, and
//! `minimize` tells the player's restores from the client's own by timing.

use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Instant;
use tokio::sync::mpsc::UnboundedSender;

/// PID of the running `LeagueClientUx.exe`, kept current by the 2 s client scan.
static UX_PID: AtomicU32 = AtomicU32::new(0);

pub fn set_ux_pid(pid: u32) {
    UX_PID.store(pid, Ordering::Relaxed);
}

/// Send the instant of every client window restore to `tx`. Returns false when
/// the hook could not be installed (the caller then works without it).
#[cfg(target_os = "windows")]
pub fn watch_restores(tx: UnboundedSender<Instant>) -> bool {
    use std::sync::OnceLock;

    type WinEventProc = unsafe extern "system" fn(isize, u32, isize, i32, i32, u32, u32);
    #[repr(C)]
    struct Msg {
        hwnd: isize,
        message: u32,
        w_param: usize,
        l_param: isize,
        time: u32,
        pt: [i32; 2],
        private: u32,
    }
    #[link(name = "user32")]
    unsafe extern "system" {
        fn SetWinEventHook(min: u32, max: u32, module: isize, proc_: WinEventProc, pid: u32, tid: u32, flags: u32) -> isize;
        fn GetMessageW(msg: *mut Msg, hwnd: isize, min: u32, max: u32) -> i32;
        fn GetWindowThreadProcessId(hwnd: isize, pid: *mut u32) -> u32;
    }
    const EVENT_SYSTEM_MINIMIZEEND: u32 = 0x0017;
    const WINEVENT_OUTOFCONTEXT: u32 = 0x0000;
    const WINEVENT_SKIPOWNPROCESS: u32 = 0x0002;
    const OBJID_WINDOW: i32 = 0;

    static TX: OnceLock<UnboundedSender<Instant>> = OnceLock::new();

    unsafe extern "system" fn on_restore(_: isize, _: u32, hwnd: isize, object: i32, child: i32, _: u32, _: u32) {
        if object != OBJID_WINDOW || child != 0 {
            return;
        }
        let ux = UX_PID.load(Ordering::Relaxed);
        if ux == 0 {
            return;
        }
        let mut pid = 0u32;
        // SAFETY: plain query on a window handle the system just reported.
        unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
        if pid == ux
            && let Some(tx) = TX.get()
        {
            let _ = tx.send(Instant::now());
        }
    }

    if TX.set(tx).is_err() {
        return false;
    }
    let (ready_tx, ready_rx) = std::sync::mpsc::channel();
    let spawned = std::thread::Builder::new()
        .name("client-window-watch".into())
        .stack_size(64 * 1024)
        .spawn(move || {
            // SAFETY: an out-of-context hook; the callback runs on this thread
            // while it pumps messages below.
            let hook = unsafe {
                SetWinEventHook(
                    EVENT_SYSTEM_MINIMIZEEND,
                    EVENT_SYSTEM_MINIMIZEEND,
                    0,
                    on_restore,
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
                )
            };
            let _ = ready_tx.send(hook != 0);
            if hook == 0 {
                return;
            }
            let mut msg = std::mem::MaybeUninit::<Msg>::zeroed();
            // SAFETY: `msg` is a valid MSG buffer; the loop ends with the process.
            while unsafe { GetMessageW(msg.as_mut_ptr(), 0, 0, 0) } > 0 {}
        });
    spawned.is_ok() && ready_rx.recv().unwrap_or(false)
}

#[cfg(not(target_os = "windows"))]
pub fn watch_restores(_tx: UnboundedSender<Instant>) -> bool {
    false
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    // Installs the read-only hook in the test process; no window is touched.
    #[test]
    fn the_restore_hook_installs() {
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        assert!(super::watch_restores(tx));
    }
}
