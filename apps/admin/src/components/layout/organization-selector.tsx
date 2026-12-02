import { useState } from "react";
import { useTranslation } from "react-i18next";

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useAdminAuth } from "@/lib/auth-context";

/**
 * Org + program scope selector. Renders nothing for the common single-org,
 * single-program case; shows an org selector when the admin belongs to multiple
 * orgs, and a program selector when the active org has multiple in-scope
 * programs. Switching rotates the session and clears the panel cache.
 */
export function OrganizationSelector(): JSX.Element | null {
  const { t } = useTranslation();
  const { admin, switchOrganization } = useAdminAuth();
  const [error, setError] = useState<string | null>(null);

  const organizations = admin?.organizations ?? [];
  const organizationId = admin?.organizationId ?? "";
  const programId = admin?.programId ?? "";
  const activeOrg = organizations.find((org) => org.id === organizationId);

  const showOrg = organizations.length > 1;
  const showProgram = (activeOrg?.programs.length ?? 0) > 1;

  if (!showOrg && !showProgram) {
    return null;
  }

  function handleOrgChange(nextOrgId: string): void {
    setError(null);
    void switchOrganization(nextOrgId).then((result) => {
      if (!result.ok) setError(t("organization.switchError"));
    });
  }

  function handleProgramChange(nextProgramId: string): void {
    setError(null);
    void switchOrganization(organizationId, nextProgramId).then((result) => {
      if (!result.ok) setError(t("organization.switchError"));
    });
  }

  return (
    <div className="shrink-0 space-y-3 border-b px-4 py-3">
      {showOrg && (
        <div className="space-y-1">
          <label className="text-xs text-muted-foreground">
            {t("organization.organizationLabel")}
          </label>
          <Select value={organizationId} onValueChange={handleOrgChange}>
            <SelectTrigger className="h-8 w-full text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {organizations.map((org) => (
                <SelectItem key={org.id} value={org.id}>
                  {org.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
      {showProgram && (
        <div className="space-y-1">
          <label className="text-xs text-muted-foreground">{t("organization.programLabel")}</label>
          <Select value={programId} onValueChange={handleProgramChange}>
            <SelectTrigger className="h-8 w-full text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {activeOrg?.programs.map((program) => (
                <SelectItem key={program.id} value={program.id}>
                  {program.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}
