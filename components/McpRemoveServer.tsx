"use client";

import { useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import type { McpServerInfo } from "@/lib/api-types";
import { shortenPath } from "@/lib/display-path";
import { revealHiddenCharacters } from "@/lib/mcp-server-display";
import { ChatConfirmDialog } from "./ChatConfirmDialog";
import { ConfigButton } from "./SettingsUi";

interface Props {
  server: Pick<McpServerInfo, "name" | "scope" | "sourcePath" | "configKey">;
  disabled: boolean;
  removing: boolean;
  describedBy?: string;
  onRemove: () => void;
}

/** Read-only until Confirm. Never put command arguments, URLs, or credentials in the preview. */
export function McpRemoveServer({ server, disabled, removing, describedBy, onRemove }: Props) {
  const { t } = useI18n();
  const identity = JSON.stringify([server.scope, server.name, server.sourcePath, server.configKey]);
  const [previewed, setPreviewed] = useState<string | null>(null);
  // An updated entry, file or write permission needs a fresh review, not an
  // open confirmation that suddenly points at something else.
  if (previewed !== null && (previewed !== identity || disabled)) setPreviewed(null);
  const reviewing = previewed === identity && !disabled;
  return (
    <>
      <ConfigButton
        variant="danger"
        size="small"
        disabled={disabled}
        aria-describedby={describedBy}
        onClick={() => setPreviewed(identity)}
      >
        {removing ? t("i18n.removing") : t("i18n.remove")}
      </ConfigButton>
      {reviewing && createPortal(
        <ChatConfirmDialog
          title={t("mcp.removePreviewTitle")}
          subject={t("mcp.removePreviewTarget", {
            name: revealHiddenCharacters(server.name),
            path: revealHiddenCharacters(shortenPath(server.sourcePath)),
          })}
          body={t("mcp.removePreviewBody", {
            scope: t(server.scope === "project" ? "skills.scope.project" : "skills.scope.global"),
          })}
          confirmLabel={t("i18n.remove")}
          cancelLabel={t("i18n.cancel")}
          danger
          onCancel={() => setPreviewed(null)}
          onConfirm={() => {
            setPreviewed(null);
            onRemove();
          }}
        />,
        // Settings has a transformed entry animation; anchor the fixed overlay to the viewport.
        document.body,
      )}
    </>
  );
}
