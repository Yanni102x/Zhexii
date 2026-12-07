import type { ReactNode, SVGProps } from 'react';

export type IconName =
  | 'sun'
  | 'star'
  | 'calendar'
  | 'list'
  | 'plus'
  | 'search'
  | 'chevronDown'
  | 'chevronRight'
  | 'chevronLeft'
  | 'more'
  | 'bell'
  | 'repeat'
  | 'note'
  | 'trash'
  | 'close'
  | 'sliders'
  | 'moon'
  | 'palette'
  | 'check'
  | 'grip'
  | 'folder'
  | 'person'
  | 'clip'
  | 'arrowRight'
  | 'sort'
  | 'inbox'
  | 'pencil'
  | 'copy'
  | 'download'
  | 'upload'
  | 'eye'
  | 'eyeOff'
  | 'command'
  | 'info';

const P: Record<IconName, ReactNode> = {
  command: (
    <>
      <path d="M8 8V5.5A2.5 2.5 0 1 0 5.5 8H18.5A2.5 2.5 0 1 0 16 5.5V18.5a2.5 2.5 0 1 0 2.5-2.5H5.5A2.5 2.5 0 1 0 8 18.5Z" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11v6M12 7v.2" />
    </>
  ),
  sun: (
    <>
      <circle cx="12" cy="12" r="4.1" />
      <path d="M12 2.4v2M12 19.6v2M4.6 4.6l1.4 1.4M18 18l1.4 1.4M2.4 12h2M19.6 12h2M4.6 19.4 6 18M18 6l1.4-1.4" />
    </>
  ),
  star: <path d="M12 3.2l2.75 5.86 6.25.95-4.6 4.42 1.13 6.37L12 17.72 6.47 20.8l1.13-6.37L3 9.99l6.25-.95z" />,
  calendar: (
    <>
      <rect x="3.2" y="5" width="17.6" height="15.6" rx="2.6" />
      <path d="M8 2.8v4.2M16 2.8v4.2M3.2 10h17.6" />
    </>
  ),
  list: (
    <>
      <path d="M8.6 6.4h11.6M8.6 12h11.6M8.6 17.6h11.6" />
      <circle cx="4.6" cy="6.4" r="1.3" />
      <circle cx="4.6" cy="12" r="1.3" />
      <circle cx="4.6" cy="17.6" r="1.3" />
    </>
  ),
  plus: <path d="M12 5.2v13.6M5.2 12h13.6" />,
  search: (
    <>
      <circle cx="10.8" cy="10.8" r="6.6" />
      <path d="M15.6 15.6 20.6 20.6" />
    </>
  ),
  chevronDown: <path d="M6.5 9.5 12 15l5.5-5.5" />,
  chevronRight: <path d="M9.5 6.5 15 12l-5.5 5.5" />,
  chevronLeft: <path d="M14.5 6.5 9 12l5.5 5.5" />,
  more: (
    <>
      <circle cx="5.4" cy="12" r="1.5" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" />
      <circle cx="18.6" cy="12" r="1.5" fill="currentColor" stroke="none" />
    </>
  ),
  bell: (
    <>
      <path d="M6.4 9.6a5.6 5.6 0 0 1 11.2 0c0 4.6 1.9 5.7 1.9 5.7H4.5s1.9-1.1 1.9-5.7z" />
      <path d="M10.2 19.2a1.9 1.9 0 0 0 3.6 0" />
    </>
  ),
  repeat: (
    <>
      <path d="M16.6 2.8 20.4 6.6 16.6 10.4" />
      <path d="M3.6 11.4V9.6a3 3 0 0 1 3-3h13.8" />
      <path d="M7.4 21.2 3.6 17.4 7.4 13.6" />
      <path d="M20.4 12.6v1.8a3 3 0 0 1-3 3H3.6" />
    </>
  ),
  note: <path d="M6.4 6.6h11.2M6.4 12h11.2M6.4 17.4h6.4" />,
  trash: (
    <>
      <path d="M4 7h16" />
      <path d="M9.4 7V5.2a1.2 1.2 0 0 1 1.2-1.2h2.8a1.2 1.2 0 0 1 1.2 1.2V7" />
      <path d="M6.2 7l.9 12.1a1.4 1.4 0 0 0 1.4 1.3h7a1.4 1.4 0 0 0 1.4-1.3L17.8 7" />
      <path d="M10.4 11v5.6M13.6 11v5.6" />
    </>
  ),
  close: <path d="M6.2 6.2 17.8 17.8M17.8 6.2 6.2 17.8" />,
  sliders: (
    <>
      <path d="M3.6 7.2h5.2M14.4 7.2h6" />
      <circle cx="11.6" cy="7.2" r="2.4" />
      <path d="M3.6 16.8h4.2M13.4 16.8h7" />
      <circle cx="10.6" cy="16.8" r="2.4" />
    </>
  ),
  moon: <path d="M20.2 14.6A8.6 8.6 0 1 1 9.4 3.8a6.9 6.9 0 0 0 10.8 10.8z" />,
  palette: (
    <>
      <path d="M12 21a9 9 0 1 1 9-9c0 1.9-1.4 3.2-3.2 3.2h-1.7a1.9 1.9 0 0 0-1.5 3.1A1.9 1.9 0 0 1 12 21z" />
      <circle cx="7.6" cy="12.2" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="9.9" cy="8" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="14.6" cy="7.4" r="1.1" fill="currentColor" stroke="none" />
    </>
  ),
  check: <path d="M4.8 12.8 9.6 17.6 19.4 6.6" />,
  grip: (
    <>
      {[9, 12, 15].map(/* 按纵坐标生成拖动手柄的三行圆点 */ (y) =>
        [9.5, 14.5].map(/* 为当前行生成左右两个圆点 */ (x) => (
          <circle key={`${x}-${y}`} cx={x} cy={y} r="1.15" fill="currentColor" stroke="none" />
        )),
      )}
    </>
  ),
  folder: (
    <path d="M3.4 7.4a2 2 0 0 1 2-2h3.7l1.9 2.2h7.6a2 2 0 0 1 2 2v9.2a2 2 0 0 1-2 2H5.4a2 2 0 0 1-2-2z" />
  ),
  person: (
    <>
      <circle cx="12" cy="8.2" r="3.9" />
      <path d="M4.6 20.4a7.4 7.4 0 0 1 14.8 0" />
    </>
  ),
  clip: <path d="M8.6 12.4l6.1-6.1a3.1 3.1 0 0 1 4.4 4.4l-8.1 8.1a5.1 5.1 0 0 1-7.2-7.2l8-8" />,
  arrowRight: <path d="M4.8 12h14M13.2 6.4 18.8 12l-5.6 5.6" />,
  sort: (
    <>
      <path d="M4 6.6h9M4 12h6M4 17.4h4" />
      <path d="M17.6 5.2v13.6M14.6 16 17.6 19l3-3" />
    </>
  ),
  inbox: (
    <>
      <path d="M3.6 6.4a2 2 0 0 1 2-2h12.8a2 2 0 0 1 2 2v11.2a2 2 0 0 1-2 2H5.6a2 2 0 0 1-2-2z" />
      <path d="M3.6 13.2h4.2l1.4 2.4h5.6l1.4-2.4h4.2" />
    </>
  ),
  pencil: <path d="M4.4 19.6l4.2-1 9.6-9.6a2.2 2.2 0 0 0-3.1-3.1L5.5 15.4l-1.1 4.2zM14 7l3 3" />,
  copy: (
    <>
      <rect x="8.6" y="8.6" width="11.8" height="11.8" rx="2.2" />
      <path d="M15.4 5.6a2 2 0 0 0-2-2H5.6a2 2 0 0 0-2 2v7.8a2 2 0 0 0 2 2" />
    </>
  ),
  download: (
    <>
      <path d="M12 4v11" />
      <path d="M7.4 10.6 12 15.2l4.6-4.6" />
      <path d="M4.6 19.4h14.8" />
    </>
  ),
  upload: (
    <>
      <path d="M12 16V5" />
      <path d="M7.4 9.6 12 5l4.6 4.6" />
      <path d="M4.6 19.4h14.8" />
    </>
  ),
  eye: (
    <>
      <path d="M2.6 12S6 5.8 12 5.8 21.4 12 21.4 12 18 18.2 12 18.2 2.6 12 2.6 12z" />
      <circle cx="12" cy="12" r="2.8" />
    </>
  ),
  eyeOff: (
    <>
      <path d="M4.2 8.4C3.1 9.7 2.6 12 2.6 12s3.4 6.2 9.4 6.2c1.6 0 3-.5 4.2-1.2M9.2 6.2A9.7 9.7 0 0 1 12 5.8c6 0 9.4 6.2 9.4 6.2a17 17 0 0 1-2.6 3.4" />
      <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" />
      <path d="M4 4l16 16" />
    </>
  ),
};

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, 'name'> {
  name: IconName;
  size?: number;
  /** 描边粗细 */
  weight?: number;
  /** 填充（星标、勾选常用） */
  solid?: boolean;
}

/** 按名称渲染装饰性 SVG 图标，应用尺寸、描边和填充，并透传 SVG 属性。 */
export function Icon({ name, size = 20, weight = 1.6, solid = false, ...rest }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={solid ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth={weight}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      {P[name]}
    </svg>
  );
}
