import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// Bundles the CLI into one self-updating file named by a hash of its contents,
// so a release only changes installed copies when the CLI itself changed.
// Builds update from the repository that published them, so forks stay on
// their own releases.
const repository = process.env.GITHUB_REPOSITORY || "lordbagel42/agent-tools";
const releaseUrl = `https://github.com/${repository}/releases/download/files-cli`;
const placeholder = "FILES_BUILD_PLACEHOLDER";
const output = new URL("./dist/release/", import.meta.url);
const result = await build({
  absWorkingDir: fileURLToPath(new URL(".", import.meta.url)),
  entryPoints: ["src/cli.js"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22.12",
  write: false,
  define: {
    FILES_BUILD: JSON.stringify(placeholder),
    FILES_MANIFEST_URL: JSON.stringify(`${releaseUrl}/manifest.json`),
  },
});
const bundle = result.outputFiles[0].text;
const id = createHash("sha256").update(bundle).digest("hex").slice(0, 12);
const code = Buffer.from(bundle.replaceAll(placeholder, id));
const file = `files-${id}.mjs`;
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
await writeFile(new URL(file, output), code, { mode: 0o755 });
const installer = await readFile(new URL("./install.sh", import.meta.url));
await writeFile(
  new URL("install.sh", output),
  installer
    .toString()
    .replaceAll(
      "https://github.com/lordbagel42/agent-tools/releases/download/files-cli",
      releaseUrl,
    ),
  { mode: 0o755 },
);
const manifest = {
  build: id,
  file,
  sha256: createHash("sha256").update(code).digest("hex"),
  size: code.length,
};
await writeFile(
  new URL("manifest.json", output),
  JSON.stringify(manifest, null, 2) + "\n",
);
process.stdout.write(`${file}\n`);
