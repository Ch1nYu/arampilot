//! The LoL client's own UI windows (`LeagueClientUx.exe`).
//!
//! A WinEvent hook (out of context: nothing is injected, no input is sent)
//! reports top-level client windows being shown or restored from minimized.
//! `minimize` uses the restores to tell the player opening the client from the
//! client showing itself (`ShowMain`).
//!
//! With 藏起客戶端 on, `minimize` arms this module for a moment after a
//! `ShowMain`; a client main window shown or restored while armed is hidden
//! right in the hook callback (`ShowWindowAsync(SW_HIDE)`), before the client
//! paints much of it. Hidden windows are remembered (in memory and in a small
//! state file) so they can be shown again minimized: at game start, when the
//! app closes, and on the next start after a crash.
//!
//! Boundary (owner-approved exception to "LCU only", see AGENTS.md): this
//! module only shows and hides top-level windows of `LeagueClientUx.exe`. It
//! never sends input, injects code, reads memory or touches the game process.

use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::mpsc::UnboundedSender;

/// PID of the running `LeagueClientUx.exe`, kept current by the 2 s client scan.
static UX_PID: AtomicU32 = AtomicU32::new(0);

pub fn set_ux_pid(pid: u32) {
    let old = UX_PID.swap(pid, Ordering::Relaxed);
    if old != pid {
        // A new client: windows hidden in the old one are gone with it.
        lock(&HIDDEN).retain(|w| w.pid == pid);
    }
}

pub fn ux_pid() -> u32 {
    UX_PID.load(Ordering::Relaxed)
}

/// What the hook saw happen to a client window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowEventKind {
    /// `EVENT_OBJECT_SHOW`: the window became visible.
    Show,
    /// `EVENT_SYSTEM_MINIMIZEEND`: the window was restored from minimized.
    Restore,
}

/// One top-level client window event, as passed to `minimize`.
#[derive(Debug, Clone)]
pub struct WindowEvent {
    pub kind: WindowEventKind,
    pub hwnd: isize,
    pub at: Instant,
    /// Local wall clock with milliseconds, for the diagnostic log.
    pub clock: String,
    /// Window class, for the diagnostic log.
    pub class: String,
    /// Looks like the client's main window ([`is_main_window`]).
    pub main: bool,
    /// The hook hid it because the module was armed.
    pub hidden: bool,
}

/// A window this module hid and has not shown again.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct HiddenWindow {
    pub hwnd: isize,
    pub pid: u32,
    pub class: String,
}

static HIDDEN: Mutex<Vec<HiddenWindow>> = Mutex::new(Vec::new());
static STATE_FILE: OnceLock<std::path::PathBuf> = OnceLock::new();
static TX: Mutex<Option<UnboundedSender<WindowEvent>>> = Mutex::new(None);

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Where hidden windows are written down, so a crashed app can show them
/// again on its next start. Without it nothing is persisted (tests).
pub fn set_state_file(path: std::path::PathBuf) {
    let _ = STATE_FILE.set(path);
}

fn persist(hidden: &[HiddenWindow]) {
    let Some(path) = STATE_FILE.get() else { return };
    if hidden.is_empty() {
        let _ = std::fs::remove_file(path);
    } else if let Ok(text) = serde_json::to_string(hidden) {
        let _ = std::fs::write(path, text);
    }
}

/// Monotonic origin of the armed deadline below.
fn origin() -> Instant {
    static ORIGIN: OnceLock<Instant> = OnceLock::new();
    *ORIGIN.get_or_init(Instant::now)
}

/// Milliseconds after [`origin`] until which shows are hidden; 0 = disarmed.
static ARMED_UNTIL_MS: AtomicU64 = AtomicU64::new(0);

fn ms_since_origin(at: Instant) -> u64 {
    at.saturating_duration_since(origin()).as_millis() as u64 + 1
}

/// Hide client main windows shown or restored until `until`.
pub fn arm_until(until: Instant) {
    ARMED_UNTIL_MS.store(ms_since_origin(until), Ordering::SeqCst);
}

