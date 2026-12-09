import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api, ApiError, type UserInfo } from "./api";

// PLACEHOLDER_EMAIL: the initial superadmin's placeholder address
// (see agent/lib/users.js). It is not a real mailbox — a user
// still on it has not finished the first-login setup.
export const PLACEHOLDER_EMAIL = "superadmin@local";

// isFirstLoginPending: the first-login gate, in one place so the
// route guard (App.tsx), the login redirect (Login.tsx) and the
// change page itself (ChangePassword.tsx) cannot drift apart. The
// gate is pending while the initial password is still active OR
// the e-mail is still the placeholder — unless the user
// explicitly skipped it (first_login_skipped), which lifts the
// gate for good.
export function isFirstLoginPending(user: UserInfo | null): boolean {
  if (!user) return false;
  if (user.first_login_skipped) return false;
  return user.must_change_password || user.email === PLACEHOLDER_EMAIL;
}

interface AuthState {
  user: UserInfo | null;
  loading: boolean;
  login: (username: string, password: string) => Promise<UserInfo>;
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
    const loggedIn = await api.login(username, password);
    setUser(loggedIn);
    return loggedIn;
  }, []);

  const logout = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      // Even if the logout call fails, the local session is gone.
    }
    setUser(null);
  }, []);

  const value = useMemo(() => ({ user, loading, login, logout, refresh }), [user, loading, login, logout, refresh]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider.");
  return ctx;
}
