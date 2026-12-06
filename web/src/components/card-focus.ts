// Moves focus to the card title while a focused part of the card is about to be removed.
export function focusTitleOnRemoval(part: HTMLElement | null) {
  if (!part) return;
  return () => {
    if (part.contains(document.activeElement)) part.closest('article')?.querySelector<HTMLButtonElement>('.row-title')?.focus({ preventScroll: true });
  };
}
