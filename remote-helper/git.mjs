import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { promisify, TextDecoder } from "node:util";

export const GIT_DIFF_PROTOCOL = 1;
const exec = promisify(execFile);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const patchLimit = 2 * 1024 * 1024;
const listLimit = 4 * 1024 * 1024;
const conflictCodes = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);
const scopes = ["all", "unstaged", "staged", "untracked", "branch"];
const diffOptions = [
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--no-relative",
  "--submodule=short",
  "--ignore-submodules=none",
  "--find-renames",
];

function gitError(code, message) {
  return Object.assign(new Error(message), { code });
}

async function git(
  cwd,
  args,
  { config = [], accept = [], maxBuffer = listLimit } = {},
) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  Object.assign(env, {
    LANG: "C",
    LC_ALL: "C",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
  });
  try {
    const { stdout } = await exec(
      "git",
      [
        "--no-pager",
        "--literal-pathspecs",
        "-c",
        "core.fsmonitor=false",
        ...config,
        ...args,
      ],
      {
        cwd,
        env,
        encoding: "buffer",
        maxBuffer,
        timeout: 10000,
        windowsHide: true,
      },
    );
    return stdout;
  } catch (error) {
    if (accept.includes(error.code)) return error.stdout;
    if (error.code === "ENOENT")
      throw gitError(
        "GIT_MISSING",
        "Git must be installed on the repository host.",
      );
    if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
      throw gitError("GIT_TOO_LARGE", "Git returned too much data to display.");
    if (error.killed)
      throw gitError(
        "GIT_TIMEOUT",
        "Git did not respond in time. Refresh to try again.",
      );
    throw gitError(
      "GIT_ERROR",
      error.stderr?.toString().trim() || "Git could not read this repository.",
    );
  }
}

function gitPaths(buffer) {
  try {
    return utf8.decode(buffer).split("\0").slice(0, -1);
  } catch {
    throw gitError(
      "GIT_PATH_ENCODING",
      "This repository has changed paths that are not valid UTF-8.",
    );
  }
}

// Worktree access can apply configured clean/process filters. This viewer
// disables executable filters and fsmonitor for every read-only comparison.
async function safeFilterConfig(repository) {
  const keys = await git(
    repository,
    [
      "config",
      "--null",
      "--name-only",
      "--get-regexp",
      "^filter\\..*\\.(clean|process|required)$",
    ],
    { accept: [1] },
  );
  return [...new Set(gitPaths(keys))].flatMap((key) => [
    "-c",
    `${key}=${key.endsWith(".required") ? "false" : ""}`,
  ]);
}

function validateComparison(scope, base) {
  if (!scopes.includes(scope))
    throw gitError("GIT_SCOPE", "Choose a valid Git comparison.");
  if (
    scope === "branch" &&
    (typeof base !== "string" || !base || base.includes("\0"))
  )
    throw gitError(
      "GIT_BASE",
      "A base revision is required for branch comparisons.",
    );
}

