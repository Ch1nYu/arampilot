// Desktop notification for alerts. The alert sound itself is played by the
// backend (src-tauri/src/sound.rs), so it works with the window closed to the tray.

export function showDesktopNotification(title: string, body: string) {
  if (typeof Notification === "undefined") return;
  try {
    if (Notification.permission === "granted") {
      new Notification(title, { body });
    } else if (Notification.permission !== "denied") {
      void Notification.requestPermission().then((permission) => {
        if (permission === "granted") new Notification(title, { body });
      });
    }
  } catch (e) {
    console.warn("Desktop notification failed:", e);
  }
}
