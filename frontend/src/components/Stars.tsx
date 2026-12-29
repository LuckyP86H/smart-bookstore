import { useId } from 'react';

const STAR = 'M12 2.6l2.9 6 6.5.9-4.7 4.6 1.1 6.5L12 17.5l-5.8 3.1 1.1-6.5L2.6 9.5l6.5-.9z';
const FIVE = [0, 1, 2, 3, 4].map((i) => <path key={i} d={STAR} transform={`translate(${i * 26} 0)`} />);

/** Five stars filled to the exact rating. Decorative: always print the number too. */
function Stars({ rating, size = 18 }: { rating: number; size?: number }) {
  const clip = useId();
  const whole = Math.floor(rating);
  const part = rating - whole;
  const fill = whole * 26 + (part > 0 ? 2.6 + part * 18.8 : 0);
  return (
    <svg className="stars" width={size * 5.33} height={size} viewBox="0 0 128 24" aria-hidden="true">
      <clipPath id={clip}>
        <rect width={fill} height="24" />
      </clipPath>
      <g fill="none" stroke="currentColor" strokeWidth="1.6">
        {FIVE}
      </g>
      <g fill="currentColor" clipPath={`url(#${clip})`}>
        {FIVE}
      </g>
    </svg>
  );
}

export default Stars;
