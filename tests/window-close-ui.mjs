import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import { openFixtureRoots } from "./project-tree-helper.mjs";

const root = await fs.realpath(
  await fs.mkdtemp(path.join(os.tmpdir(), "islet-window-close-")),
);
await fs.writeFile(path.join(root, "notes.txt"), "original workspace text\n");
execFileSync("git", ["init", "--quiet"], { cwd: root });
const browser = await chromium.launch({
  executablePath: process.env.ISLET_CHROMIUM || chromium.executablePath(),
});

async function fixture({ hydration = "ready" } = {}) {
  const page = await browser.newPage({
    viewport: { width: 1040, height: 690 },
  });
  await openFixtureRoots(page);
  await page.addInitScript(
    ({ hydration }) => {
      // Exercise the renderer's real Tauri window event binding. The isolated
      // development host still handles files and successful recovery writes.
      Object.defineProperty(navigator, "platform", { value: "MacIntel" });
      const label = "workspace-close-" + crypto.randomUUID();
      const callbacks = new Map();
      const events = new Map();
      const calls = [];
      const sessionWrites = [];
      const paused = [];
      let recoveryMode = "ready";
      let nextId = 0;
      window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
        unregisterListener: () => {},
      };
      window.__TAURI_INTERNALS__ = {
        metadata: {
          currentWindow: { label },
          currentWebview: { label, windowLabel: label },
        },
        transformCallback(callback) {
          callbacks.set(++nextId, callback);
          return nextId;
        },
        unregisterCallback(id) {
          callbacks.delete(id);
        },
        async invoke(
          command,
          { operation, payload, event, handler, options } = {},
        ) {
          if (command === "plugin:event|listen") {
            events.set(event, [...(events.get(event) || []), handler]);
            return handler;
          }
          if (command === "plugin:menu|new")
            return [++nextId, options?.id || "fixture"];
          if (
            command === "plugin:window|hide" ||
            command === "plugin:window|destroy"
          ) {
            calls.push({
              operation: command.split("|")[1],
              at: performance.now(),
            });
            return;
          }
          if (command !== "host_request") return;
          if (operation.startsWith("updater.")) return {};
          if (operation === "app.activateWindow") return true;
          if (
            operation === "session.load" &&
            payload.key === "window:" + label
          ) {
            if (hydration === "pending") await new Promise(() => {});
            if (hydration === "failed")
              throw Error("Fixture could not load prior recovery");
          }
          if (operation === "session.save") {
            sessionWrites.push(payload.key);
            if (recoveryMode === "pending")
              await new Promise((resolve) => paused.push(resolve));
            if (recoveryMode === "failed")
              throw Error("Fixture recovery write failed");
          }
          const response = await fetch("/host/request", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ operation, payload }),
          });
          const result = await response.json();
          if (result.error) throw result.error;
          return result.result;
        },
      };
      window.closeFixture = {
        calls,
        sessionWrites,
        get armed() {
          return events.has("tauri://close-requested");
        },
        close() {
          const event = "tauri://close-requested";
          for (const id of events.get(event) || [])
            callbacks.get(id)?.({ event, id });
        },
        git(repository) {
          const event = "host-event";
          const payload = {
            type: "cli-request",
            request: {
              operation: "diff",
              requestId: crypto.randomUUID(),
              roots: [{ hostId: "local", path: repository }],
              diff: { scope: "all", file: "notes.txt" },
            },
          };
          for (const id of events.get(event) || [])
            callbacks.get(id)?.({ event, id, payload });
        },
        recovery(mode) {
          recoveryMode = mode;
          if (mode !== "pending")
            for (const resume of paused.splice(0)) resume();
        },
      };
    },
    { hydration },
  );
  await page.goto(`http://127.0.0.1:1420/?root=${encodeURIComponent(root)}`);
  await expect
    .poll(() => page.evaluate(() => !!window.closeFixture?.armed))
    .toBe(true);
  return page;
}

