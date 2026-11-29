import { useTranslation } from "react-i18next";
import { Route, Routes } from "react-router-dom";

import { RequireAuth } from "@/components/auth/require-auth";
import { RequirePermission } from "@/components/auth/require-permission";
import { AppLayout } from "@/components/layout/app-layout";
import { ApiKeysPage } from "@/pages/api-keys";
import { ApiTokensPage } from "@/pages/api-tokens";
import { BadgeEditorPage } from "@/pages/badge-editor";
import { BadgesListPage } from "@/pages/badges-list";
import { CampaignBuilderPage } from "@/pages/campaign-builder";
import { CampaignsListPage } from "@/pages/campaigns-list";
import { CoalitionConfigPage } from "@/pages/coalition/config";
import { CoalitionLinkedMembersPage } from "@/pages/coalition/linked-members";
import { CoalitionTransactionsPage } from "@/pages/coalition/transactions";
import { CouponBulkGeneratePage } from "@/pages/coupon-bulk-generate";
import { CouponsListPage } from "@/pages/coupons-list";
import { DashboardPage } from "@/pages/dashboard";
import { ForbiddenPage } from "@/pages/forbidden";
import { BatchDetailPage } from "@/pages/giftcards/batch-detail";
import { BatchWizardPage } from "@/pages/giftcards/batch-wizard";
import { BatchesListPage } from "@/pages/giftcards/batches-list";
import { CardDetailPage } from "@/pages/giftcards/card-detail";
import { TermsEditorPage } from "@/pages/giftcards/terms-editor";
import { TermsListPage } from "@/pages/giftcards/terms-list";
import { LoginPage } from "@/pages/login";
import { MemberDetailPage } from "@/pages/member-detail";
import { MembersListPage } from "@/pages/members-list";
import { PointAdjustmentsPage } from "@/pages/point-adjustments";
import { ProgramSettingsPage } from "@/pages/program-settings";
import { RewardsEditorPage } from "@/pages/rewards/rewards-editor";
import { RewardsListPage } from "@/pages/rewards/rewards-list";
import { RewardsRedemptionsPage } from "@/pages/rewards/rewards-redemptions";
import { SegmentBuilderPage } from "@/pages/segment-builder";
import { SegmentsListPage } from "@/pages/segments-list";
import { TiersListPage } from "@/pages/tiers-list";

export function App(): JSX.Element {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route
        element={
          <RequireAuth>
            <AppLayout />
          </RequireAuth>
        }
      >
        <Route index element={<DashboardPage />} />
        <Route path="/forbidden" element={<ForbiddenPage />} />
        <Route path="/api-tokens" element={<ApiTokensPage />} />
        <Route path="/api-keys" element={<ApiKeysPage />} />
        <Route path="/members" element={<MembersListPage />} />
        <Route path="/members/:id" element={<MemberDetailPage />} />
        <Route path="/point-adjustments" element={<PointAdjustmentsPage />} />
        <Route
          path="/settings"
          element={
            <RequirePermission permission="program.write">
              <ProgramSettingsPage />
            </RequirePermission>
          }
        />
        <Route path="/campaigns" element={<CampaignsListPage />} />
        <Route
          path="/campaigns/new"
          element={
            <RequirePermission permission="campaigns.write">
              <CampaignBuilderPage />
            </RequirePermission>
          }
        />
        <Route
          path="/campaigns/:id/edit"
          element={
            <RequirePermission permission="campaigns.write">
              <CampaignBuilderPage />
            </RequirePermission>
          }
        />
        <Route path="/coupons" element={<CouponsListPage />} />
        <Route
          path="/coupons/generate"
          element={
            <RequirePermission permission="coupons.write">
              <CouponBulkGeneratePage />
            </RequirePermission>
          }
        />
        <Route path="/segments" element={<SegmentsListPage />} />
        <Route
          path="/segments/new"
          element={
            <RequirePermission permission="segments.write">
              <SegmentBuilderPage />
            </RequirePermission>
          }
        />
        <Route
          path="/segments/:id/edit"
          element={
            <RequirePermission permission="segments.write">
              <SegmentBuilderPage />
            </RequirePermission>
          }
        />
        <Route path="/badges" element={<BadgesListPage />} />
        <Route
          path="/badges/new"
          element={
            <RequirePermission permission="badges.write">
              <BadgeEditorPage />
            </RequirePermission>
          }
        />
        <Route
          path="/badges/:id/edit"
          element={
            <RequirePermission permission="badges.write">
              <BadgeEditorPage />
            </RequirePermission>
          }
        />
        <Route path="/tiers" element={<TiersListPage />} />
        <Route path="/rewards" element={<RewardsListPage />} />
        <Route
          path="/rewards/new"
          element={
            <RequirePermission permission="rewards.write">
              <RewardsEditorPage />
            </RequirePermission>
          }
        />
        <Route
          path="/rewards/:id/edit"
          element={
            <RequirePermission permission="rewards.write">
              <RewardsEditorPage />
            </RequirePermission>
          }
        />
        <Route path="/rewards/:id/redemptions" element={<RewardsRedemptionsPage />} />
        <Route path="/coalition" element={<CoalitionConfigPage />} />
        <Route path="/coalition/transactions" element={<CoalitionTransactionsPage />} />
        <Route path="/coalition/members" element={<CoalitionLinkedMembersPage />} />
        <Route path="/giftcards" element={<BatchesListPage />} />
        <Route
          path="/giftcards/batches/new"
          element={
            <RequirePermission permission="giftcards.financial">
              <BatchWizardPage />
            </RequirePermission>
          }
        />
        <Route path="/giftcards/batches/:id" element={<BatchDetailPage />} />
        <Route path="/giftcards/cards/:id" element={<CardDetailPage />} />
        <Route path="/giftcards/terms" element={<TermsListPage />} />
        <Route
          path="/giftcards/terms/new"
          element={
            <RequirePermission permission="giftcardTerms.write">
              <TermsEditorPage />
            </RequirePermission>
          }
        />
        <Route
          path="/giftcards/terms/:id"
          element={
            <RequirePermission permission="giftcardTerms.write">
              <TermsEditorPage />
            </RequirePermission>
          }
        />
      </Route>
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}

function NotFound(): JSX.Element {
  const { t } = useTranslation();
  return (
    <div className="flex h-screen items-center justify-center">
      <div className="text-center">
        <h1 className="text-4xl font-bold">404</h1>
        <p className="mt-2 text-muted-foreground">{t("navigation.pageNotFound")}</p>
        <a href="/" className="mt-4 inline-block text-primary underline">
          {t("navigation.backToDashboard")}
        </a>
      </div>
    </div>
  );
}
