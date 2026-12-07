import { copyFile, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join } from "node:path";
import { root } from "./lib/repo.mjs";

const execFileAsync = promisify(execFile);

const nodeIncludeDirectory = process.config.variables.nodedir
  ? join(process.config.variables.nodedir, "include", "node")
  : join(dirname(process.execPath), "..", "include", "node");

const currentTarget = `${process.platform}-${process.arch}`;
const pdfiumRevision = "chromium/7934";
const targets = {
  "darwin-arm64": {
    archiveName: "pdfium-mac-arm64.tgz",
    archiveUrl:
      "https://github.com/bblanchon/pdfium-binaries/releases/download/chromium/7934/pdfium-mac-arm64.tgz",
    sha256: "24815e8986a85e1ce5553027fc2e038c21d61310665ffdf849625994cc43819c",
    packageName: "pdfium-node-darwin-arm64",
    prebuildName: "darwin-arm64",
    libraryName: "libpdfium.dylib",
    platform: "darwin",
    arch: "arm64",
    linkFlags: ["-undefined", "dynamic_lookup", "-Wl,-rpath,@loader_path"],
    postBuild: async ({ output }) => {
      await execFileAsync("install_name_tool", [
        "-change",
        "./libpdfium.dylib",
        "@loader_path/libpdfium.dylib",
        output,
      ]);
    },
  },
  "linux-x64": {
    archiveName: "pdfium-linux-x64.tgz",
    archiveUrl:
      "https://github.com/bblanchon/pdfium-binaries/releases/download/chromium/7934/pdfium-linux-x64.tgz",
    sha256: "60975aea26c0c6e2f0e0ca3e3c55d184085362f78ac689e4cba2d7d7997920bb",
    packageName: "pdfium-node-linux-x64-gnu",
    prebuildName: "linux-x64-gnu",
    libraryName: "libpdfium.so",
    platform: "linux",
    arch: "x64",
    linkFlags: ["-Wl,-rpath,$ORIGIN"],
    postBuild: async () => {},
  },
};

const target = targets[currentTarget];

if (!target) {
  console.log(`No native PDFium build configured for ${currentTarget}; skipping.`);
  process.exit(0);
}

const packageDirectory = join(root, "packages", target.packageName);
const outputDirectory = join(packageDirectory, "prebuilds", target.prebuildName);
const archiveCache = join(root, ".tmp/pdfium-binaries");
const pdfiumArchive = join(archiveCache, target.archiveName);
const source = join(root, "native/pdfium_node_native.cc");
const output = join(outputDirectory, "pdfium_node_native.node");

await mkdir(archiveCache, { recursive: true });
const pdfiumDirectory = await mkdtemp(join(archiveCache, "verified-"));
try {
  await extractPdfium(pdfiumDirectory);
  await mkdir(outputDirectory, { recursive: true });

  await copyFile(
    join(pdfiumDirectory, "lib", target.libraryName),
    join(outputDirectory, target.libraryName)
  );
  await copyFile(
    join(pdfiumDirectory, "VERSION"),
    join(outputDirectory, "PDFIUM_VERSION")
  );

  await rm(join(outputDirectory, "licenses"), { force: true, recursive: true });
  await execFileAsync("cp", [
    "-R",
    join(pdfiumDirectory, "licenses"),
    join(outputDirectory, "licenses"),
  ]);

  await execFileAsync("c++", [
    "-std=c++17",
    "-shared",
    "-fPIC",
    ...target.linkFlags,
    "-I",
    nodeIncludeDirectory,
    "-I",
    join(pdfiumDirectory, "include"),
    `-DPDFIUM_NODE_PLATFORM="${target.platform}"`,
    `-DPDFIUM_NODE_ARCH="${target.arch}"`,
    `-DPDFIUM_NODE_REVISION="${pdfiumRevision}"`,
    source,
    "-L",
    outputDirectory,
    "-lpdfium",
    "-o",
    output,
  ]);

  await target.postBuild({ output });

  console.log(`Built ${output} with PDFium ${pdfiumRevision}`);
} finally {
  await rm(pdfiumDirectory, { force: true, recursive: true });
}

async function extractPdfium(directory) {
  const archive = join(directory, target.archiveName);
  const cached = await exists(pdfiumArchive);
  if (cached) {
    await copyFile(pdfiumArchive, archive);
  } else {
    await execFileAsync("curl", [
      "--fail", "--silent", "--show-error", "--location",
      "--proto", "=https", "--proto-redir", "=https",
      target.archiveUrl, "--output", archive,
    ]);
  }

  const hash = createHash("sha256");
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  if (hash.digest("hex") !== target.sha256) {
    throw new Error(`PDFium SHA-256 mismatch for ${target.archiveName}.`);
  }

  // Extract only files used by the build and packaged license notices.
  const { stdout: names } = await execFileAsync("tar", ["-tzf", archive]);
  const { stdout: details } = await execFileAsync("tar", ["-tvzf", archive]);
  const entries = names.trimEnd().split("\n");
  const metadata = details.trimEnd().split("\n");
  const files = entries.filter((entry) =>
    entry === "VERSION" ||
    entry === `lib/${target.libraryName}` ||
    /^include\/(?:cpp\/)?[\w]+\.h$/u.test(entry) ||
    /^licenses\/[\w.-]+\.(?:txt|md|ijg)$/u.test(entry)
  );
  if (entries.length !== metadata.length ||
      new Set(entries).size !== entries.length ||
      entries.some((entry, index) =>
        !/^(?:[d-])/u.test(metadata[index]) ||
        (files.includes(entry) && !metadata[index].startsWith("-"))
      ) ||
      !["VERSION", "include/fpdfview.h", `lib/${target.libraryName}`].every((file) => files.includes(file)) ||
      !files.some((file) => file.startsWith("licenses/"))) {
    throw new Error(`Unexpected PDFium archive layout for ${target.archiveName}.`);
  }
  await execFileAsync("tar", ["-xzf", archive, "-C", directory, "--", ...files]);
  if (!cached) await copyFile(archive, pdfiumArchive);
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
