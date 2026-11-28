const esbuild = require("esbuild");
const fs = require("fs");
const path = require("path");

const watch = process.argv.includes("--watch");

const ctx = esbuild.context({
  entryPoints: ["src/extension.ts"],
  bundle: true,
  outfile: "dist/extension.js",
  external: ["vscode"],
  format: "cjs",
  platform: "node",
  target: "node18",
  sourcemap: true,
  logLevel: "info",
});

ctx
  .then(async (build) => {
    if (watch) {
      await build.watch();
    } else {
      await build.rebuild();
      await build.dispose();
      const from = path.join("node_modules", "web-tree-sitter", "web-tree-sitter.wasm");
      fs.copyFileSync(from, path.join("dist", "web-tree-sitter.wasm"));
      const bundlePath = path.join("dist", "extension.js");
      const bundle = fs.readFileSync(bundlePath, "utf8");
      const needle = "var import_meta = {};";
      const shim = 'var import_meta = { url: require("url").pathToFileURL(__filename).href };';
      if (!bundle.includes(needle)) {
        throw new Error("web-tree-sitter import.meta shim point not found");
      }
      fs.writeFileSync(bundlePath, bundle.replace(needle, shim));
    }
  })
  .catch(() => process.exit(1));
