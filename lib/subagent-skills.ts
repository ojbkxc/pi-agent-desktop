import { readFileSync } from "node:fs";
import type { DefaultResourceLoader, InlineExtension, Skill } from "@earendil-works/pi-coding-agent";
import { parseFrontmatter } from "./frontmatter";
import { subagentNameList } from "./subagents";

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Local parity copy of Pi SDK's `formatSkillsForPrompt` (Agent Skills XML format). */
export function formatSkillsForPrompt(
  skills: readonly Skill[],
  fileReadTool: "read" | "bash" | "indirect" = "read",
): string {
  const visibleSkills = skills.filter((s) => !s.disableModelInvocation);
  if (visibleSkills.length === 0) {
    return "";
  }
  const lines = [
    "\n\nThe following skills provide specialized instructions for specific tasks.",
    fileReadTool === "read"
      ? "Use the read tool to load a skill's file when the task matches its description."
      : fileReadTool === "bash"
        ? "Use bash to load a skill's file when the task matches its description."
        : "Load a skill's file when the task matches its description.",
    "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
    "",
    "<available_skills>",
  ];
  for (const skill of visibleSkills) {
    lines.push("  <skill>");
    lines.push(`    <name>${escapeXml(skill.name)}</name>`);
    lines.push(`    <description>${escapeXml(skill.description)}</description>`);
    lines.push(`    <location>${escapeXml(skill.filePath)}</location>`);
    lines.push("  </skill>");
  }
  lines.push("</available_skills>");
  return lines.join("\n");
}

/** One discovery binding and one prompt projection, shared by spawn and reopen. */
export function createSubagentSkillsBinding(options: {
  loadSkills: boolean;
  skills?: readonly string[];
  exactSystemPrompt?: string;
}) {
  // `load_skills: false` wins over a list.
  const names = options.loadSkills && options.skills !== undefined ? subagentNameList(options.skills) : undefined;
  let discovered: Skill[] = [];
  let activeTools: () => readonly string[] = () => [];
  let effectiveExactPrompt = options.exactSystemPrompt;
  const suffix = (): string => {
    if (!options.loadSkills) return "";
    if (names === undefined) {
      // Replace mode keeps the catalog, as pi does under `--system-prompt`.
      const tools = activeTools();
      const reader = tools.includes("read") ? "read" : tools.includes("bash") ? "bash" : undefined;
      return reader ? formatSkillsForPrompt(discovered, reader) : "";
    }
    // Names are only looked up among the skills the SDK discovered, never used as paths.
    return names.map((name) => {
      const skill = discovered.find((item) => item.name === name);
      if (!skill) return `Skill ${JSON.stringify(name)} not found in SDK discovery.`;
      try {
        const { rest } = parseFrontmatter(readFileSync(skill.filePath, "utf8"));
        return `## Skill: ${name}\nLocation: ${skill.filePath}\nBase directory for relative references: ${skill.baseDir}\n\n${rest.trim()}`;
      } catch (error) {
        return `Skill ${JSON.stringify(name)} unreadable at ${skill.filePath}: ${error instanceof Error ? error.message : String(error)}`;
      }
    }).join("\n\n");
  };
  const compose: InlineExtension = {
    name: "pi-web-subagent-skills",
    hidden: true,
    factory: (pi) => {
      pi.on("before_agent_start", (event) => {
        const skillsText = suffix();
        if (!skillsText && options.exactSystemPrompt === undefined) return undefined;
        // pi 1.9 lists the tools scripts can call in the prompt's `codemode` section instead of the
        // codemode tool's description, so a replaced prompt has to carry it: under `codemode.mode`
        // "only" nothing else in the request names them. `event.systemPrompt` already has it.
        const codemode = options.exactSystemPrompt === undefined
          ? undefined
          : event.systemPromptOptions.sections.codemode;
        const base = options.exactSystemPrompt ?? event.systemPrompt;
        const prompt = [base, codemode && `<codemode>\n${codemode}\n</codemode>`, skillsText]
          .filter((part, index) => index === 0 || part)
          .join("\n\n");
        if (options.exactSystemPrompt !== undefined) effectiveExactPrompt = prompt;
        return { systemPrompt: prompt };
      });
    },
  };
  const needsProjection = names !== undefined || options.exactSystemPrompt !== undefined;
  const loaderOptions: Pick<ConstructorParameters<typeof DefaultResourceLoader>[0], "noSkills" | "skillsOverride" | "extensionFactories"> = {
    // Off means pi's `noSkills`, which still keeps the skills an extension provides.
    noSkills: !options.loadSkills,
    ...(options.loadSkills && needsProjection ? {
      skillsOverride: (base) => {
        // Keep SDK collision winners and diagnostics, but hide the catalog in named mode.
        discovered = base.skills;
        return names !== undefined ? { ...base, skills: [] } : base;
      },
    } : {}),
    ...(needsProjection ? { extensionFactories: [compose] } : {}),
  };
  return {
    loaderOptions,
    setActiveToolsGetter(getter: () => readonly string[]) { activeTools = getter; },
    getExactSystemPrompt: options.exactSystemPrompt === undefined ? undefined : () => effectiveExactPrompt!,
  };
}
