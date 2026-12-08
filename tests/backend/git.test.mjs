import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Engine } from "../../remote-helper/engine.mjs";
import { Host } from "../../remote-helper/host.mjs";
import { parseArgs } from "../../scripts/islet.mjs";

const exec = promisify(execFile);

test("diff CLI targets one repository, scope and literal path", () => {
  const request = parseArgs(
    ["diff", "--scope", "staged", "--file", "-[draft].ts", "--", "src folder"],
    "/tmp",
  );
  assert.deepEqual(request.roots, [
    { hostId: "local", path: "/tmp/src folder" },
  ]);
  assert.deepEqual(request.diff, {
    scope: "staged",
    base: undefined,
    file: "-[draft].ts",
  });
  assert.equal(request.newWindow, true);
  const remote = parseArgs([
    "diff",
    "--scope",
    "branch",
    "--base",
    "main",
    "--window",
    "workspace-1",
    "ssh://user@repo-host:2222/opt/project%20one",
  ]);
  assert.equal(remote.newWindow, false);
  assert.deepEqual(remote.roots[0], {
    hostId: "ssh:user@repo-host:2222",
    target: "user@repo-host",
    port: 2222,
    path: "/opt/project one",
  });
  assert.throws(
    () => parseArgs(["diff", "--scope", "branch", "."]),
    /requires|is required/,
  );
  assert.throws(
    () => parseArgs(["diff", "--file", "../private", "."]),
    /relative/,
  );
  assert.throws(() => parseArgs(["diff", ".", "/other"]), /one repository/);
  assert.equal(parseArgs(["open", "file.txt"]).operation, "open");
});

test("Git operations preserve index, worktree and branch scope through the authorized host", async (t) => {
  const directory = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "islet-git-")),
  );
  const repository = path.join(directory, "repo space");
  const clientId = "reviewer";
  const engine = new Engine({ dataDir: path.join(directory, "data") });
  t.after(async () => {
    await engine.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  await fs.mkdir(repository);
  const git = async (...args) =>
    (await exec("git", args, { cwd: repository })).stdout.trim();
  const write = (file, contents) =>
    fs.writeFile(path.join(repository, file), contents);
  await git("init");
  await git("config", "user.name", "Islet fixture");
  await git("config", "user.email", "fixture@example.invalid");
  await git("config", "commit.gpgsign", "false");
  await write("literal [x].ts", "const quality = 1;\n");
  await write("remove.txt", "removed content\n");
  await write("rename old.txt", "unchanged rename\n");
  await write("image.bin", Buffer.from([0, 1, 2, 3]));
  await write("unchanged.txt", "keep\n");
  await git("add", ".");
  await git("commit", "-m", "Base");
  const base = await git("rev-parse", "HEAD");
  await write("literal [x].ts", "const quality = 2;\n");
  await git("add", ".");
  await git("commit", "-m", "Branch change");
  await write("literal [x].ts", "const quality = 3;\n");
  await git("mv", "rename old.txt", "rename new.txt");
  await git("add", "literal [x].ts");
  await write("literal [x].ts", "const quality = 4;\n");
  await write("image.bin", Buffer.from([0, 9, 8, 7]));
  await fs.rm(path.join(repository, "remove.txt"));
  await write("new\tfile.txt", "new contents");
  await write("empty.txt", "");
  await fs.mkdir(path.join(repository, "subfolder"));
  const operations = (operation, payload = {}) =>
    engine.request(operation, { path: repository, clientId, ...payload });
  await assert.rejects(operations("git.changes"), {
    code: "OUTSIDE_WORKSPACE",
  });
  await operations("root.open", { path: path.join(repository, "subfolder") });
  await assert.rejects(
    operations("git.changes", { path: path.join(repository, "subfolder") }),
    {
      code: "OUTSIDE_WORKSPACE",
    },
  );
  await operations("root.open");
  await assert.rejects(
    operations("git.changes", { clientId: "different-client" }),
    {
      code: "OUTSIDE_WORKSPACE",
    },
  );
  const index = await fs.readFile(path.join(repository, ".git/index"));
  const result = await operations("git.changes");
  const entry = (scope, name) => {
    const change = result.entries.find(
      (item) => item.scope === scope && item.path === name,
    );
    assert.ok(change, `${scope} entry: ${name}`);
    return change;
  };
  const diff = ({ path: file, ...change }) =>
    operations("git.diff", { file, ...change });
  assert.equal(result.repository, repository);
  assert.match(
    (await diff(entry("staged", "literal [x].ts"))).patch,
    /-const quality = 2;\n\+const quality = 3;/,
  );
  assert.match(
    (await diff(entry("unstaged", "literal [x].ts"))).patch,
    /-const quality = 3;\n\+const quality = 4;/,
  );
  assert.match(
    (await diff(entry("unstaged", "remove.txt"))).patch,
    /-removed content/,
  );
  assert.deepEqual(await diff(entry("unstaged", "image.bin")), {
    kind: "binary",
  });
  assert.match(
    (await diff(entry("staged", "rename new.txt"))).patch,
    /similarity index 100%/,
  );
  assert.equal(
    entry("staged", "rename new.txt").previousPath,
    "rename old.txt",
  );
  assert.match(
    (await diff(entry("untracked", "new\tfile.txt"))).patch,
    /\+new contents[^]*No newline at end of file/,
  );
  assert.match(
    (await diff(entry("untracked", "empty.txt"))).patch,
    /new file mode/,
  );
  const branch = await operations("git.changes", { scope: "branch", base });
  assert.deepEqual(
    branch.entries.map((item) => item.path),
    ["literal [x].ts"],
  );
  assert.match(
    (await diff({ ...branch.entries[0], base })).patch,
    /-const quality = 1;\n\+const quality = 2;/,
  );
  assert.equal(
    result.entries.some((item) => item.path === "unchanged.txt"),
    false,
  );
  await assert.rejects(
    operations("git.diff", { scope: "untracked", file: "../outside" }),
    { code: "GIT_PATH" },
  );
  assert.deepEqual(
    await fs.readFile(path.join(repository, ".git/index")),
    index,
  );
});

