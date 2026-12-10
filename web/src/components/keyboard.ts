/** Whether a key pressed on `target` is typing, which page shortcuts leave alone. */
export function isEditable(target: EventTarget | null) {
  return target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select') !== null);
}

/** Whether a key press may run a page shortcut: unmodified, not composing, not handled, and not typing. */
export function shortcutKey(event: KeyboardEvent) {
  return !event.defaultPrevented && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing && !isEditable(event.target);
}
