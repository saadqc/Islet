import { chromium, expect } from "@playwright/test";
import { openFixtureRoots } from "./project-tree-helper.mjs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = await fs.realpath(
  await fs.mkdtemp(path.join(os.tmpdir(), "islet-search-scope-")),
);
await fs.writeFile(
  path.join(root, "one.py"),
  "def function():\n    return 'needle one'\n",
);
await fs.writeFile(
  path.join(root, "two.py"),
  "def function():\n    return 'needle two'\n",
);
await fs.writeFile(path.join(root, "notes.txt"), "needle text\n");
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.ISLET_CHROMIUM || chromium.executablePath(),
});
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
let preferences = { theme: "light", callerPanel: true };
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
await page.route("**/host/request", async (route) => {
  const { operation, payload = {} } = route.request().postDataJSON();
  if (operation === "settings.load")
    return route.fulfill({ json: { result: preferences } });
  if (operation === "settings.save") {
    preferences = payload.value;
    return route.fulfill({ json: { result: true } });
  }
  return route.continue();
});
const open = async (name) =>
  page.locator(".tree-name").getByText(name, { exact: true }).click();
const dialog = () =>
  page.getByRole("dialog", { name: "Find in Files", exact: true });
const showSearch = async () => {
  await page.keyboard.press("Meta+Shift+f");
  await expect(dialog()).toBeVisible();
};
try {
  await openFixtureRoots(page);
  await page.goto("http://127.0.0.1:1420/?root=" + encodeURIComponent(root));
  await open("one.py");
  await expect(
    page.getByRole("button", { name: "Toggle caller panel" }),
  ).toBeVisible();
  await open("two.py");
  await expect(page.locator(".cm-content")).toContainText("needle two");
  await page
    .locator(".cm-content")
    .fill("def function():\n    return 'needle unsaved'\n");
  await showSearch();
  await page.getByLabel("Scope", { exact: true }).selectOption("current");
  await page.getByLabel("Search text", { exact: true }).fill("needle");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page.locator(".search-result")).toHaveCount(1);
  await expect(page.locator(".search-result")).toContainText([
    "needle unsaved",
  ]);
  await page.getByRole("button", { name: "Search filters" }).click();
  await expect(
    page.getByRole("button", { name: "Search filters" }),
  ).toHaveAttribute("aria-expanded", "false");
  await expect.poll(() => preferences.searchFiltersExpanded).toBe(false);
  await page.screenshot({ path: "/tmp/islet-search-collapsed.png" });
  await page.getByRole("button", { name: "Close dialog" }).click();
  await showSearch();
  await expect(page.getByLabel("Scope", { exact: true })).toHaveValue(
    "current",
  );
  await expect(
    page.getByRole("button", { name: "Search filters" }),
  ).toHaveAttribute("aria-expanded", "false");
  await page.getByLabel("Scope", { exact: true }).selectOption("openFiles");
  await dialog()
    .getByRole("checkbox", { name: /one.py/ })
    .check();
  await page.getByLabel("Search text", { exact: true }).fill("needle");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page.locator(".search-result")).toHaveCount(2);
  await page.getByRole("button", { name: "Close dialog" }).click();
  await open("notes.txt");
  await expect(
    page.getByRole("button", { name: "Toggle caller panel" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("region", { name: "Function callers" }),
  ).toHaveCount(0);
  await open("one.py");
  await expect(
    page.getByRole("button", { name: "Toggle caller panel" }),
  ).toBeVisible();
  await showSearch();
  await page.getByLabel("Scope", { exact: true }).selectOption("workspace");
  await page.getByRole("button", { name: "Search filters" }).click();
  await expect(page.getByLabel("Search in folder")).toBeVisible();
  await page.screenshot({ path: "/tmp/islet-search-expanded.png" });
  if (errors.length) throw Error(errors.join("\n"));
  console.log(
    "PASS search scopes, unsaved text, selected files, saved filter state, and caller visibility",
  );
} catch (e) {
  await page.screenshot({ path: "/tmp/islet-search-failure.png" });
  console.error(
    await dialog()
      .innerText()
      .catch(() => "no dialog"),
  );
  throw e;
} finally {
  await browser.close();
  await fs.rm(root, { recursive: true, force: true });
}
