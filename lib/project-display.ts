function normalizeProjectPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "");
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** Every suffix that the single-project resolver can match in this path. */
function* parentSuffixes(path: string): Iterable<string> {
  let separator = path.lastIndexOf("/");
  while (separator > 0) {
    separator = path.lastIndexOf("/", separator - 1);
    if (separator >= 0) yield path.slice(separator + 1);
  }
  yield path;
}

/**
 * Project labels stay short normally, but add parent segments when two projects
 * share a basename. Selection surfaces must resolve them the same way so a
 * project's identity does not change between sidebar, composer and menus.
 */
export function getProjectDisplayName(
  projectPath: string,
  allProjectPaths: readonly string[],
): string {
  const normalized = normalizeProjectPath(projectPath);
  if (!normalized) return projectPath;
  const name = basename(normalized);
  const peers = allProjectPaths.map(normalizeProjectPath).filter((path) => basename(path) === name);
  if (peers.length <= 1) return name;

  for (const suffix of parentSuffixes(normalized)) {
    if (peers.filter((path) => path === suffix || path.endsWith(`/${suffix}`)).length <= 1) return suffix;
  }
  return normalized;
}

export function getProjectDisplayNames(projectPaths: readonly string[]): Map<string, string> {
  // Sidebar and search used to normalize every peer separately for every
  // project. Normalize once and only index suffixes for collisions.
  const paths = projectPaths.map((original) => {
    const normalized = normalizeProjectPath(original);
    return { original, normalized, name: basename(normalized) };
  });
  const groups = new Map<string, string[]>();
  for (const { normalized, name } of paths) {
    if (!name) continue;
    const group = groups.get(name);
    if (group) group.push(normalized);
    else groups.set(name, [normalized]);
  }
  const suffixCounts = new Map<string, number>();
  for (const group of groups.values()) {
    if (group.length === 1) continue;
    for (const path of group) {
      for (const suffix of parentSuffixes(path)) {
        suffixCounts.set(suffix, (suffixCounts.get(suffix) ?? 0) + 1);
      }
    }
  }
  return new Map(paths.map(({ original, normalized, name }) => {
    if (!normalized) return [original, original];
    if (groups.get(name)!.length === 1) return [original, name];
    for (const suffix of parentSuffixes(normalized)) {
      if (suffixCounts.get(suffix) === 1) return [original, suffix];
    }
    return [original, normalized];
  }));
}
