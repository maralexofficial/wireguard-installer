// src/components/UserAvatar.tsx - the logged-in user's avatar
// in the header, fetched from Gravatar.
//
// The image is the MD5 of the lowercased, trimmed e-mail (see
// lib/gravatar.ts). Gravatar answers 404 for addresses without
// an avatar (`?d=404`), so onError swaps in the initials circle
// — the placeholder superadmin@local never shows Gravatar's
// default silhouette, and neither does an empty e-mail (no
// request is made at all). The failed state is tracked per
// e-mail, so changing the e-mail retries the image instead of
// staying stuck on the initials.
//
// Privacy: loading the image sends the e-mail's MD5 hash to
// gravatar.com (the hash is not reversible, but it is a
// third-party request). This is what the project owner asked
// for; the initials circle remains the offline fallback.
import { useState } from "react";
import { gravatarUrl } from "../lib/gravatar";

export function UserAvatar({ email, username }: { email: string; username: string }) {
  const [failedEmail, setFailedEmail] = useState<string | null>(null);
  const failed = failedEmail === email;
  const initials = (username || "?").slice(0, 2).toUpperCase();
  if (!failed && email) {
    return (
      <img
        src={gravatarUrl(email)}
        alt=""
        onError={() => setFailedEmail(email)}
        className="h-9 w-9 rounded-full object-cover"
      />
    );
  }
  return (
    <span className="flex h-9 w-9 items-center justify-center rounded-full bg-brand-500 text-xs font-semibold text-white">
      {initials}
    </span>
  );
}
