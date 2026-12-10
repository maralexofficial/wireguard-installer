// AppLogo: the app logo image with lettermark fallback. When
// APP_LOGO_URL is set (Settings -> Appearance) and the image
// loads, the image is shown; when the URL is empty or the image
// fails to load, the existing "W" lettermark is shown exactly
// as before. The failed state is tracked per URL, so changing
// the URL retries the image. Used in the sidebar/header logo
// (Layout) and on the branded panel of the login page.
import { useEffect, useState } from "react";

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
  if (logoUrl && !failed) {
    return (
      <img
        src={logoUrl}
        alt={alt}
        onError={() => setFailed(true)}
        className={`${box} object-contain`}
      />
    );
  }
  return (
    <span className={`flex ${box} items-center justify-center bg-brand-500 font-bold text-white`}>
      W
    </span>
  );
}
