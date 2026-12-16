/** Recover document panning left behind by the iPad software keyboard.
 * Pane scrolling is independent; phones retain Safari's keyboard panning.
 */
export function installIPadKeyboardReset(): () => void {
  const ipad =
    /iPad/.test(navigator.userAgent) ||
    (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  if (!ipad) return () => {};

  const viewport = window.visualViewport;
  let frame = 0;
  const reset = () => {
    const active = document.activeElement;
    const editing =
      active instanceof HTMLElement &&
      (active.isContentEditable ||
        active.matches('input, textarea, [contenteditable="true"]'));
    // Dismiss via the keyboard button can retain editor focus. Recover on
    // viewport expansion too, but never fight Safari while it shows keys.
    if (editing && (!viewport || viewport.height < window.innerHeight - 1))
      return;
    if (window.scrollX || window.scrollY)
      window.scrollTo({ left: 0, top: 0, behavior: "instant" });
  };
  const onBlur = () => {
    cancelAnimationFrame(frame);
    // Focus may move to another editor in this same event turn.
    frame = requestAnimationFrame(reset);
  };
  document.addEventListener("focusout", onBlur);
  window.addEventListener("scroll", reset);
  window.addEventListener("resize", reset);
  viewport?.addEventListener("resize", reset);
  viewport?.addEventListener("scroll", reset);
  return () => {
    cancelAnimationFrame(frame);
    document.removeEventListener("focusout", onBlur);
    window.removeEventListener("scroll", reset);
    window.removeEventListener("resize", reset);
    viewport?.removeEventListener("resize", reset);
    viewport?.removeEventListener("scroll", reset);
  };
}
