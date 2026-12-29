"use client";

import { useI18n } from "@/hooks/useI18n";

interface Props {
  /** Folder the new session will run in; its last segment names the project. */
  cwd?: string | null;
  /** Chats have no project, so they get the chat subtitle. */
  isChat: boolean;
}

/** The empty conversation is a safe, scope-aware starting point, never a
 * second dashboard or a placeholder brand. Project identity is kept separate
 * from the task prompt; chat mode does not expose its hidden workspace path. */
export function NewSessionWelcome({ cwd, isChat }: Props) {
  const { t } = useI18n();
  const project = isChat ? null : cwd?.split(/[\\/]/).filter(Boolean).pop();
  const modeLabel = t(isChat ? "welcome.modeChat" : "welcome.modeProject");

  return (
    <div className="new-session-welcome" data-mode={isChat ? "chat" : "project"}>
      <div className="new-session-welcome-context">
        <svg className="new-session-welcome-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {isChat
            ? <path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H9l-5 2v-5.8a7.5 7.5 0 0 1 7.5-11.2h1a7.5 7.5 0 0 1 7.5 7.5Z" />
            : <path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />}
        </svg>
        <span className="new-session-welcome-mode">{modeLabel}</span>
        {project && (
          <span className="new-session-welcome-project" title={cwd || undefined}>
            {project}
          </span>
        )}
      </div>
      <h1 className="new-session-welcome-title">
        {t(isChat ? "welcome.headingChat" : "welcome.headingProject")}
      </h1>
      <p className="new-session-welcome-subtitle">
        {t(isChat ? "welcome.detailChat" : "welcome.detailProject")}
      </p>
    </div>
  );
}
