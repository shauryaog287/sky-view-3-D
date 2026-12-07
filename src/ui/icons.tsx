/** Line icons for the flight panel and view dock (24×24, drawn in currentColor). */
import type { JSX } from 'preact';

type P = { size?: number; class?: string };

function Svg({ size = 22, class: cls, children }: P & { children: JSX.Element | JSX.Element[] }) {
  return (
    <svg
      class={cls}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

/** Airliner seen from above, nose up. */
const PLANE = 'M12 2.6c.75 0 1.2.85 1.2 1.9v4.4l7.3 4.4v1.9l-7.3-2.3v4.5l2.3 1.8v1.6L12 20l-3.5.8v-1.6l2.3-1.8v-4.5l-7.3 2.3v-1.9l7.3-4.4V4.5c0-1.05.45-1.9 1.2-1.9z';

export const IconPlane = (p: P) => (
  <Svg {...p}>
    <path d={PLANE} fill="currentColor" stroke="none" />
  </Svg>
);

export const IconChase = (p: P) => (
  <Svg {...p}>
    <path d={PLANE} transform="translate(6 0) scale(0.5)" fill="currentColor" stroke="none" />
    <path d="M12 12.5v4" stroke-dasharray="1.2 2.2" />
    <path d="M8.5 21.2l3.5-2.7 3.5 2.7" />
  </Svg>
);

export const IconOrbit = (p: P) => (
  <Svg {...p}>
    <path d={PLANE} transform="translate(7.2 7.2) scale(0.4)" fill="currentColor" stroke="none" />
    <path d="M19.6 8.2A9 5 -20 1 1 6.2 5.4" />
    <path d="M17.4 5.4l2.3 2.8-3.4.9" />
  </Svg>
);

export const IconWindow = (p: P) => (
  <Svg {...p}>
    <rect x="6" y="2.8" width="12" height="18.4" rx="6" />
    <path d="M6.4 8.2h11.2" />
    <path d="M6.6 14.6c2.2-.9 4.4-.9 5.4-.4s3.3.6 5.4-.4" />
  </Svg>
);

export const IconCockpit = (p: P) => (
  <Svg {...p}>
    <path d="M2.8 16.5L6 8.2c.3-.7.9-1.1 1.6-1.1h8.8c.7 0 1.3.4 1.6 1.1l3.2 8.3" />
    <path d="M2.8 16.5h18.4" />
    <path d="M9.6 7.1L8.6 16.5M14.4 7.1l1 9.4" />
    <path d="M9 20h6" />
  </Svg>
);

export const IconTower = (p: P) => (
  <Svg {...p}>
    <path d="M6.5 4.5h11l-1.6 5H8.1z" />
    <path d="M9.6 9.5v11M14.4 9.5v11" />
    <path d="M7 20.5h10" />
    <path d="M12 2v2.5" />
  </Svg>
);

export const IconRunway = (p: P) => (
  <Svg {...p}>
    <path d="M9.5 3L4 21M14.5 3L20 21" />
    <path d="M12 4.5v2.2M12 10v2.6M12 16v3.4" />
  </Svg>
);

export const IconExit = (p: P) => (
  <Svg {...p}>
    <path d="M14 4h3.5A2.5 2.5 0 0 1 20 6.5v11a2.5 2.5 0 0 1-2.5 2.5H14" />
    <path d="M10 8l-4 4 4 4M6 12h9.5" />
  </Svg>
);

export const IconClose = (p: P) => (
  <Svg {...p}>
    <path d="M6 6l12 12M18 6L6 18" />
  </Svg>
);

export const IconPin = (p: P) => (
  <Svg {...p}>
    <path d="M9 3.5h6l-1 5.2 3.2 3.3H6.8L10 8.7z" />
    <path d="M12 12v8.5" />
  </Svg>
);

export const IconReplay = (p: P) => (
  <Svg {...p}>
    <path d="M4 12a8 8 0 1 0 2.4-5.7" />
    <path d="M4 3.8v4.6h4.6" />
    <path d="M10.5 9.3v5.4l4.3-2.7z" fill="currentColor" stroke-width="1.2" />
  </Svg>
);

export const IconBell = (p: P) => (
  <Svg {...p}>
    <path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.6 1.8H4.4z" />
    <path d="M10 20.5a2.2 2.2 0 0 0 4 0" />
  </Svg>
);

export const IconChevron = (p: P & { up?: boolean }) => (
  <Svg {...p}>
    <path d={p.up ? 'M6 15l6-6 6 6' : 'M6 9l6 6 6-6'} />
  </Svg>
);

export const IconArrow = (p: P & { dir: 'up' | 'down' | 'level' }) => (
  <Svg {...p}>
    {p.dir === 'level' ? <path d="M4 12h14M14 8l4 4-4 4" /> : p.dir === 'up' ? <path d="M12 20V5M6.5 10.5L12 5l5.5 5.5" /> : <path d="M12 4v15M6.5 13.5L12 19l5.5-5.5" />}
  </Svg>
);
