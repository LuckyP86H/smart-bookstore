import type { AnchorHTMLAttributes, MouseEvent } from 'react';
import { openBook } from '../lib/openBook';
import { navigate, routeUrl } from '../lib/route';
import type { Target } from '../lib/route';

/** A real link (it can be copied or opened in a new tab) that stays in the app. */
function Link({
  to,
  onClick,
  ...rest
}: { to: Target } & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'>) {
  const go = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    if (to.view === 'work') openBook(e.currentTarget, to);
    else navigate(to);
  };
  return <a href={routeUrl(to)} onClick={go} {...rest} />;
}

export default Link;
