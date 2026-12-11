import type { IconProps } from ".";

// ListIcon: a bulleted list — the Audit page nav icon
// (0.2.16). Same stroke style as the other icons (BoxIcon):
// 24x24, stroke currentColor, 1.5 width, round caps/joins.
export function ListIcon(props: IconProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={24}
      height={24}
      viewBox="0 0 24 24"
      fill="none"
      {...props}
    >
      <path
        d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
