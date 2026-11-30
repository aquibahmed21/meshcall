/**
 * Long-press labels for icon-only buttons. Press and hold any `.icon-btn` (or `[data-tip]`) for
 * ~0.45 s to see its title in a small bubble. The bubble is removed on release, and the release
 * does not also trigger the button's click.
 */
const HOLD_MS = 450;
const MOVE_TOLERANCE_PX = 10;

export function initIconTips(): void {
  let timer: number | undefined;
  let target: HTMLElement | null = null;
  let startX = 0;
  let startY = 0;
  let bubble: HTMLDivElement | null = null;
  let suppressClick = false;

  const label = (el: HTMLElement): string => el.dataset.tip || el.getAttribute('title') || el.getAttribute('aria-label') || '';

  const hide = (): void => {
    if (timer !== undefined) window.clearTimeout(timer);
    timer = undefined;
    bubble?.remove();
    bubble = null;
    target = null;
  };

  const show = (el: HTMLElement): void => {
    const text = label(el);
    if (!text) return;
    bubble = document.createElement('div');
    bubble.className = 'tip-bubble';
    bubble.textContent = text;
    document.body.appendChild(bubble);
    const r = el.getBoundingClientRect();
    const w = bubble.offsetWidth;
    const left = Math.min(Math.max(r.left + r.width / 2 - w / 2, 8), window.innerWidth - w - 8);
    bubble.style.left = `${left}px`;
    bubble.style.top = `${Math.max(r.top - 40, 8)}px`;
    suppressClick = true;
  };

  document.addEventListener('pointerdown', (e) => {
    const el = (e.target as HTMLElement | null)?.closest?.('.icon-btn, [data-tip]') as HTMLElement | null;
    if (!el || (el as HTMLButtonElement).disabled) return;
    hide();
    target = el;
    startX = e.clientX;
    startY = e.clientY;
    timer = window.setTimeout(() => { timer = undefined; if (target) show(target); }, HOLD_MS);
  }, { capture: true, passive: true });

  document.addEventListener('pointermove', (e) => {
    if (timer !== undefined && Math.hypot(e.clientX - startX, e.clientY - startY) > MOVE_TOLERANCE_PX) hide();
  }, { passive: true });

  document.addEventListener('pointerup', () => hide(), { passive: true });
  document.addEventListener('pointercancel', () => hide(), { passive: true });

  // A completed long-press should not also activate the button.
  document.addEventListener('click', (e) => {
    if (!suppressClick) return;
    suppressClick = false;
    e.stopPropagation();
    e.preventDefault();
  }, { capture: true });

  // Suppress the native context menu that Android shows for long-press on the same element.
  document.addEventListener('contextmenu', (e) => {
    if ((e.target as HTMLElement | null)?.closest?.('.icon-btn, [data-tip]')) e.preventDefault();
  });
}
