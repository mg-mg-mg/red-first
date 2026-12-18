// Child process entry used by the pull-the-plug crash test.
// It runs the real CLI against the offline harness rooted at the current directory.
import { cmdShift } from "../../src/cli.js";
import { makeOffline, setOfflineEnv } from "./offline.js";

const o = makeOffline({ root: process.cwd() });
setOfflineEnv(o, process.env["RED_FIRST_TEST_MODE"] ?? "ok");
const code = await cmdShift(process.argv.slice(2), o.deps);
process.exit(code);
