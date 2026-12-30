import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import Link from './Link';
import type { Filters, View } from '../lib/route';
import Icon from './Icon';
import ThemeToggle from './ThemeToggle';
import './AppHeader.css';

/** A button with a small panel under it. Escape, a click elsewhere or a choice closes it. */
function Menu({ label, className, children }: { label: ReactNode; className: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  return (
    <div className={`menu ${className}`} ref={root}>
      <button
        type="button"
        ref={button}
        className="btn"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {label}
      </button>
      {open && (
        <div className="menu-panel" onClick={() => setOpen(false)}>
          {children}
        </div>
      )}
    </div>
  );
}

interface AppHeaderProps {
  view: View;
  /** Restored when "Books" is chosen, so filters survive a detour. */
  filters: Filters;
  username: string;
  isMerchant: boolean;
  cartCount: number;
  onOpenCart: () => void;
  onOpenChat: () => void;
  onSignOut: () => void;
}

function AppHeader({
  view,
  filters,
  username,
  isMerchant,
  cartCount,
  onOpenCart,
  onOpenChat,
  onSignOut,
}: AppHeaderProps) {
  const items: { view: View; label: string; on: View[] }[] = [
    { view: 'books', label: 'Books', on: ['books', 'work', 'edit'] },
    { view: 'shelves', label: 'Shelves & bundles', on: ['shelves', 'shelf'] },
    ...(isMerchant
      ? [
          { view: 'add' as const, label: 'Add a book', on: ['add' as const] },
          { view: 'review' as const, label: 'Review band', on: ['review' as const] },
        ]
      : []),
  ];
  const links = (className?: string) =>
    items.map((item) => (
      <Link
        key={item.view}
        className={className}
        to={{ view: item.view, filters }}
        aria-current={item.view === view ? 'page' : item.on.includes(view) ? 'true' : undefined}
      >
        {item.label}
      </Link>
    ));
  const who = `${username}, ${isMerchant ? 'merchant' : 'customer'}`;

  return (
    <header className="case">
      <a className="skip-link btn" href="#content">
        Skip to content
      </a>
      <div className="wrap app-header">
        <Link className="brand" to={{ view: 'books' }}>
          Smart Bookstore
        </Link>
        <nav className="app-nav" aria-label="Main">
          {links()}
        </nav>
        <div className="app-tools">
          <span className="wide-only">
            <ThemeToggle />
          </span>
          <Menu
            className="wide-only"
            label={
              <>
                {username}
                <Icon name="down" size={16} />
              </>
            }
          >
            <p>Signed in as {who}</p>
            <button type="button" className="menu-item" onClick={onSignOut}>
              Sign out
            </button>
          </Menu>
          <button type="button" className="btn app-ask wide-only" onClick={onOpenChat}>
            <Icon name="chat" size={20} />
            Ask about books
          </button>
          <button type="button" className="btn app-cart" onClick={onOpenCart}>
            Cart{cartCount > 0 && ` (${cartCount})`}
          </button>
          <Menu className="app-menu" label="Menu">
            <nav aria-label="Main">{links('menu-item')}</nav>
            <button type="button" className="menu-item" onClick={onOpenChat}>
              <Icon name="chat" />
              Ask about books
            </button>
            <ThemeToggle withLabel />
            <p>Signed in as {who}</p>
            <button type="button" className="menu-item" onClick={onSignOut}>
              Sign out
            </button>
          </Menu>
        </div>
      </div>
    </header>
  );
}

export default AppHeader;
