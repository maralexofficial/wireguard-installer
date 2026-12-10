import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api, ApiError, type LoginResult, type UserInfo } from "./api";

// PLACEHOLDER_EMAIL: the initial superadmin's placeholder address
// (see agent/lib/users.js). It is not a real mailbox — a user
// still on it gets a dashboard warning (see securityReminder
// below) until they set a real address.
export const PLACEHOLDER_EMAIL = "superadmin@local";

// SECURITY_ALERT_DISMISSED_KEY: sessionStorage key for the
// dismissed security reminder (see Dashboard.tsx). The value
// is the username it was dismissed for, so switching users
// shows the alert again; logout clears it, so the next login
// shows the alert again until the password and e-mail are fixed.
export const SECURITY_ALERT_DISMISSED_KEY = "wg-security-alert-dismissed";

// securityReminder: the dashboard warning (0.2.11, Alex
// 2026-12-10 — replaces the old forced first-login change).
// Returns what still needs fixing: the initial password is
// still active ("password"), the e-mail is still the placeholder
// ("email"), both ("both"), or nothing (null — no warning).
// must_change_password clears on a password change; the e-mail
// condition clears on an e-mail change.
export type SecurityReminder = "password" | "email" | "both";

export function securityReminder(user: UserInfo | null): SecurityReminder | null {
  if (!user) return null;
  const password = user.must_change_password;
  const email = user.email === PLACEHOLDER_EMAIL;
  if (password && email) return "both";
  if (password) return "password";
  if (email) return "email";
  return null;
}

interface AuthState {
  user: UserInfo | null;
  loading: boolean;
  login: (username: string, password: string) => Promise<LoginResult>;
  completeTwoFaLogin: (pendingToken: string, code: string) => Promise<UserInfo>;
  completeTwoFaSetup: (pendingToken: string, code: string) => Promise<UserInfo & { backup_codes: string[] }>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<UserInfo | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      setUser(await api.me());
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setUser(null);
      else setUser(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const login = useCallback(async (username: string, password: string) => {
    const result: LoginResult = await api.login(username, password);
    // A full login sets the user; a 2FA-pending answer does not —
    // the login only counts once the second factor (or the forced
    // setup) is done. The caller branches on the result shape.
    if ("user_id" in result) setUser(result);
    return result;
  }, []);

  // Second login step (0.2.13): the TOTP code (or a backup code)
  // for the pending login. On success the user is set, like a
  // password-only login.
  const completeTwoFaLogin = useCallback(async (pendingToken: string, code: string) => {
    const loggedIn = await api.login2fa(pendingToken, code);
    setUser(loggedIn);
    return loggedIn;
  }, []);

  // Forced 2FA setup at login (0.2.13): the code confirms the
  // setup AND completes the login. Returns the UserInfo plus the
  // backup codes (shown once by the caller).
  const completeTwoFaSetup = useCallback(async (pendingToken: string, code: string) => {
    const loggedIn = await api.twofaSetupConfirmPending(pendingToken, code);
    setUser(loggedIn);
    return loggedIn;
  }, []);

  const logout = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      // Even if the logout call fails, the local session is gone.
    }
    // The dismissed security reminder comes back on the next
    // login: a new login must see the warning again until the
    // password and e-mail are fixed.
    sessionStorage.removeItem(SECURITY_ALERT_DISMISSED_KEY);
    setUser(null);
  }, []);

  const value = useMemo(
    () => ({ user, loading, login, completeTwoFaLogin, completeTwoFaSetup, logout, refresh }),
    [user, loading, login, completeTwoFaLogin, completeTwoFaSetup, logout, refresh],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider.");
  return ctx;
}
