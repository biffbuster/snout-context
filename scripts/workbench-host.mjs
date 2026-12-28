// The Windows launcher owns this pipe. Leave other Workbench processes alone.
import { fileURLToPath } from "node:url";
import { startUiServer } from "../dist/lib.mjs";
const ui = await startUiServer(process.cwd(), {
  port: 0, bin: fileURLToPath(new URL("../dist/snout.mjs", import.meta.url))
});
process.stdout.write(ui.url + "\n");
process.stdin.once("end", () => {
  ui.server.close(() => process.exit(0));
  ui.server.closeAllConnections();
});
process.stdin.resume();
