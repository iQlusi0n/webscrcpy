/**
 * Compiles the server, with the browser bundle from dist/public embedded, into one executable.
 * The one place the compile flags live: package.json, the Dockerfile and the release workflow
 * all come through here. `--asset-naming` is not optional: static.ts finds the embedded files by
 * their plain names.
 *
 *   bun run scripts/build-binary.ts [--target=bun-linux-arm64] [--outfile=dist/webscrcpy]
 */
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    /** a Bun cross-compile target; omitted: the machine this runs on */
    target: { type: "string" },
    outfile: { type: "string", default: "dist/webscrcpy" },
  },
});

const command = [
  process.execPath,
  "build",
  "--compile",
  "--minify",
  "--asset-naming=[name].[ext]",
  ...(values.target ? [`--target=${values.target}`] : []),
  "src/server/index.ts",
  // a second entry point: workerGraph.ts starts it as a worker thread, by this file's name
  "src/server/callaudio/graphWorker.ts",
  "--outfile",
  values.outfile,
];
const { exitCode } = Bun.spawnSync(command, { stdio: ["inherit", "inherit", "inherit"] });
process.exit(exitCode);