pub fn disarm() {
    ARMED_UNTIL_MS.store(0, Ordering::SeqCst);
}

pub fn is_armed_at(at: Instant) -> bool {
    let until = ARMED_UNTIL_MS.load(Ordering::SeqCst);
    until != 0 && ms_since_origin(at) <= until
}

pub fn hidden_windows() -> Vec<HiddenWindow> {
    lock(&HIDDEN).clone()
}

/// The smallest normal size a client main window has (the client's own
/// minimum is 1024x576); popups and helper windows are smaller.
const MAIN_MIN_SIZE: (i32, i32) = (640, 400);

/// Whether a window of this size and kind can be the client's main window:
/// top level, no owner, not a tool window, at least [`MAIN_MIN_SIZE`].
pub fn looks_like_main(top_level: bool, owned: bool, tool_window: bool, size: (i32, i32)) -> bool {
    top_level && !owned && !tool_window && size.0 >= MAIN_MIN_SIZE.0 && size.1 >= MAIN_MIN_SIZE.1
}

#[cfg(target_os = "windows")]
mod win {
    pub type Hwnd = isize;
    pub type WinEventProc = unsafe extern "system" fn(isize, u32, Hwnd, i32, i32, u32, u32);
    pub type EnumProc = unsafe extern "system" fn(Hwnd, isize) -> i32;

    #[repr(C)]
    pub struct Msg {
        pub hwnd: Hwnd,
        pub message: u32,
        pub w_param: usize,
        pub l_param: isize,
        pub time: u32,
        pub pt: [i32; 2],
        pub private: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    pub struct Rect {
        pub left: i32,
        pub top: i32,
        pub right: i32,
        pub bottom: i32,
    }

    #[repr(C)]
    #[derive(Default)]
    pub struct WindowPlacement {
        pub length: u32,
        pub flags: u32,
        pub show_cmd: u32,
        pub min_position: [i32; 2],
        pub max_position: [i32; 2],
        pub normal_position: Rect,
        pub device: Rect,
    }

    #[repr(C)]
    #[derive(Default)]
    pub struct SystemTime {
        pub year: u16,
        pub month: u16,
        pub day_of_week: u16,
        pub day: u16,
        pub hour: u16,
        pub minute: u16,
        pub second: u16,
        pub milliseconds: u16,
    }

    #[link(name = "user32")]
    unsafe extern "system" {
        pub fn SetWinEventHook(min: u32, max: u32, module: isize, proc_: WinEventProc, pid: u32, tid: u32, flags: u32) -> isize;
        pub fn GetMessageW(msg: *mut Msg, hwnd: Hwnd, min: u32, max: u32) -> i32;
        pub fn GetWindowThreadProcessId(hwnd: Hwnd, pid: *mut u32) -> u32;
        pub fn ShowWindowAsync(hwnd: Hwnd, cmd: i32) -> i32;
        pub fn IsWindow(hwnd: Hwnd) -> i32;
        pub fn IsWindowVisible(hwnd: Hwnd) -> i32;
        pub fn IsIconic(hwnd: Hwnd) -> i32;
        pub fn GetAncestor(hwnd: Hwnd, flags: u32) -> Hwnd;
        pub fn GetWindow(hwnd: Hwnd, cmd: u32) -> Hwnd;
        pub fn GetClassNameW(hwnd: Hwnd, buf: *mut u16, len: i32) -> i32;
        pub fn GetWindowPlacement(hwnd: Hwnd, placement: *mut WindowPlacement) -> i32;
        pub fn EnumWindows(proc_: EnumProc, l_param: isize) -> i32;
        pub fn SetForegroundWindow(hwnd: Hwnd) -> i32;
        #[cfg(target_pointer_width = "64")]
        pub fn GetWindowLongPtrW(hwnd: Hwnd, index: i32) -> isize;
        #[cfg(target_pointer_width = "32")]
        pub fn GetWindowLongW(hwnd: Hwnd, index: i32) -> i32;
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        pub fn GetLocalTime(time: *mut SystemTime);
    }