function validateFile(file) {
  if (
    typeof file !== "string" ||
    !file ||
    file.includes("\0") ||
    path.posix.isAbsolute(file) ||
    (process.platform === "win32" && file.includes("\\")) ||
    file.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw gitError("GIT_PATH", "Choose a repository-relative file path.");
}

export async function gitRoot(directory) {
  const output = await git(directory, ["rev-parse", "--show-toplevel"]);
  return realpath(output.toString().replace(/\r?\n$/, ""));
}

async function branchComparison(repository, base) {
  const output = await git(repository, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${base}^{commit}`,
  ]);
  return `${output.toString().trim()}...HEAD`;
}

function statusChanges(fields, wanted) {
  const entries = [];
  const add = (scope, status, file, previousPath) => {
    if (wanted === "all" || wanted === scope)
      entries.push({ scope, status, path: file, previousPath });
  };
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    const status = field.slice(0, 2);
    const [index, worktree] = status;
    const file = field.slice(3);
    const previousPath = /[RC]/.test(status) ? fields[++i] : undefined;
    if (status === "??") add("untracked", "A", file);
    else if (conflictCodes.has(status)) add("unstaged", "U", file);
    else {
      if (index !== " ")
        add(
          "staged",
          index,
          file,
          /[RC]/.test(index) ? previousPath : undefined,
        );
      if (worktree !== " ")
        add(
          "unstaged",
          worktree,
          file,
          /[RC]/.test(worktree) ? previousPath : undefined,
        );
    }
  }
  return entries;
}

function branchChanges(fields) {
  const entries = [];
  for (let i = 0; i < fields.length;) {
    const status = fields[i++][0];
    const previousPath = /[RC]/.test(status) ? fields[i++] : undefined;
    entries.push({ scope: "branch", status, path: fields[i++], previousPath });
  }
  return entries;
}

export async function gitChanges(repository, { scope = "all", base }) {
  validateComparison(scope, base);
  const ref = git(repository, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
    accept: [1],
  });
  const compare =
    scope === "branch" ? branchComparison(repository, base) : Promise.resolve();
  const [branch, comparison, config] = await Promise.all([
    ref,
    compare,
    safeFilterConfig(repository),
  ]);
  const raw = comparison
    ? await git(
        repository,
        ["diff", ...diffOptions, "--name-status", "-z", comparison, "--"],
        { config },
      )
    : await git(
        repository,
        [
          "status",
          "--porcelain=v1",
          "-z",
          "--untracked-files=all",
          "--ignore-submodules=none",
          "--renames",
        ],
        { config },
      );
  const fields = gitPaths(raw);
  return {
    repository,
    branch: branch.toString().trim() || null,
    entries: comparison ? branchChanges(fields) : statusChanges(fields, scope),
  };
}

export async function gitPatch(
  repository,
  { scope, base, file, previousPath, status },
) {
  validateComparison(scope, base);
  if (scope === "all")
    throw gitError("GIT_SCOPE", "Pick a file from a Git change group.");
  validateFile(file);
  if (previousPath !== undefined) validateFile(previousPath);
  const config = await safeFilterConfig(repository);
  const args = [
    "diff",
    ...diffOptions,
    "--unified=3",
    "--src-prefix=a/",
    "--dst-prefix=b/",
  ];
  if (scope === "untracked") {
    // Git diffs the symlink itself. Resolve only the parent so a replaced
    // directory cannot redirect an untracked comparison outside the repo.
    const parent = await realpath(path.dirname(path.join(repository, file)));
    const relative = path.relative(repository, parent);
    if (
      relative === ".." ||
      relative.startsWith(".." + path.sep) ||
      path.isAbsolute(relative)
    )
      throw gitError(
        "GIT_PATH",
        "This file's parent is outside the repository.",
      );
    args.push(
      "--no-index",
      "--",
      "/dev/null",
      path.join(parent, path.basename(file)),
    );
  } else {
    if (scope === "branch") args.push(await branchComparison(repository, base));
    if (scope === "staged") args.push("--cached");
    if (scope === "unstaged" && status === "U") args.push("--ours");
    args.push("--", file);
    if (previousPath && previousPath !== file) args.push(previousPath);
  }
  let bytes;
  try {
    bytes = await git(repository, args, {
      config,
      accept: scope === "untracked" ? [1] : [],
      maxBuffer: patchLimit,
    });
  } catch (error) {
    if (error.code === "GIT_TOO_LARGE") return { kind: "large" };
    throw error;
  }
  let patch;
  try {
    patch = utf8.decode(bytes);
  } catch {
    return { kind: "binary" };
  }
  if (/^Binary files .* differ\r?$/m.test(patch)) return { kind: "binary" };
  if (patch.split("\n", 8002).length > 8001) return { kind: "large" };
  return { kind: "patch", patch };
}
