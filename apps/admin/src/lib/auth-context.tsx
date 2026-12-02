import { useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useNavigate } from "react-router-dom";

import type { AdminUser } from "@/lib/api-client";
import {
  adminLogin,
  adminLogout,
  adminSwitchOrganization,
  fetchAdminMe,
  setOnTenancyScopeChanged,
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
  // Mirrors `admin` for synchronous comparisons inside callbacks (avoids stale
  // closures when reconciling a /admin/me result against the previous scope).
  const adminRef = useRef<AdminUser | null>(null);
  // Guards the tenancy reconciliation so concurrent 409s (several panel queries
  // fail at once) trigger a single session rotation instead of racing each other
  // into a 401 (the second /admin/me would reuse the already-invalidated cookie).
  const reconcilingRef = useRef(false);

  // Apply a /admin/me result. If the org or program changed since the last known
  // state (e.g. the active one became unavailable and the API fell back), clear
  // every cached query/mutation so stale org data is never shown.
  const applyAdmin = useCallback(
    (me: AdminUser | null) => {
      const prev = adminRef.current;
      if (
        prev &&
        me &&
        (prev.organizationId !== me.organizationId || prev.programId !== me.programId)
      ) {
        queryClient.clear();
        queryClient.getMutationCache().clear();
      }
      adminRef.current = me;
      setAdmin(me);
    },
    [queryClient],
  );

  // Restore the session on load. If there is no valid session cookie, /admin/me
  // returns 401 and we stay unauthenticated (the route guard then redirects).
  useEffect(() => {
    let cancelled = false;
    void fetchAdminMe()
      .then((me) => {
        if (!cancelled) applyAdmin(me);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [applyAdmin]);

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

  // A 409 TENANCY_SCOPE_CHANGED means the session's persisted org/program became
  // unavailable mid-flight. Drop every cached query/mutation, re-sync /admin/me
  // (which falls back, persists the new selection, and returns the notice), and
  // return to the Dashboard so no stale org data is shown or written.
  useEffect(() => {
    setOnTenancyScopeChanged(() => {
      if (reconcilingRef.current) return;
      reconcilingRef.current = true;
      queryClient.clear();
      queryClient.getMutationCache().clear();
      void fetchAdminMe()
        .then(applyAdmin)
        .finally(() => {
          reconcilingRef.current = false;
        });
      navigate("/", { replace: true });
    });
    return () => {
      setOnTenancyScopeChanged(null);
    };
  }, [queryClient, navigate, applyAdmin]);

  const login = useCallback(
    async (email: string, password: string) => {
      const result = await adminLogin(email, password);
      if (result.ok) {
        applyAdmin(await fetchAdminMe());
      }
      return result;
    },
    [applyAdmin],
  );

  const logout = useCallback(async () => {
    await adminLogout();
    adminRef.current = null;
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
        applyAdmin(await fetchAdminMe());
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : "switch failed" };
      }
    },
    [queryClient, applyAdmin],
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
