export interface SapinaxisLogoProps {
  variant?: "mark" | "lockup";
  theme?: "dark" | "light";
  size?: number;
  className?: string;
}

/**
 * The mark is Slope: a level line, a climb, a level line. It is the shape every plan draws (stock built up from one
 * level to the next), holds at 16 px in one colour, and does not spell a letter, so it outlives a change of name.
 */
export function SapinaxisLogo({
  variant = "lockup",
  theme = "light",
  size = 28,
  className = "",
}: SapinaxisLogoProps) {
  const isDark = theme === "dark";

  return (
    <span
      className={`sx-logo ${isDark ? "sx-logo-dark" : "sx-logo-light"} ${className}`.trim()}
      data-testid="sapinaxis-logo"
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 36 36"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className="sx-logo-svg"
        aria-hidden="true"
      >
        <rect x="1" y="1" width="34" height="34" rx="8" className="sx-logo-tile" strokeWidth="1.5" />
        <path d="M6.5 25.2H13.4L22.6 10.8H29.5" className="sx-logo-fg" strokeWidth="4.6" />
      </svg>

      {variant === "lockup" && (
        <span className="sx-logo-wordmark">
          <span className="sx-logo-text">SAPINAXIS</span>
          <span className="sx-logo-num">67</span>
        </span>
      )}
    </span>
  );
}