async function expectOneNativeClose(page) {
  const calls = () => page.evaluate(() => window.closeFixture.calls);
  await expect.poll(calls).toHaveLength(2);
  const [hide, destroy] = await calls();
  assert.deepEqual([hide.operation, destroy.operation], ["hide", "destroy"]);
  assert.ok(
    destroy.at - hide.at >= 175,
    "The native window stays alive while hidden",
  );
  await page.evaluate(() => window.closeFixture.close());
  await page.waitForTimeout(250);
  assert.equal(
    (await calls()).length,
    2,
    "Repeated close requests must not destroy the window twice",
  );
}

try {
  const dirty = await fixture();
  await dirty.getByText("notes.txt", { exact: true }).click();
  await dirty.locator(".cm-content").pressSequentially("UNSAVED CLOSE FIXTURE");
  await expect(dirty.locator(".changes-bar")).toBeVisible();
  const prompt = dirty.getByRole("dialog", { name: "Close Workspace" });
  const keep = prompt.getByRole("button", { name: "Keep Recovery and Close" });
  await dirty.evaluate(() => {
    window.closeFixture.recovery("pending");
    window.closeFixture.close();
    window.closeFixture.close();
  });
  await keep.click();
  await expect(prompt.getByRole("status")).toHaveText(
    "Writing recovery buffers…",
  );
  await expect(
    prompt.getByRole("button", { name: "Save All and Close" }),
  ).toBeDisabled();
  if (process.env.ISLET_CLOSE_SCREENSHOT) {
    await fs.mkdir(path.dirname(process.env.ISLET_CLOSE_SCREENSHOT), {
      recursive: true,
    });
    await dirty.screenshot({ path: process.env.ISLET_CLOSE_SCREENSHOT });
  }
  await prompt.getByRole("button", { name: "Cancel" }).click();
  await dirty.evaluate(() => window.closeFixture.recovery("ready"));
  await expect(prompt).toHaveCount(0);
  await dirty.waitForTimeout(250);
  assert.deepEqual(await dirty.evaluate(() => window.closeFixture.calls), []);
  await expect(dirty.locator(".cm-content")).toContainText(
    "UNSAVED CLOSE FIXTURE",
  );

  await dirty.evaluate(() => {
    window.closeFixture.recovery("failed");
    window.closeFixture.close();
  });
  await keep.click();
  await expect(prompt.getByRole("alert")).toHaveText(
    "Fixture recovery write failed",
  );
  assert.deepEqual(await dirty.evaluate(() => window.closeFixture.calls), []);
  await dirty.evaluate(() => window.closeFixture.recovery("ready"));
  await keep.click();
  await expectOneNativeClose(dirty);
  await dirty.close();

  const clean = await fixture();
  await clean.evaluate(
    (repository) => window.closeFixture.git(repository),
    root,
  );
  await expect(
    clean.getByRole("heading", { name: "Git changes" }),
  ).toBeVisible();
  await expect(clean.locator(".git-line.added")).toContainText(
    "original workspace text",
  );
  if (process.env.ISLET_CLOSE_SCREENSHOT)
    await clean.screenshot({
      path: path.join(
        path.dirname(process.env.ISLET_CLOSE_SCREENSHOT),
        "git-header.png",
      ),
    });
  await clean.evaluate(() => {
    window.closeFixture.recovery("pending");
    window.closeFixture.close();
  });
  await expectOneNativeClose(clean);
  await clean.close();

  for (const hydration of ["pending", "failed"]) {
    const startup = await fixture({ hydration });
    await startup.evaluate(() => window.closeFixture.close());
    await expectOneNativeClose(startup);
    assert.equal(
      await startup.evaluate(() =>
        window.closeFixture.sessionWrites.some((key) =>
          key.startsWith("window:"),
        ),
      ),
      false,
      "Closing during incomplete hydration must leave the previous recovery pointer alone",
    );
    await startup.close();
  }
  console.log(
    "Window close verified for recovery failure/retry, cancelled recovery, stalled clean persistence, and incomplete hydration.",
  );
} finally {
  await browser.close();
  await fs.rm(root, { recursive: true, force: true });
}