    pub const EVENT_SYSTEM_MINIMIZEEND: u32 = 0x0017;
    pub const EVENT_OBJECT_SHOW: u32 = 0x8002;
    pub const WINEVENT_OUTOFCONTEXT: u32 = 0x0000;
    pub const WINEVENT_SKIPOWNPROCESS: u32 = 0x0002;
    pub const OBJID_WINDOW: i32 = 0;
    pub const CHILDID_SELF: i32 = 0;
    pub const GA_ROOT: u32 = 2;
    pub const GW_OWNER: u32 = 4;
    pub const GWL_EXSTYLE: i32 = -20;
    pub const WS_EX_TOOLWINDOW: isize = 0x0000_0080;
    pub const SW_HIDE: i32 = 0;
    pub const SW_SHOW: i32 = 5;
    pub const SW_SHOWMINNOACTIVE: i32 = 7;

    pub fn ex_style(hwnd: Hwnd) -> isize {
        // SAFETY: plain query on a window handle; 0 for a dead one.
        #[cfg(target_pointer_width = "64")]
        unsafe {
            GetWindowLongPtrW(hwnd, GWL_EXSTYLE)
        }
        #[cfg(target_pointer_width = "32")]
        unsafe {
            GetWindowLongW(hwnd, GWL_EXSTYLE) as isize
        }
    }

    pub fn pid_of(hwnd: Hwnd) -> u32 {
        let mut pid = 0u32;
        // SAFETY: plain query on a window handle.
        unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
        pid
    }

