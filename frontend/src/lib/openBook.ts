import { flushSync } from 'react-dom';
import { navigate } from './route';
import type { Target } from './route';

// The movement itself is in WorkPage.css, where .work-cover has this name too.
const NAME = 'opened-book';
let moving = false;

const canMove = () =>
  'startViewTransition' in document &&
  !window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function move(change: () => void) {
  moving = true;
  const transition = document.startViewTransition(() => flushSync(change));
  // Rejects when the browser skips the movement; the change is made anyway.
  transition.ready.catch(() => {});
  const done = () => {
    moving = false;
    delete document.documentElement.dataset.opening;
  };
  transition.finished.then(done, done);
}

/**
 * Opens a book's page. Where the browser can, the cover beside the link is
 * pulled off the shelf and becomes the cover on the page. Everywhere else the
 * page simply opens.
 */
export function openBook(link: Element, to: Target) {
  const cover = link
    .closest('.book, .featured-book')
    ?.querySelector<HTMLElement>('.jacket, .cover-image');
  if (!cover || moving || !canMove()) {
    navigate(to);
    return;
  }
  cover.style.viewTransitionName = NAME;
  document.documentElement.dataset.opening = '';
  move(() => {
    cover.style.viewTransitionName = '';
    navigate(to);
  });
}

/**
 * Shows the book's details once they arrive. They can make the page's top
 * taller; the cover then glides to its new place instead of jumping.
 */
export function settleBook(show: () => void) {
  // While the book is still travelling, it heads for the new place by itself.
  if (moving || !canMove()) show();
  else move(show);
}
