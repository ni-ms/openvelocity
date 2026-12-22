// Serves the UI to the desktop window. By default this is the optimised build, the same code a
// released app runs. With OV_HOT=1 it is Vite's development server, which reloads as you edit.
import { build, createServer, preview } from "vite";

if (process.env.OV_HOT) {
  await (await createServer()).listen();
} else {
  await build({ logLevel: "warn" });
  await preview({ preview: { port: 1420, strictPort: true } });
}
console.log("UI ready on http://localhost:1420");
