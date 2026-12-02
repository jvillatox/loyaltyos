import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Outlet } from "react-router-dom";

import { Button } from "@/components/ui/button";
import { useAdminAuth } from "@/lib/auth-context";

import { AICompanion } from "../ai/AICompanion";
import { Sidebar } from "./sidebar";

export function AppLayout(): JSX.Element {
  const { t } = useTranslation();
  const { admin } = useAdminAuth();
  const [dismissedNotice, setDismissedNotice] = useState<string | null>(null);

  const notice = admin?.notice ?? null;
  const noticeKey = notice
    ? `${notice}:${admin?.organizationId ?? ""}:${admin?.programId ?? ""}`
    : null;

  let noticeText: string | null = null;
  if (notice === "ORG_UNAVAILABLE") {
    const name = admin?.organizations?.find((org) => org.id === admin.organizationId)?.name ?? "";
    noticeText = t("organization.orgUnavailable", { name });
  } else if (notice === "PROGRAM_UNAVAILABLE") {
    const activeOrg = admin?.organizations?.find((org) => org.id === admin.organizationId);
    const name = activeOrg?.programs.find((program) => program.id === admin?.programId)?.name ?? "";
    noticeText = t("organization.programUnavailable", { name });
  }

  const showNotice = notice != null && noticeText != null && noticeKey !== dismissedNotice;

  return (
    <div className="flex min-h-screen">
      <Sidebar />
      <main className="ml-64 flex-1 p-8">
        {showNotice && (
          <div className="mb-6 flex items-center justify-between gap-4 rounded-md border bg-muted px-4 py-3 text-sm">
            <span>{noticeText}</span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setDismissedNotice(noticeKey);
              }}
            >
              {t("organization.dismiss")}
            </Button>
          </div>
        )}
        <Outlet />
      </main>
      <AICompanion />
    </div>
  );
}
