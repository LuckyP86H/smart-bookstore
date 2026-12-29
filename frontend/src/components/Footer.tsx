import { RowOfBooks } from './Spines';
import './Footer.css';
import './synthetic-badge.css';

function Footer() {
  return (
    <footer className="case site-footer">
      <div className="niche">
        <div className="wrap">
          <RowOfBooks count={46} />
        </div>
      </div>
      <div className="board" />
      <div className="wrap footer-text">
        <span className="brand">Smart Bookstore</span>
        <p>
          A ConnectRPC learning project. Listings marked <span className="synthetic-badge">Demo data</span>{' '}
          are synthetic.
        </p>
      </div>
    </footer>
  );
}

export default Footer;
