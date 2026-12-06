/** Library-only icons (same style as src/ui/Icons.tsx: 24x24 stroke, currentColor). */
import type { SVGProps } from "react";

type P = SVGProps<SVGSVGElement> & { size?: string | number };

function Svg({ size = "1.2em", children, ...rest }: P & { children: React.ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" {...rest}>
      {children}
    </svg>
  );
}

export const IconHeart = ({ filled, ...p }: P & { filled?: boolean }) => (
  <Svg {...p}>
    <path
      d="M12 20.5s-7.5-4.6-9.3-9.4C1.4 7.6 3.6 4 7.2 4c2 0 3.6 1.1 4.8 2.8C13.2 5.1 14.8 4 16.8 4c3.6 0 5.8 3.6 4.5 7.1-1.8 4.8-9.3 9.4-9.3 9.4z"
      fill={filled ? "currentColor" : "none"}
    />
  </Svg>
);

export const IconPlaylist = (p: P) => (
  <Svg {...p}>
    <path d="M3 6h13M3 11h13M3 16h8" />
    <path d="M18 13v8M14 17h8" />
  </Svg>
);

export const IconFilter = (p: P) => (
  <Svg {...p}>
    <path d="M3 5h18l-7 8v6l-4-2v-4z" />
  </Svg>
);
