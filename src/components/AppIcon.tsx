import still from '@/assets/app-icon.svg';
import animated from '@/assets/app-icon-animated.svg';

/** Brand artwork is decorative beside the application name; OS icons use the still SVG. */
export function AppIcon({ size = 32, motion = false, className }: {
  size?: number;
  motion?: boolean;
  className?: string;
}) {
  return <img src={motion ? animated : still} width={size} height={size}
    className={className} alt="" draggable={false} />;
}
