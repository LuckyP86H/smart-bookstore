import type { ReactNode } from 'react';
import { RowOfBooks } from './Spines';
import './EmptyShelf.css';

/** A nearly empty shelf beside a message: nothing found, or something failed. */
function EmptyShelf({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty-shelf">
      <div aria-hidden="true">
        <div className="niche">
          <RowOfBooks count={4} seed={5} height={[62, 24]} width={[44, 8]} />
        </div>
        <div className="board" />
      </div>
      <div>
        <h2>{title}</h2>
        <p>{children}</p>
        {action}
      </div>
    </div>
  );
}

export default EmptyShelf;
