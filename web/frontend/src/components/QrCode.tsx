import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import QRCode from "qrcode";

// QrCode: renders a WireGuard client profile as a QR code, so a
// phone can scan it straight into the WireGuard app. Generated
// locally in the browser — the profile never leaves the device.
export function QrCode({ value, size = 220 }: { value: string; size?: number }) {
  const { t } = useTranslation("clients");
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let alive = true;
    QRCode.toDataURL(value, { width: size, margin: 1 })
      .then((url) => {
        if (alive) setSrc(url);
      })
      .catch(() => {
        if (alive) setError(true);
      });
    return () => {
      alive = false;
    };
  }, [value, size]);

  if (error) return <p className="text-sm text-red-600">{t("detail.qrFailed")}</p>;
  if (!src) return <p className="text-sm text-gray-500">{t("detail.qrGenerating")}</p>;
  return <img src={src} alt={t("detail.qrAlt")} width={size} height={size} className="rounded-lg bg-white p-2" />;
}
