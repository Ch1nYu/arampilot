export function isImeKey(event: Pick<KeyboardEvent, "isComposing" | "keyCode">): boolean {
  // The IME may finish composition before keydown but still report Process (229).
  return event.isComposing || event.keyCode === 229;
}
