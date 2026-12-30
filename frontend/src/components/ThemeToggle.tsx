import { toggleTheme, useIsDark } from '../lib/theme';
import Icon from './Icon';

/** `withLabel` shows the words too, for menus. */
function ThemeToggle({ withLabel = false }: { withLabel?: boolean }) {
  const isDark = useIsDark();
  const label = isDark ? 'Use light theme' : 'Use dark theme';
  return (
    <button
      type="button"
      className={withLabel ? 'menu-item' : 'btn btn-icon'}
      onClick={toggleTheme}
      aria-label={withLabel ? undefined : label}
    >
      <Icon name={isDark ? 'sun' : 'moon'} />
      {withLabel && label}
    </button>
  );
}

export default ThemeToggle;
