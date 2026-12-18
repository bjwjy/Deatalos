import { element } from './network-dom.mjs';

interface ActionDrag {
  readonly card: HTMLElement;
  readonly list: HTMLElement;
  readonly header: HTMLElement;
  readonly order: readonly HTMLElement[];
  readonly pointerId: number;
  readonly pressX: number;
  readonly pressY: number;
  lastX: number;
  lastY: number;
  preview?: { readonly proxy: HTMLElement; readonly slot: HTMLElement };
}
/** Controller form DOM remains its input buffer. Dragging changes only that DOM's order. */
export function setupNetworkControllerMotion(): void {
  const dialog = element('controllerDialog'),
    form = element('controllerForm');
  const viewport = element('controllerStepList');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let drag: ActionDrag | undefined,
    frame = 0;
  const cards = (list: HTMLElement) => [...list.querySelectorAll<HTMLElement>(':scope>.controller-step')];
  const cancelAnimations = (list: HTMLElement) =>
    cards(list).forEach((card) => card.getAnimations().forEach((animation) => animation.cancel()));
  function rearrange(list: HTMLElement, change: () => void, moving?: HTMLElement): void {
    const others = cards(list).filter((card) => card !== moving);
    const positions = new Map(others.map((card) => [card, card.getBoundingClientRect().top]));
    cancelAnimations(list);
    change();
    if (reduced.matches) return;
    for (const card of others) {
      const previous = positions.get(card);
      if (previous === undefined) continue;
      const distance = previous - card.getBoundingClientRect().top;
      if (distance)
        card.animate([{ transform: `translateY(${distance}px)` }, { transform: 'none' }], {
          duration: 220,
          easing: 'cubic-bezier(.22,1,.36,1)',
        });
    }
  }
  function finish(cancel = false): void {
    const current = drag;
    drag = undefined;
    cancelAnimationFrame(frame);
    if (!current) return;
    if (dialog.hasPointerCapture(current.pointerId)) dialog.releasePointerCapture(current.pointerId);
    if (!current.preview) {
      if (!cancel && current.card.isConnected) current.card.click();
      return;
    }
    const { proxy, slot } = current.preview;
    proxy.remove();
    const active = form.contains(current.list) && current.card.parentElement === current.list;
    rearrange(
      current.list,
      () => {
        if (!cancel && active) slot.replaceWith(current.card);
        else slot.remove();
        current.card.classList.remove('b2-action-in-hand');
      },
      current.card,
    );
    current.list.classList.remove('is-sorting');
    dialog.classList.remove('b2-action-sort-active');
    dialog.style.removeProperty('--action-sort-width');
    dialog.style.removeProperty('--action-sort-height');
    if (!active) return;
    const changed = cards(current.list).some((card, index) => current.order[index] !== card);
    if (!cancel && changed) current.card.dispatchEvent(new Event('controller-order', { bubbles: true }));
    current.header.focus({ preventScroll: true });
  }
  function follow(): void {
    const current = drag;
    if (!current?.preview) return;
    const { proxy, slot } = current.preview;
    const dialogBox = dialog.getBoundingClientRect();
    proxy.style.left = current.lastX - dialogBox.left - dialog.clientLeft + 'px';
    proxy.style.top = current.lastY - dialogBox.top - dialog.clientTop + 'px';
    const listTop = current.list.getBoundingClientRect().top - current.list.scrollTop;
    const next = cards(current.list).find(
      (card) => card !== current.card && current.lastY < listTop + card.offsetTop + card.offsetHeight / 2,
    );
    const following =
      slot.nextElementSibling === current.card ? current.card.nextElementSibling : slot.nextElementSibling;
    if (following !== (next ?? null))
      rearrange(current.list, () => current.list.insertBefore(slot, next ?? null), current.card);
  }
  function scroll(): void {
    const current = drag;
    if (!current?.preview) return;
    const bounds = viewport.getBoundingClientRect();
    const bottom = Math.max(0, current.lastY - bounds.bottom + 45),
      top = Math.max(0, bounds.top + 45 - current.lastY);
    const speed = Math.max(-12, Math.min(12, (bottom - top) / 4));
    if (speed) {
      viewport.scrollTop += speed;
      follow();
    }
    frame = requestAnimationFrame(scroll);
  }
  form.addEventListener('pointerdown', (event) => {
    if (
      event.button !== 0 ||
      !event.isPrimary ||
      !(event.target instanceof Element) ||
      !event.target.closest('.controller-step')
    )
      return;
    const header = event.target.closest<HTMLElement>('.controller-step'),
      card = header?.closest<HTMLElement>('.controller-step'),
      list = card?.parentElement;
    if (!header || !card || !list) return;
    finish(true);
    event.preventDefault();
    header.focus({ preventScroll: true });
    drag = {
      card,
      header,
      list,
      order: cards(list),
      pointerId: event.pointerId,
      pressX: event.clientX,
      pressY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
    };
    dialog.setPointerCapture(event.pointerId);
  });
  dialog.addEventListener('pointermove', (event) => {
    const current = drag;
    if (!current || current.pointerId !== event.pointerId) return;
    current.lastX = event.clientX;
    current.lastY = event.clientY;
    if (!current.preview) {
      if (Math.hypot(event.clientX - current.pressX, event.clientY - current.pressY) < 4) return;
      const proxy = document.createElement('div');
      proxy.className = 'b2-action-drag-proxy';
      proxy.setAttribute('aria-hidden', 'true');
      proxy.textContent = current.header.querySelector('strong')?.textContent || '新动作';
      proxy.style.width = Math.min(240, current.card.offsetWidth * 0.6) + 'px';
      const slot = document.createElement('div');
      slot.style.height = current.card.offsetHeight + 'px';
      slot.className = 'b2-action-drag-slot';
      slot.setAttribute('aria-hidden', 'true');
      current.preview = { proxy, slot };
      dialog.style.setProperty('--action-sort-width', dialog.offsetWidth + 'px');
      dialog.style.setProperty('--action-sort-height', dialog.offsetHeight + 'px');
      dialog.classList.add('b2-action-sort-active');
      rearrange(
        current.list,
        () => {
          current.list.classList.add('is-sorting');
          current.card.before(slot);
          current.card.classList.add('b2-action-in-hand');
        },
        current.card,
      );
      dialog.append(proxy);
      if (!reduced.matches)
        proxy.animate(
          [
            { opacity: 0.6, scale: '0.94' },
            { opacity: 1, scale: '1' },
          ],
          { duration: 140, easing: 'ease-out' },
        );
      frame = requestAnimationFrame(scroll);
    }
    follow();
  });
  dialog.addEventListener('pointerup', (event) => {
    if (drag?.pointerId === event.pointerId) finish();
  });
  dialog.addEventListener('pointercancel', (event) => {
    if (drag?.pointerId === event.pointerId) finish(true);
  });
  dialog.addEventListener('lostpointercapture', (event) => {
    if (drag?.pointerId === event.pointerId) finish(true);
  });
  dialog.addEventListener('close', () => finish(true));
  window.addEventListener('blur', () => finish(true));
  dialog.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && drag) {
      event.preventDefault();
      finish(true);
      return;
    }
    const header =
      event.target instanceof HTMLElement && event.target.matches('.controller-step') ? event.target : null;
    const card = header?.closest<HTMLElement>('.controller-step'),
      list = card?.parentElement;
    if (!header || !card || !list || !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const items = cards(list),
      index = items.indexOf(card);
    const target =
      items[
        event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : index + (event.key === 'ArrowUp' ? -1 : 1)
      ];
    if (!target || target === card) return;
    rearrange(list, () => {
      if (items.indexOf(target) < index) list.insertBefore(card, target);
      else target.after(card);
    });
    card.dispatchEvent(new Event('controller-order', { bubbles: true }));
    header.focus();
  });
}
