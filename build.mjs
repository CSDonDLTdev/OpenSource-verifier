import { build } from "esbuild";

// Both entry points compile from the same source. The browser build excludes
// Node.js modules, and esbuild drops server functions unused by mountVerifier.
const [browser] = await Promise.all([
  build({
    stdin: {
      contents: 'import { mountVerifier } from "./src/verifier"; mountVerifier();',
      resolveDir: process.cwd(),
    },
    bundle: true,
    minify: true,
    jsx: "automatic",
    metafile: true,
    outfile: "dist/browser.js",
    plugins: [{
      name: "server-only-modules",
      setup(build) {
        build.onResolve({ filter: /^(node:|react-dom\/server$|viem$)/ }, ({ path }) => ({
          path,
          external: true,
          sideEffects: false,
        }));
      },
    }],
  }),
  build({
    stdin: {
      contents: 'import { startServer } from "./src/verifier"; startServer();',
      resolveDir: process.cwd(),
    },
    bundle: true,
    platform: "node",
    target: "node20",
    jsx: "automatic",
    outfile: "dist/server.js",
  }),
]);

if (Object.values(browser.metafile.outputs).some(({ imports }) => imports.length)) {
  throw new Error("The browser bundle must not import server modules.");
}

