// A modal dialog on the native <dialog> element. showModal() puts it in the top layer and
// makes the rest of the page inert, so focus stays inside; Escape closes it. Radix's Dialog
// is not used for this: its scroll lock inserts a <style> element, which the app's
// Content-Security-Policy (style-src 'self') blocks.
import { useEffect, useRef, type ReactNode } from 'react';
import { cn } from '../../lib/cn';
import { useOverlay } from '../../lib/workspace';

/** Mark the element that should have focus when the dialog opens with `data-autofocus`. */
export interface ModalProps {
  open: boolean;
  onClose(): void;
  /** The id of the element that names the dialog (its title). */
  labelledBy?: string;
  label?: string;
  describedBy?: string;
  className?: string;
  /** Close on a click outside the dialog (default true). */
  dismissible?: boolean;
  children: ReactNode;
}

export function Modal({ open, onClose, labelledBy, label, describedBy, className, dismissible = true, children }: ModalProps): React.JSX.Element {
  const ref = useRef<HTMLDialogElement>(null);
  const opener = useRef<Element | null>(null);
  // The Workspace editor is drawn over this page; it steps aside while a dialog is open.
  useOverlay(open);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      opener.current = document.activeElement;
      dialog.showModal();
      // React's autoFocus runs before the dialog opens, when nothing in it can take focus.
      dialog.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  useEffect(
    () => () => {
      if (ref.current?.open) ref.current.close();
    },
    [],
  );

  return (
    <dialog
      ref={ref}
      aria-labelledby={labelledBy}
      aria-label={label}
      aria-describedby={describedBy}
      onCancel={(event) => {
        // Escape: let the owner decide (it may hold unsaved input).
        event.preventDefault();
        onClose();
      }}
      onClose={() => {
        if (opener.current instanceof HTMLElement && opener.current.isConnected) opener.current.focus();
        if (open) onClose();
      }}
      onMouseDown={(event) => {
        // The dialog box fills the <dialog>; a press on the <dialog> itself is on the backdrop.
        if (dismissible && event.target === event.currentTarget) onClose();
      }}
      className={cn(
        'm-auto max-h-[85vh] overflow-hidden rounded-xl border border-line bg-canvas p-0 text-fg shadow-lg backdrop:bg-overlay',
        'w-[min(640px,calc(100vw-48px))]',
        className,
      )}
    >
      {open && children}
    </dialog>
  );
}