    pub fn class_of(hwnd: Hwnd) -> String {
        let mut buf = [0u16; 128];
        // SAFETY: `buf` holds 128 UTF-16 units and its length is passed.
        let len = unsafe { GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
        String::from_utf16_lossy(&buf[..len.max(0) as usize])
    }

    /// Size of the window in its normal (not minimized) state.
    pub fn normal_size(hwnd: Hwnd) -> (i32, i32) {
        let mut placement = WindowPlacement {
            length: std::mem::size_of::<WindowPlacement>() as u32,
            ..Default::default()
        };
        // SAFETY: `placement` is a WINDOWPLACEMENT with its length set.
        if unsafe { GetWindowPlacement(hwnd, &mut placement) } == 0 {
            return (0, 0);
        }
        let r = &placement.normal_position;
        (r.right - r.left, r.bottom - r.top)
    }

    pub fn is_main_window(hwnd: Hwnd) -> bool {
        // SAFETY: plain queries on a window handle.
        let top_level = unsafe { GetAncestor(hwnd, GA_ROOT) } == hwnd;
        let owned = unsafe { GetWindow(hwnd, GW_OWNER) } != 0;
        let tool = ex_style(hwnd) & WS_EX_TOOLWINDOW != 0;
        super::looks_like_main(top_level, owned, tool, normal_size(hwnd))
    }

    pub fn visible(hwnd: Hwnd) -> bool {
        // SAFETY: plain query on a window handle.
        unsafe { IsWindowVisible(hwnd) != 0 }
    }

    pub fn iconic(hwnd: Hwnd) -> bool {
        // SAFETY: plain query on a window handle.
        unsafe { IsIconic(hwnd) != 0 }
    }

    pub fn alive(hwnd: Hwnd) -> bool {
        // SAFETY: plain query on a window handle.
        unsafe { IsWindow(hwnd) != 0 }
    }

    pub fn show_async(hwnd: Hwnd, cmd: i32) {
        // SAFETY: posts a show request to the window's thread; never blocks
        // on the client's UI thread.
        unsafe { ShowWindowAsync(hwnd, cmd) };
    }

    /// Top-level windows of process `pid`.
    pub fn windows_of(pid: u32) -> Vec<Hwnd> {
        struct Search {
            pid: u32,
            found: Vec<Hwnd>,
        }
        unsafe extern "system" fn each(hwnd: Hwnd, l_param: isize) -> i32 {
            // SAFETY: `l_param` is the `Search` below, alive for the call.
            let search = unsafe { &mut *(l_param as *mut Search) };
            if pid_of(hwnd) == search.pid {
                search.found.push(hwnd);
            }
            1
        }
        let mut search = Search { pid, found: Vec::new() };
        // SAFETY: the callback only touches `search`, which outlives the call.
        unsafe { EnumWindows(each, &mut search as *mut Search as isize) };
        search.found
    }

    pub fn clock_ms() -> String {
        let mut t = SystemTime::default();
        // SAFETY: `t` is a valid SYSTEMTIME buffer.
        unsafe { GetLocalTime(&mut t) };
        format!("{:02}:{:02}:{:02}.{:03}", t.hour, t.minute, t.second, t.milliseconds)
    }
}

/// Local wall clock `HH:MM:SS.mmm`, for diagnostic log lines.
#[cfg(target_os = "windows")]
pub fn clock_ms() -> String {
    win::clock_ms()
}
#[cfg(not(target_os = "windows"))]
pub fn clock_ms() -> String {
    String::new()
}

/// Hides `hwnd` (a client main window) and remembers it. The hide is posted to
/// the client's UI thread, so the window may still be visible for a moment.
#[cfg(target_os = "windows")]
pub fn hide(hwnd: isize) {
    win::show_async(hwnd, win::SW_HIDE);
    let entry = HiddenWindow { hwnd, pid: win::pid_of(hwnd), class: win::class_of(hwnd) };
    let mut hidden = lock(&HIDDEN);
    if !hidden.iter().any(|w| w.hwnd == hwnd) {
        hidden.push(entry);
    }
    persist(&hidden);
}

/// Hides every client main window that is on screen now (visible, not
/// minimized); returns them.
#[cfg(target_os = "windows")]
pub fn hide_visible_main_windows() -> Vec<isize> {
    let pid = ux_pid();
    if pid == 0 {
        return Vec::new();
    }
    let on_screen: Vec<isize> = win::windows_of(pid)
        .into_iter()
        .filter(|&h| win::visible(h) && !win::iconic(h) && win::is_main_window(h))
        .collect();
    for &hwnd in &on_screen {
        hide(hwnd);
    }
    on_screen
}

/// Hidden windows that are still on screen: the client did not take the hide.
#[cfg(target_os = "windows")]
pub fn hidden_but_visible() -> Vec<isize> {
    lock(&HIDDEN)
        .iter()
        .map(|w| w.hwnd)
        .filter(|&h| win::alive(h) && win::visible(h) && !win::iconic(h))
        .collect()
}

/// How [`show_hidden`] brings windows back.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShowAs {
    /// Minimized in the taskbar, without taking focus (game start, app exit).
    MinimizedNoFocus,
    /// On screen and in front (the player asked to open the client).
    Front,
}

/// Shows every window [`hide`] hid, as `how`, and forgets them; returns how
/// many were still there. Windows of an earlier client are skipped.
#[cfg(target_os = "windows")]
pub fn show_hidden(how: ShowAs) -> usize {
    let hidden = std::mem::take(&mut *lock(&HIDDEN));
    persist(&[]);
    let mut shown = 0;
    for w in &hidden {
        if !win::alive(w.hwnd) || win::pid_of(w.hwnd) != w.pid {
            continue;
        }
        match how {
            ShowAs::MinimizedNoFocus => win::show_async(w.hwnd, win::SW_SHOWMINNOACTIVE),
            ShowAs::Front => {
                win::show_async(w.hwnd, win::SW_SHOW);
                // SAFETY: plain request; Windows may decline it, the window
                // then only flashes in the taskbar.
                unsafe { win::SetForegroundWindow(w.hwnd) };
            }
        }
        shown += 1;
    }
    shown
}

/// After a crash: shows (minimized, without focus) the windows the state file
/// lists, if they are still the same hidden client windows. Returns how many.
#[cfg(target_os = "windows")]
pub fn show_windows_left_hidden() -> usize {
    let Some(path) = STATE_FILE.get() else { return 0 };
    let Ok(text) = std::fs::read_to_string(path) else { return 0 };
    let _ = std::fs::remove_file(path);
    let listed: Vec<HiddenWindow> = serde_json::from_str(&text).unwrap_or_default();
    let mut shown = 0;
    for w in listed {
        let same = win::alive(w.hwnd) && win::pid_of(w.hwnd) == w.pid && win::class_of(w.hwnd) == w.class;
        if same && !win::visible(w.hwnd) {
            win::show_async(w.hwnd, win::SW_SHOWMINNOACTIVE);
            shown += 1;
        }
    }
    shown
}

#[cfg(target_os = "windows")]
unsafe extern "system" fn on_event(_: isize, event: u32, hwnd: isize, object: i32, child: i32, _: u32, _: u32) {
    if object != win::OBJID_WINDOW || child != win::CHILDID_SELF || hwnd == 0 {
        return;
    }
    let ux = ux_pid();
    if ux == 0 || win::pid_of(hwnd) != ux {
        return;
    }
    let kind = match event {
        win::EVENT_OBJECT_SHOW => WindowEventKind::Show,
        win::EVENT_SYSTEM_MINIMIZEEND => WindowEventKind::Restore,
        _ => return,
    };
    // SAFETY: plain query on the reported handle.
    if unsafe { win::GetAncestor(hwnd, win::GA_ROOT) } != hwnd {
        return;
    }
    let at = Instant::now();
    let main = win::is_main_window(hwnd);
    let hidden = main && is_armed_at(at);
    if hidden {
        hide(hwnd);
    }
    let event = WindowEvent {
        kind,
        hwnd,
        at,
        clock: win::clock_ms(),
        class: win::class_of(hwnd),
        main,
        hidden,
    };
    if let Some(tx) = lock(&TX).as_ref() {
        let _ = tx.send(event);
    }
}

/// Sends every top-level client window show or restore to `tx` (replacing an
/// earlier receiver). Returns false when the hooks could not be installed
/// (the caller then works without them).
#[cfg(target_os = "windows")]
pub fn watch(tx: UnboundedSender<WindowEvent>) -> bool {
    static INSTALLED: OnceLock<bool> = OnceLock::new();
    *lock(&TX) = Some(tx);
    *INSTALLED.get_or_init(|| {
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let spawned = std::thread::Builder::new()
            .name("client-window-watch".into())
            .stack_size(128 * 1024)
            .spawn(move || {
                let hook = |event: u32| {
                    // SAFETY: an out-of-context hook; the callback runs on this
                    // thread while it pumps messages below.
                    unsafe {
                        win::SetWinEventHook(
                            event,
                            event,
                            0,
                            on_event,
                            0,
                            0,
                            win::WINEVENT_OUTOFCONTEXT | win::WINEVENT_SKIPOWNPROCESS,
                        )
                    }
                };
                let installed = hook(win::EVENT_SYSTEM_MINIMIZEEND) != 0 && hook(win::EVENT_OBJECT_SHOW) != 0;
                let _ = ready_tx.send(installed);
                if !installed {
                    return;
                }
                let mut msg = std::mem::MaybeUninit::<win::Msg>::zeroed();
                // SAFETY: `msg` is a valid MSG buffer; the loop ends with the process.
                while unsafe { win::GetMessageW(msg.as_mut_ptr(), 0, 0, 0) } > 0 {}
            });
        spawned.is_ok() && ready_rx.recv_timeout(Duration::from_secs(5)).unwrap_or(false)
    })
}

#[cfg(not(target_os = "windows"))]
pub fn watch(_tx: UnboundedSender<WindowEvent>) -> bool {
    false
}
#[cfg(not(target_os = "windows"))]
pub fn hide(_hwnd: isize) {}
#[cfg(not(target_os = "windows"))]
pub fn hide_visible_main_windows() -> Vec<isize> {
    Vec::new()
}
#[cfg(not(target_os = "windows"))]
pub fn hidden_but_visible() -> Vec<isize> {
    Vec::new()
}
#[cfg(not(target_os = "windows"))]
pub fn show_hidden(_how: ShowAs) -> usize {
    0
}
#[cfg(not(target_os = "windows"))]
pub fn show_windows_left_hidden() -> usize {
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_big_unowned_top_level_windows_look_like_the_main_window() {
        assert!(looks_like_main(true, false, false, (1280, 720)));
        assert!(looks_like_main(true, false, false, (1024, 576)), "the client's smallest size");
        assert!(!looks_like_main(false, false, false, (1280, 720)), "a child window");
        assert!(!looks_like_main(true, true, false, (1280, 720)), "an owned popup");
        assert!(!looks_like_main(true, false, true, (1280, 720)), "a tool window");
        assert!(!looks_like_main(true, false, false, (400, 300)), "a small popup");
    }

    #[test]
    fn arming_expires() {
        let _guard = WINDOW_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        disarm();
        assert!(!is_armed_at(now));
        arm_until(now + Duration::from_millis(1500));
        assert!(is_armed_at(now));
        assert!(is_armed_at(now + Duration::from_millis(1400)));
        assert!(!is_armed_at(now + Duration::from_millis(1600)));
        disarm();
        assert!(!is_armed_at(now));
    }

    /// The window tests share the module's statics (UX pid, armed state,
    /// hidden list), so they run one at a time.
    static WINDOW_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[cfg(target_os = "windows")]
    mod child_window {
        //! A window in a child process stands in for the client: the hook
        //! skips this process's own windows, as it does for the app's.
        use super::super::*;
        use std::process::{Child, Command};

        pub const ENV: &str = "ARAMPILOT_TEST_CHILD_WINDOW";

        #[repr(C, align(8))]
        struct MsgBuf([u8; 64]);

        #[link(name = "user32")]
        unsafe extern "system" {
            fn CreateWindowExW(ex: u32, class: *const u16, title: *const u16, style: u32, x: i32, y: i32, w: i32, h: i32, parent: isize, menu: isize, inst: isize, param: isize) -> isize;
            fn ShowWindow(hwnd: isize, cmd: i32) -> i32;
            fn PeekMessageW(msg: *mut MsgBuf, hwnd: isize, min: u32, max: u32, remove: u32) -> i32;
            fn TranslateMessage(msg: *const MsgBuf) -> i32;
            fn DispatchMessageW(msg: *const MsgBuf) -> isize;
        }

        fn wide(s: &str) -> Vec<u16> {
            s.encode_utf16().chain(Some(0)).collect()
        }

        /// Runs in the child: an 800x600 window far off screen, hidden at
        /// first, shown without focus after `ARAMPILOT_TEST_SHOW_AFTER_MS`.
        pub fn run_child() {
            const WS_OVERLAPPEDWINDOW: u32 = 0x00CF_0000;
            const SW_SHOWNOACTIVATE: i32 = 4;
            let show_after: u64 = std::env::var("ARAMPILOT_TEST_SHOW_AFTER_MS")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(1500);
            let (class, title) = (wide("STATIC"), wide("ARAMPilot test window"));
            // SAFETY: a plain top-level STATIC window owned by this thread.
            let hwnd = unsafe {
                CreateWindowExW(0, class.as_ptr(), title.as_ptr(), WS_OVERLAPPEDWINDOW, -4000, -4000, 800, 600, 0, 0, 0, 0)
            };
            assert!(hwnd != 0);
            let started = Instant::now();
            let mut shown = false;
            let mut msg = MsgBuf([0; 64]);
            while started.elapsed() < Duration::from_secs(15) {
                if !shown && started.elapsed() >= Duration::from_millis(show_after) {
                    // SAFETY: our own window.
                    unsafe { ShowWindow(hwnd, SW_SHOWNOACTIVATE) };
                    shown = true;
                }
                // SAFETY: `msg` is large enough for a MSG.
                while unsafe { PeekMessageW(&mut msg, 0, 0, 0, 1) } != 0 {
                    unsafe {
                        TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        }

        pub struct Kill(pub Child);
        impl Drop for Kill {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        pub fn spawn(show_after_ms: u64) -> Kill {
            let exe = std::env::current_exe().unwrap();
            let child = Command::new(exe)
                .args(["client_window::tests::child_window_process", "--exact", "--nocapture"])
                .env(ENV, "1")
                .env("ARAMPILOT_TEST_SHOW_AFTER_MS", show_after_ms.to_string())
                .spawn()
                .expect("spawn the test window process");
            Kill(child)
        }

        pub fn wait_for(what: &str, mut ok: impl FnMut() -> bool) {
            let started = Instant::now();
            while !ok() {
                assert!(started.elapsed() < Duration::from_secs(10), "timed out waiting for {what}");
                std::thread::sleep(Duration::from_millis(10));
            }
        }

        pub fn the_window(pid: u32) -> isize {
            let mut found = 0;
            wait_for("the test window", || {
                found = win::windows_of(pid).into_iter().find(|&h| win::class_of(h).eq_ignore_ascii_case("Static")).unwrap_or(0);
                found != 0
            });
            found
        }
    }

    /// Not a test by itself: the child process of the window tests below.
    #[cfg(target_os = "windows")]
    #[test]
    fn child_window_process() {
        if std::env::var(child_window::ENV).is_ok() {
            child_window::run_child();
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn the_hook_hides_a_window_shown_while_armed_and_shows_it_minimized_again() {
        use child_window::*;
        let _guard = WINDOW_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let state = std::env::temp_dir().join(format!("arampilot-hidden-windows-{}.json", std::process::id()));
        set_state_file(state.clone());
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        assert!(watch(tx), "the hooks install");

        // 1. Shown while armed: hidden by the hook, remembered on disk.
        let child = spawn(1500);
        let pid = child.0.id();
        let hwnd = the_window(pid);
        assert!(win::is_main_window(hwnd), "an 800x600 unowned window passes the main-window check");
        set_ux_pid(pid);
        arm_until(Instant::now() + Duration::from_secs(8));
        let started = Instant::now();
        let event = loop {
            match rx.try_recv() {
                Ok(e) if e.hwnd == hwnd && e.kind == WindowEventKind::Show => break e,
                Ok(_) => {}
                Err(_) => {
                    assert!(started.elapsed() < Duration::from_secs(10));
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
        };
        assert!(event.hidden && event.main, "{event:?}");
        assert_eq!(event.clock.len(), 12, "HH:MM:SS.mmm");
        wait_for("the hide", || !win::visible(hwnd));
        assert_eq!(hidden_windows().len(), 1);
        assert!(std::fs::read_to_string(&state).unwrap().contains(&hwnd.to_string()));

        // 2. Game start: shown again minimized, without focus; nothing left on disk.
        disarm();
        assert_eq!(show_hidden(ShowAs::MinimizedNoFocus), 1);
        wait_for("the minimized show", || win::visible(hwnd) && win::iconic(hwnd));
        assert!(hidden_windows().is_empty());
        assert!(!state.exists());

        // 3. A crash while hidden: the next start shows it from the state file.
        hide(hwnd);
        wait_for("the second hide", || !win::visible(hwnd));
        lock(&HIDDEN).clear();
        assert_eq!(show_windows_left_hidden(), 1);
        wait_for("the restore after a crash", || win::visible(hwnd) && win::iconic(hwnd));
        assert!(!state.exists());
        assert_eq!(show_windows_left_hidden(), 0, "the file is gone");

        // 4. Disarmed: a show is reported but left alone.
        drop(child);
        let child = spawn(300);
        let pid = child.0.id();
        let hwnd = the_window(pid);
        set_ux_pid(pid);
        wait_for("the unarmed show", || win::visible(hwnd));
        std::thread::sleep(Duration::from_millis(200));
        assert!(win::visible(hwnd), "not armed: not hidden");
        assert!(hidden_windows().is_empty());
        let mut seen = false;
        while let Ok(e) = rx.try_recv() {
            seen |= e.hwnd == hwnd && !e.hidden;
        }
        assert!(seen, "the show is still reported");

        // 5. Already on screen when armed: hidden on request.
        assert_eq!(hide_visible_main_windows(), vec![hwnd]);
        wait_for("the hide of an on-screen window", || !win::visible(hwnd));
        assert!(hidden_but_visible().is_empty());
        assert_eq!(show_hidden(ShowAs::MinimizedNoFocus), 1);
        drop(child);
        set_ux_pid(0);
        let _ = std::fs::remove_file(&state);
    }
}
