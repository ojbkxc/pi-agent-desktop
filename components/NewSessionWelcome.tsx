"use client";

import { useI18n } from "@/hooks/useI18n";

interface Props {
  /** Folder the new session will run in; its last segment names the project. */
  cwd?: string | null;
  /** Chats have no project, so they get the chat subtitle. */
  isChat: boolean;
}

/** Keep the next action visible while retaining the project's context. */
export function NewSessionWelcome({ cwd, isChat }: Props) {
  const { t } = useI18n();
  const project = cwd?.split(/[\\/]/).filter(Boolean).pop();

  return (
    <div className="new-session-welcome">
      <h1 className="new-session-welcome-title">{t("welcome.title")}</h1>
      <p className="new-session-welcome-subtitle">
        {isChat || !project
          ? t("welcome.subtitleChat")
          : t("welcome.subtitleProject", { project })}
      </p>
    </div>
  );
}
