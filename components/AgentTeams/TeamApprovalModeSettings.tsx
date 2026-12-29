"use client";

import { useEffect, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { AppSelect } from "@/components/AppSelect";
import type { TeamPlanApprovalMode } from "@/lib/agent-teams-settings";

interface TeamSettingsView {
  planApprovalMode: TeamPlanApprovalMode;
  source: "env" | "settings" | "default";
  envOverride: TeamPlanApprovalMode | null;
  envName: string;
}

/**
 * 团队计划审批模式设置（review vs auto，默认 review）。
 * 数据来自 GET/PUT /api/teams/settings。
 */
export function TeamApprovalModeSettings() {
  const { t } = useI18n();
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState<TeamSettingsView | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch("/api/teams/settings", { cache: "no-store" });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const payload = (await response.json()) as TeamSettingsView;
        if (!cancelled) {
          setView(payload);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleChange = async (nextMode: string) => {
    if (nextMode !== "review" && nextMode !== "auto") return;
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const response = await fetch("/api/teams/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ planApprovalMode: nextMode }),
      });
      const payload = (await response.json().catch(() => null)) as
        | (TeamSettingsView & { error?: string })
        | null;
      if (!response.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`);
      if (payload) setView(payload);
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  if (loading) return <p className="scheduled-hint">{t("teams.approval.loading")}</p>;
  if (!view) {
    return (
      <p className="scheduled-error" role="alert">
        {error ?? t("teams.approval.loadFailed")}
      </p>
    );
  }

  const lockedByEnv = view.source === "env";

  return (
    <div className="team-approval-settings" data-testid="team-approval-settings">
      <p className="scheduled-hint">{t("teams.approval.hint")}</p>
      <div className="team-approval-row">
        <AppSelect
          aria-label={t("teams.approval.heading")}
          value={view.planApprovalMode}
          onValueChange={(value) => void handleChange(value)}
          disabled={saving || lockedByEnv}
          options={[
            { value: "review", label: t("teams.approval.mode.review") },
            { value: "auto", label: t("teams.approval.mode.auto") },
          ]}
        />
        {lockedByEnv && (
          <span className="team-quota-source team-quota-source--env">
            {t("teams.approval.envOverride", { env: view.envName })}
          </span>
        )}
        {saved && !lockedByEnv && (
          <span className="team-quota-saved" role="status">
            {t("teams.approval.saved")}
          </span>
        )}
      </div>
      {error && (
        <p className="team-quota-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
