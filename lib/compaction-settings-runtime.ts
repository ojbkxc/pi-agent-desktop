// SDK compatibility is owned by model-runtime. The only writer of app
// compaction preferences stays the existing compaction-settings-api.
import { readCompactionPolicy, writeCompactionPolicy } from "./compaction-settings-api";
import { readGlobalCompactionCatalog } from "./model-runtime";
import type { CompactionSettingsPort } from "./compaction-settings-port";

export const compactionSettingsPort: CompactionSettingsPort = {
  readPolicy: readCompactionPolicy,
  writePolicy: writeCompactionPolicy,
  readGlobalCatalog: readGlobalCompactionCatalog,
};