test("older SSH helpers keep regular file access and report how to enable Git diffs", async () => {
  const host = new Host({ cli: false });
  const hostId = "ssh:git-fixture";
  host.connections.set(hostId, {
    info: { fileProtocol: 1 },
    request: async () => ({ name: "existing.txt" }),
  });
  try {
    assert.equal(
      (await host.request("fs.stat", { hostId })).name,
      "existing.txt",
    );
    await assert.rejects(host.request("git.changes", { hostId }), {
      code: "GIT_HELPER_UPGRADE",
    });
  } finally {
    host.connections.clear();
    await host.close();
  }
});

test("implicit diff delivery reuses only a Git review for the same repository", async () => {
  const host = new Host({ cli: false });
  try {
    const target = { hostId: "local", path: "/tmp/git-fixture" };
    const review = { operation: "diff", newWindow: true, roots: [target] };
    await host.request("app.registerWindow", {
      windowId: "main",
      roots: [target],
    });
    await host.request("app.registerWindow", { windowId: "review" });
    await host.request("app.gitReviewTarget", { windowId: "review", target });
    assert.equal(
      (await host.request("cli.deliver", review)).windowId,
      "review",
    );
    let pending = await host.request("app.pendingRequests", {
      windowId: "review",
    });
    assert.equal(pending[0].newWindow, false);
    assert.equal(
      (await host.request("cli.deliver", { ...review, windowId: "main" }))
        .windowId,
      "main",
    );
    await host.request("app.pendingRequests", { windowId: "main" });
    await host.request("app.gitReviewTarget", { windowId: "review" });
    assert.equal((await host.request("cli.deliver", review)).windowId, "main");
    pending = await host.request("app.pendingRequests", { windowId: "main" });
    assert.equal(pending[0].newWindow, true);
  } finally {
    await host.close();
  }
});
