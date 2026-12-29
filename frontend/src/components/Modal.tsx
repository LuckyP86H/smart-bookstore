import { useEffect, useLayoutEffect, useRef } from 'react';
import type { ReactNode } from 'react';

interface ModalProps {
  label: string;
  className: string;
  onClose: () => void;
  /** While a purchase is in flight, Escape and backdrop clicks do not close. */
  locked?: boolean;
  children: ReactNode;
}

/** A native modal dialog: focus moves in and is held, Escape closes, focus returns. */
function Modal({ label, className, onClose, locked = false, children }: ModalProps) {
  const ref = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    // close() before removal is what returns focus to the opener.
    return () => dialog?.close();
  }, []);

  // Browsers close a dialog on a second Escape even when the first was
  // cancelled, so while locked the key is stopped before it gets that far.
  useEffect(() => {
    if (!locked) return;
    const stopEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') e.preventDefault();
    };
    document.addEventListener('keydown', stopEscape);
    return () => document.removeEventListener('keydown', stopEscape);
  }, [locked]);

  return (
    <dialog
      ref={ref}
      className={className}
      aria-label={label}
      onClose={() => {
        // StrictMode reopens the dialog before this event arrives.
        if (!ref.current?.open) onClose();
      }}
      onCancel={(e) => {
        if (locked) e.preventDefault();
      }}
      onClick={(e) => {
        if (!locked && e.target === ref.current) ref.current?.close();
      }}
    >
      {children}
    </dialog>
  );
}

export default Modal;
