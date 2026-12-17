import type { ComponentChildren, RefObject } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { ArrowLeft, X, type LucideIcon } from 'lucide-preact';
import './interface.css';

export function Brand() {
  return <span class="wordmark"><span class="brand-mark" aria-hidden="true"><i /><i /><i /></span>Garage</span>;
}

export function IconButton({ icon: Icon, label, onClick, disabled, buttonRef }: {
  icon: LucideIcon; label: string; onClick(): void; disabled?: boolean; buttonRef?: RefObject<HTMLButtonElement>;
}) {
  return <button type="button" ref={buttonRef} class="icon-action" disabled={disabled}
    title={label} aria-label={label} onClick={onClick}><Icon size={19} aria-hidden="true" /></button>;
}

export function PanelActions({ back, close, closeLabel }: {
  back?: { label: string; run(): void }; close(): void; closeLabel: string;
}) {
  return <div class="panel-actions">
    {back && <IconButton icon={ArrowLeft} label={back.label} onClick={back.run} />}
    <IconButton icon={X} label={closeLabel} onClick={close} />
  </div>;
}

/** The native dialog owns the focus trap and Escape. Restore the exact opener on unmount. */
export function Modal({ title, className, children, dismiss, dialogRef }: {
  title: string; className: string; children: ComponentChildren; dismiss(): void;
  dialogRef?: RefObject<HTMLDialogElement>;
}) {
  const local = useRef<HTMLDialogElement>(null);
  const ref = dialogRef ?? local;
  useLayoutEffect(() => {
    const opener = document.activeElement;
    const dialog = ref.current!;
    dialog.showModal();
    dialog.querySelector<HTMLElement>('[data-panel-start]')?.focus({ preventScroll: true });
    // Keep stacked sheets mounted, but never expose their controls as part of this dialog.
    const background = [...dialog.parentElement!.children].filter((el): el is HTMLElement =>
      el instanceof HTMLElement && el !== dialog && !el.inert && !el.hasAttribute('aria-hidden'));
    for (const el of background) {
      el.inert = true;
      el.setAttribute('aria-hidden', 'true');
    }
    return () => {
      for (const el of background) {
        el.inert = false;
        el.removeAttribute('aria-hidden');
      }
      dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  return <dialog ref={ref} class={className} aria-label={title}
    onCancel={event => { event.preventDefault(); dismiss(); }}
    onClick={event => {
      if (event.target !== event.currentTarget) return;
      const bounds = event.currentTarget.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right ||
          event.clientY < bounds.top || event.clientY > bounds.bottom) dismiss();
    }}>{children}</dialog>;
}

export function Progress({ done, total }: { done: number; total: number }) {
  if (total < 1) return null;
  return <span class="job-progress">
    <span class="progress-track" aria-hidden="true">
      {total <= 6 ? Array.from({ length: total }, (_, n) => <i key={n} class={n < done ? 'filled' : ''} />)
        : <i><span style={{ width: Math.min(100, 100 * done / total) + '%' }} /></i>}
    </span>
    <span class="sr-only">Готово работ </span><span>{done}<span class="progress-of">/{total}</span></span>
  </span>;
}

export type Tone = 'ready' | 'work' | 'attention' | 'returned' | 'neutral';

export function Status({ tone, icon: Icon, children }: { tone: Tone; icon?: LucideIcon; children: ComponentChildren }) {
  return <span class={'visit-status is-' + tone}>
    {Icon && <Icon size={14} aria-hidden="true" />}<span>{children}</span>
  </span>;
}

export function NewOrderLink({ className = '' }: { className?: string }) {
  return <a class={'button button-primary new-order-action ' + className} href="#orders/new">
    <svg aria-hidden="true" width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor"
      stroke-linecap="round" stroke-width="1.7"><path d="M10 3v14M3 10h14" /></svg>
    Новый заказ
  </a>;
}

export function Connection({ online }: { online: boolean }) {
  return <span class={'connection' + (online ? '' : ' is-offline')} role="status">{online ? 'В сети' : 'Нет сети'}</span>;
}
