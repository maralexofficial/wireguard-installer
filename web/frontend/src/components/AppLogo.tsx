// AppLogo: the app logo image. The bundled shield
// (public/logo.png, copied to dist/ by Vite) is the DEFAULT logo
// (Alex, 2026-12-10): when APP_LOGO_URL is empty/unset, the
// shield is shown. When a custom URL is set (Settings ->
// Appearance) and the image loads, it wins; when the custom
// image fails to load, the shield is shown instead — there is no
// lettermark fallback anymore. The failed state is tracked per
// URL, so changing the URL retries the image. Used in the
// sidebar/header logo (Layout) and on the branded panel of the
// login page. The same file is the favicon (see index.html).
import { useEffect, useState } from "react";

// DEFAULT_LOGO: the bundled shield, served from the built GUI
// itself (relative path — no host, no URL, works on any install).
export const DEFAULT_LOGO = "/logo.png";

export function AppLogo({
  logoUrl,
  size = "sm",
  alt = "App logo",
}: {
  logoUrl: string;
  size?: "sm" | "lg";
  alt?: string;
}) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [logoUrl]);

  const box =
    size === "lg" ? "h-14 w-14 rounded-2xl text-3xl" : "h-9 w-9 rounded-lg text-lg";
  // Custom URL wins while it loads; anything else (empty URL or
  // failed load) shows the bundled shield.
  const src = logoUrl && !failed ? logoUrl : DEFAULT_LOGO;
  return (
    <img
      src={src}
      alt={alt}
      onError={() => setFailed(true)}
      className={`${box} object-contain`}
    />
  );
}
