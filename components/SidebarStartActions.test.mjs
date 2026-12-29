import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url,{jsx:{runtime:"automatic"},tsconfigPaths:true});
const { SidebarStartActions } = await jiti.import("./SidebarStartActions.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
function render(props, locale="en") {
  return renderToStaticMarkup(React.createElement(I18nProvider,{initialLocale:locale},
    React.createElement(SidebarStartActions,{onCreate:()=>{},chatCwd:null,project:null,...props})));
}
test("chat and project starts are explicit and localized", () => {
  const props={chatCwd:"/server/chatroot",project:{cwd:"/project/worktree",name:"Workshop"}};
  const html=render(props);
  assert.match(html,/sidebar-start-chat[^>]*>.*New chat/s);
  assert.match(html,/sidebar-start-project[^>]*title="New session in \/project\/worktree"/);
  assert.match(html,/New session in Workshop/);
  for(const locale of ["zh-CN","zh-TW"]) {
    const localized=render(props,locale);
    assert.match(localized,/Workshop/);
    assert.doesNotMatch(localized,/sidebar\.newChatTitle|sidebar\.newSessionInProject/);
  }
});
test("no chat root cannot fall through to the selected project; no project omits that action", () => {
  assert.match(render({project:{cwd:"/project",name:"Project"}}),/sidebar-start-chat[^>]*disabled=""/);
  assert.doesNotMatch(render({chatCwd:"/server/chatroot"}),/class="sidebar-header-row sidebar-start-project"/);
});
test("session sidebar delegates explicit path and kind to the existing new-session path", async () => {
  const source=await readFile(new URL("./SessionSidebar.tsx",import.meta.url),"utf8");
  assert.match(source,/<SidebarStartActions[\s\S]*?chatCwd=\{chatWorkspaceCwd\}[\s\S]*?cwd: selectedCwd[\s\S]*?onCreate=\{handleNewSession\}/);
  assert.match(source,/!archivedProjectRoots\.has\(projectRootFor\(selectedCwd\) \?\? selectedCwd\)/);
  const actions=await readFile(new URL("./SidebarStartActions.tsx",import.meta.url),"utf8");
  assert.match(actions,/if \(chatCwd\) onCreate\(chatCwd, "chat"\)/);
  assert.match(actions,/onCreate\(project\.cwd, "project"\)/);
});
