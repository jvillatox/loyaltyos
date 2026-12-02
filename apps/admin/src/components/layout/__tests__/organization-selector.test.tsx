// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ChangeEvent, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  admin: null as unknown,
}));
const mockSwitchOrganization = vi.hoisted(() => vi.fn());

vi.mock("@/lib/auth-context", () => ({
  useAdminAuth: () => ({
    admin: state.admin,
    switchOrganization: mockSwitchOrganization,
  }),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

// Minimal native-<select> stand-in for the shadcn Select so tests can drive
// onValueChange without a Radix portal.
vi.mock("@/components/ui/select", async () => {
  const React = await import("react");
  return {
    Select: (props: {
      value: string;
      onValueChange: (value: string) => void;
      children: ReactNode;
    }) =>
      React.createElement(
        "select",
        {
          value: props.value,
          onChange: (e: ChangeEvent<HTMLSelectElement>) => {
            props.onValueChange(e.target.value);
          },
        },
        props.children,
      ),
    SelectTrigger: () => null,
    SelectValue: () => null,
    SelectContent: (props: { children: ReactNode }) =>
      React.createElement(React.Fragment, null, props.children),
    SelectItem: (props: { value: string; children: ReactNode }) =>
      React.createElement("option", { value: props.value }, props.children),
  };
});

import { OrganizationSelector } from "../organization-selector";

function admin(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "admin-1",
    organizationId: "org-1",
    programId: "prog-1",
    organizations: [
      {
        id: "org-1",
        name: "Acme",
        role: "SUPER_ADMIN",
        programs: [{ id: "prog-1", name: "Loyalty" }],
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  mockSwitchOrganization.mockResolvedValue({ ok: true });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  state.admin = null;
});

describe("OrganizationSelector", () => {
  it("renders nothing for a single org with a single program", () => {
    state.admin = admin({});
    const { container } = render(<OrganizationSelector />);
    expect(container.innerHTML).toBe("");
  });

  it("renders an org selector for multiple organizations", () => {
    state.admin = admin({
      organizations: [
        {
          id: "org-1",
          name: "Acme",
          role: "SUPER_ADMIN",
          programs: [{ id: "prog-1", name: "Loyalty" }],
        },
        {
          id: "org-2",
          name: "Beta",
          role: "OPERATOR",
          programs: [{ id: "prog-2", name: "Beta Loyalty" }],
        },
      ],
    });
    render(<OrganizationSelector />);
    expect(screen.getByText("organization.organizationLabel")).toBeTruthy();
    expect(screen.queryByText("organization.programLabel")).toBeNull();
    expect(screen.getAllByRole("combobox")).toHaveLength(1);
  });

  it("renders a program selector when the active org has multiple programs", () => {
    state.admin = admin({
      organizations: [
        {
          id: "org-1",
          name: "Acme",
          role: "SUPER_ADMIN",
          programs: [
            { id: "prog-1", name: "Loyalty" },
            { id: "prog-2", name: "Beta" },
          ],
        },
      ],
    });
    render(<OrganizationSelector />);
    expect(screen.getByText("organization.programLabel")).toBeTruthy();
    expect(screen.queryByText("organization.organizationLabel")).toBeNull();
    expect(screen.getAllByRole("combobox")).toHaveLength(1);
  });

  it("switches organization with the selected org id", () => {
    state.admin = admin({
      organizations: [
        {
          id: "org-1",
          name: "Acme",
          role: "SUPER_ADMIN",
          programs: [{ id: "prog-1", name: "Loyalty" }],
        },
        {
          id: "org-2",
          name: "Beta",
          role: "OPERATOR",
          programs: [{ id: "prog-2", name: "Beta Loyalty" }],
        },
      ],
    });
    render(<OrganizationSelector />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "org-2" } });
    expect(mockSwitchOrganization).toHaveBeenCalledWith("org-2");
  });

  it("switches program with the active org id and selected program id", () => {
    state.admin = admin({
      organizations: [
        {
          id: "org-1",
          name: "Acme",
          role: "SUPER_ADMIN",
          programs: [
            { id: "prog-1", name: "Loyalty" },
            { id: "prog-2", name: "Beta" },
          ],
        },
      ],
    });
    render(<OrganizationSelector />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "prog-2" } });
    expect(mockSwitchOrganization).toHaveBeenCalledWith("org-1", "prog-2");
  });
});
