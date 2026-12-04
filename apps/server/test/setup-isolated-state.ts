/** First setup file: tests get a per-run state dir and never a real install's. */
import { isolateTestState } from "../../../scripts/test-support/isolated-state.js";
isolateTestState();
