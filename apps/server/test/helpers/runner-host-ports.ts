import { runnerPluginChecker } from "../../src/routes/plugin.js";
import { engineStatusPresentation } from "../../src/agents/engine-update-operations.js";
import {
  readPrivate,
  writeAtomic,
  syncDirectory,
} from "../../src/update-recovery/files.js";
export const hostEnginePorts = {
  runnerPluginChecker,
  engineStatusPresentation,
};
export const hostPrivateState = { readPrivate, writeAtomic, syncDirectory };
