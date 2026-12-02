import { useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";

import type { AdminUser } from "@/lib/api-client";
import {
  adminLogin,
  adminLogout,
  adminSwitchOrganization,
  fetchAdminMe,
  setOnUnauthorized,
} from "@/lib/api-client";

interface AdminAuthValue {
  admin: AdminUser | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<{ ok: boolean; error?: string }>;
  logout: () => Promise<void>;
  switchOrganization: (
    organizationId: string,
    programId?: string,
  ) => Promise<{ ok: boolean; error?: string }>;
}

const AdminAuthContext = createContext<AdminAuthValue | null>(null);

export function AdminAuthProvider({ children }: { children: ReactNode }): JSX.Element {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [admin, setAdmin] = useState<AdminUser | null>(null);
  const [loading, setLoading] = useState(true);

  // Restore the session on load. If there is no valid session cookie, /admin/me
  // returns 401 and we stay unauthenticated (the route guard then redirects).
  useEffect(() => {
    let cancelled = false;
    void fetchAdminMe()
      .then((me) => {
        if (!cancelled) setAdmin(me);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // A 401 on any API call clears the session and redirects to /login.
  useEffect(() => {
    setOnUnauthorized(() => {
      setAdmin(null);
      navigate("/login", { replace: true });
    });
    return () => {
      setOnUnauthorized(null);
    };
  }, [navigate]);

  const login = useCallback(async (email: string, password: string) => {
    const result = await adminLogin(email, password);
    if (result.ok) {
      const me = await fetchAdminMe();
      setAdmin(me);
    }
    return result;
  }, []);

  const logout = useCallback(async () => {
    await adminLogout();
    setAdmin(null);
    navigate("/login", { replace: true });
  }, [navigate]);

  const switchOrganization = useCallback(
    async (organizationId: string, programId?: string) => {
      try {
        await adminSwitchOrganization(organizationId, programId);
        // Switching scope clears every cached org/program-scoped query so stale
        // data from the previous org is never shown, then refetches the admin.
        queryClient.clear();
        queryClient.getMutationCache().clear();
        const me = await fetchAdminMe();
        setAdmin(me);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : "switch failed" };
      }
    },
    [queryClient],
  );

  const value = useMemo(
    () => ({ admin, loading, login, logout, switchOrganization }),
    [admin, loading, login, logout, switchOrganization],
  );

  return <AdminAuthContext.Provider value={value}>{children}</AdminAuthContext.Provider>;
}

export function useAdminAuth(): AdminAuthValue {
  const ctx = useContext(AdminAuthContext);
  if (!ctx) {
    throw new Error("useAdminAuth must be used within an AdminAuthProvider");
  }
  return ctx;
}
