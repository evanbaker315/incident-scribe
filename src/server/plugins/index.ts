import { builtinCommands } from "./builtin";
import { actionTracker } from "./examples/actionTracker";
import { runbook } from "./examples/runbook";
import type { Plugin } from "./plugin";

/**
 * The plugins this app runs. To add one, write a file with `definePlugin`
 * (see examples/) and list it here. Try it with `npm run plugins`.
 */
export const plugins: Plugin[] = [builtinCommands, runbook, actionTracker];
