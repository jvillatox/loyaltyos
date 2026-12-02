// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const mockFetchAdminMe = vi.hoisted(() => vi.fn());
const mockAdminLogin = vi.hoisted(() => vi.fn());
const mockAdminLogout = vi.hoisted(() => vi.fn());
const mockAdminSwitchOrganization = vi.hoisted(() => vi.fn());
const mockSetOnUnauthorized = vi.hoisted(() => vi.fn());
const mockSetOnTenancyScopeChanged = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api-client", () => ({
  fetchAdminMe: mockFetchAdminMe,
  adminLogin: mockAdminLogin,
  adminLogout: mockAdminLogout,
  adminSwitchOrganization: mockAdminSwitchOrganization,
  setOnUnauthorized: mockSetOnUnauthorized,
  setOnTenancyScopeChanged: mockSetOnTenancyScopeChanged,
}));

import { RequireAuth } from "../../components/auth/require-auth";
import { AdminAuthProvider, useAdminAuth } from "../auth-context";

const ADMIN = {
  id: "admin-1",
  email: "admin@example.com",
  name: "Admin",
  role: "SUPER_ADMIN",
  locale: "es-MX",
  programId: "prog-1",
};

function Providers({ children }: { children: ReactNode }): JSX.Element {
  return (
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
    </MemoryRouter>
  );
}

function SessionProbe(): JSX.Element {
  const { admin, loading } = useAdminAuth();
  if (loading) return <div>loading</div>;
  if (admin) return <div>admin:{admin.id}</div>;
  return <div>no-session</div>;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("AdminAuthProvider", () => {
  it("restores the session from /admin/me on load", async () => {
    mockFetchAdminMe.mockResolvedValue(ADMIN);

    render(
      <Providers>
        <AdminAuthProvider>
          <SessionProbe />
        </AdminAuthProvider>
      </Providers>,
    );

    expect(await screen.findByText("admin:admin-1")).toBeTruthy();
  });
});

describe("AdminAuthProvider.switchOrganization", () => {
  it("rotates the session, clears the query cache, and refetches the admin", async () => {
    mockFetchAdminMe
      .mockResolvedValueOnce(ADMIN)
      .mockResolvedValueOnce({ ...ADMIN, programId: "prog-2", organizationId: "org-2" });
    mockAdminSwitchOrganization.mockResolvedValue({
      organizationId: "org-2",
      programId: "prog-2",
    });

    const queryClient = new QueryClient();
    queryClient.setQueryData(["members"], [{ id: "stale" }]);

    function SwitchProbe(): JSX.Element {
      const { admin, loading, switchOrganization } = useAdminAuth();
      if (loading) return <div>loading</div>;
      return (
        <div>
          <div>
            admin:{admin?.id}:{admin?.programId}
          </div>
          <button onClick={() => void switchOrganization("org-2", "prog-2")}>switch</button>
        </div>
      );
    }

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <AdminAuthProvider>
            <SwitchProbe />
          </AdminAuthProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText("admin:admin-1:prog-1")).toBeTruthy();

    fireEvent.click(screen.getByText("switch"));

    expect(await screen.findByText("admin:admin-1:prog-2")).toBeTruthy();
    expect(mockAdminSwitchOrganization).toHaveBeenCalledWith("org-2", "prog-2");
    expect(queryClient.getQueryData(["members"])).toBeUndefined();
  });

  it("keeps the current admin when the switch fails", async () => {
    mockFetchAdminMe.mockResolvedValue(ADMIN);
    mockAdminSwitchOrganization.mockRejectedValue(new Error("switch failed"));

    function SwitchProbe(): JSX.Element {
      const { admin, loading, switchOrganization } = useAdminAuth();
      if (loading) return <div>loading</div>;
      return (
        <div>
          <div>admin:{admin?.id}</div>
          <button
            onClick={() => {
              void switchOrganization("org-2", "prog-2");
            }}
          >
            switch
          </button>
        </div>
      );
    }

    render(
      <Providers>
        <AdminAuthProvider>
          <SwitchProbe />
        </AdminAuthProvider>
      </Providers>,
    );

    expect(await screen.findByText("admin:admin-1")).toBeTruthy();
    fireEvent.click(screen.getByText("switch"));
    // The failed switch must not clear the admin, and /admin/me is not refetched.
    expect(await screen.findByText("admin:admin-1")).toBeTruthy();
    expect(mockFetchAdminMe).toHaveBeenCalledTimes(1);
  });
});

describe("AdminAuthProvider.tenancyScopeChanged", () => {
  it("clears the cache and refetches /admin/me when a 409 TENANCY_SCOPE_CHANGED fires", async () => {
    mockFetchAdminMe.mockResolvedValueOnce(ADMIN).mockResolvedValueOnce({
      ...ADMIN,
      organizationId: "org-2",
      programId: "prog-2",
      notice: "ORG_UNAVAILABLE",
    });

    const queryClient = new QueryClient();
    queryClient.setQueryData(["members"], [{ id: "stale" }]);

    function ScopeProbe(): JSX.Element {
      const { admin, loading } = useAdminAuth();
      if (loading) return <div>loading</div>;
      return (
        <div>
          admin:{admin?.programId}:{admin?.notice ?? "none"}
        </div>
      );
    }

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <AdminAuthProvider>
            <ScopeProbe />
          </AdminAuthProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText("admin:prog-1:none")).toBeTruthy();
    expect(queryClient.getQueryData(["members"])).toBeDefined();

    // Simulate a 409 TENANCY_SCOPE_CHANGED: invoke the handler the provider
    // registered through the api-client bridge.
    const handler = mockSetOnTenancyScopeChanged.mock.calls.at(-1)?.[0] as (() => void) | undefined;
    expect(handler).toBeTypeOf("function");
    handler?.();

    expect(await screen.findByText("admin:prog-2:ORG_UNAVAILABLE")).toBeTruthy();
    expect(queryClient.getQueryData(["members"])).toBeUndefined();
    expect(mockFetchAdminMe).toHaveBeenCalledTimes(2);
  });
});

describe("RequireAuth", () => {
  it("redirects to /login when there is no session", async () => {
    mockFetchAdminMe.mockResolvedValue(null);

    render(
      <MemoryRouter initialEntries={["/"]}>
        <QueryClientProvider client={new QueryClient()}>
          <AdminAuthProvider>
            <Routes>
              <Route path="/login" element={<div>login-page</div>} />
              <Route
                path="/"
                element={
                  <RequireAuth>
                    <div>protected</div>
                  </RequireAuth>
                }
              />
            </Routes>
          </AdminAuthProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText("login-page")).toBeTruthy();
    expect(screen.queryByText("protected")).toBeNull();
  });

  it("renders children when the session is valid", async () => {
    mockFetchAdminMe.mockResolvedValue(ADMIN);

    render(
      <MemoryRouter initialEntries={["/"]}>
        <QueryClientProvider client={new QueryClient()}>
          <AdminAuthProvider>
            <Routes>
              <Route path="/login" element={<div>login-page</div>} />
              <Route
                path="/"
                element={
                  <RequireAuth>
                    <div>protected</div>
                  </RequireAuth>
                }
              />
            </Routes>
          </AdminAuthProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText("protected")).toBeTruthy();
  });
});
