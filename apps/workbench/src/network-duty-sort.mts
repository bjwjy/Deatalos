/** Only commit the fieldset order on release. The floating label never owns form inputs. */
export function bindDutySort(nav: HTMLElement, phases: HTMLElement, refresh: (id: string) => void): void {
  const dialog = nav.closest('dialog');
  if (!dialog) return;
  let pending = false;
  let suppressClick = false;
  function move(button: HTMLButtonElement, before: Element | null): void {
    const key = button.dataset.phaseTarget;
    const rows = [...phases.querySelectorAll<HTMLElement>('[data-duty-phase]')];
    const row = rows.find((item) => item.dataset.dutyPhase === key);
    const next =
      before instanceof HTMLElement ? rows.find((item) => item.dataset.dutyPhase === before.dataset.phaseTarget) : null;
    if (!key || !row || next === undefined || next === row || row.nextElementSibling === next) return;
    phases.insertBefore(row, next);
    nav.insertBefore(button, before);
    refresh(key);
    button.focus({ preventScroll: true });
    button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    phases.dispatchEvent(new Event('duty:reorder'));
  }
  nav.addEventListener('keydown', (event) => {
    const button = event.target;
    if (!event.altKey || !(button instanceof HTMLButtonElement) || pending) return;
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const down = event.key === 'ArrowDown';
    const sibling = down ? button.nextElementSibling : button.previousElementSibling;
    if (sibling) move(button, down ? sibling.nextElementSibling : sibling);
  });
  nav.addEventListener(
    'click',
    (event) => {
      if (suppressClick && event.detail) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    },
    true,
  );
  nav.addEventListener('pointerdown', (event) => {
    const button = event.target instanceof Element ? event.target.closest('button') : null;
    if (!button || !event.isPrimary || event.button !== 0 || nav.childElementCount < 2 || pending) return;
    const pointer = event.pointerId;
    suppressClick = false;
    const control = new AbortController();
    const options = { signal: control.signal };
    let x = event.clientX,
      y = event.clientY,
      frame = 0;
    let ghost: HTMLElement | undefined;
    const home = button.nextElementSibling;
    const initial = button.getBoundingClientRect();
    const dx = x - initial.left,
      dy = y - initial.top;
    const finish = (commit: boolean) => {
      pending = false;
      control.abort();
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      if (!ghost) return;
      if (nav.hasPointerCapture(pointer)) nav.releasePointerCapture(pointer);
      ghost.remove();
      nav.classList.remove('phase-sorting');
      button.classList.remove('phase-held');
      const before = button.nextElementSibling;
      if (nav.contains(button) && (!home || home.parentElement === nav)) nav.insertBefore(button, home);
      window.setTimeout(() => {
        suppressClick = false;
      }, 0);
      if (commit && nav.contains(button)) move(button, before);
    };
    pending = true;
    const draw = () => {
      if (!ghost || !nav.contains(button) || !nav.getClientRects().length) {
        finish(false);
        return;
      }
      const rect = nav.getBoundingClientRect();
      const bounds = dialog.getBoundingClientRect();
      const horizontal = getComputedStyle(nav).display === 'flex';
      const cursor = horizontal ? x : y;
      const start = horizontal ? rect.left : rect.top,
        end = horizontal ? rect.right : rect.bottom;
      const delta = Math.min(9, Math.max(0, cursor - end + 24) / 3) - Math.min(9, Math.max(0, start + 24 - cursor) / 3);
      if (horizontal) nav.scrollLeft += delta;
      else nav.scrollTop += delta;
      const next =
        [...nav.children].find((other) => {
          if (other === button) return false;
          const b = other.getBoundingClientRect();
          return cursor < (horizontal ? b.left + b.width / 2 : b.top + b.height / 2);
        }) ?? null;
      if (next !== button.nextElementSibling) nav.insertBefore(button, next);
      ghost.style.transform = 'translate(' + (x - dx - bounds.left) + 'px,' + (y - dy - bounds.top) + 'px)';
      frame = requestAnimationFrame(draw);
    };
    const timer = window.setTimeout(() => {
      if (!nav.contains(button) || !nav.getClientRects().length) {
        finish(false);
        return;
      }
      nav.setPointerCapture(pointer);
      suppressClick = true;
      ghost = document.createElement('div');
      ghost.className = 'phase-floating';
      ghost.textContent = button.textContent;
      ghost.setAttribute('aria-hidden', 'true');
      ghost.style.width = initial.width + 'px';
      dialog.append(ghost);
      button.classList.add('phase-held');
      nav.classList.add('phase-sorting');
      draw();
    }, 330);
    window.addEventListener(
      'pointermove',
      (e) => {
        if (e.pointerId !== pointer) return;
        x = e.clientX;
        y = e.clientY;
        if (!ghost && Math.hypot(x - event.clientX, y - event.clientY) > 7) finish(false);
      },
      options,
    );
    window.addEventListener(
      'pointerup',
      (e) => {
        if (e.pointerId !== pointer) return;
        if (ghost) {
          x = e.clientX;
          y = e.clientY;
          cancelAnimationFrame(frame);
          draw();
        }
        finish(!!ghost && document.elementFromPoint(e.clientX, e.clientY)?.closest('dialog') === dialog);
      },
      options,
    );
    window.addEventListener('pointercancel', () => finish(false), options);
    nav.addEventListener('lostpointercapture', () => finish(false), options);
    window.addEventListener('blur', () => finish(false), options);
    dialog.addEventListener('close', () => finish(false), options);
    window.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          finish(false);
        }
      },
      { ...options, capture: true },
    );
  });
}
