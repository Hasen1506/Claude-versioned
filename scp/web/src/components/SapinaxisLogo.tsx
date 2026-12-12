export interface SapinaxisLogoProps {
  variant?: "mark" | "lockup";
  theme?: "dark" | "light";
  size?: number;
  className?: string;
}

/**
 * SAPINAXIS 67 — Architectural Equilibrium Axis Mark.
 * Theme-adaptive solid geometric monogram symbolizing the central axis uniting
 * inbound supply, planning balance, and outbound execution — paired with a clean
 * typographic wordmark (no pill enclosures or mismatched neon gradients).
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
        {/* Solid architectural monogram tile styled via theme tokens (.sx-logo-bg / .sx-logo-stroke) */}
        <rect
          x="1"
          y="1"
          width="34"
          height="34"
          rx="8"
          className="sx-logo-tile"
          strokeWidth="1.5"
        />
        {/* Primary supply-to-demand equilibrium axis (diagonal spine + balanced rails) */}
        <path
          d="M10.5 11.5H20.5L15.5 24.5H25.5"
          className="sx-logo-fg"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {/* Planning cross-axis connecting inbound & outbound balance points */}
        <path
          d="M10.5 24.5L25.5 11.5"
          className="sx-logo-accent-line"
          strokeWidth="1.6"
          strokeLinecap="round"
          opacity="0.55"
        />
        {/* Central equilibrium fulcrum */}
        <circle cx="18" cy="18" r="2.6" className="sx-logo-fulcrum" />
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
