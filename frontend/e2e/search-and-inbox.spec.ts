import { expect, test } from "@playwright/test";

// Pasted transcripts give each test words no other meeting in the shared demo
// database contains. The demo extractor turns transcript lines into key points, so
// each matching line is found twice: once in the transcript, once in the notes.
async function pasteMeeting(page: import("@playwright/test").Page, title: string, text: string) {
  await page.goto("/");
  await page.getByRole("tab", { name: "Paste transcript" }).click();
  await page.getByLabel("Transcript").fill(text);
  await page.getByLabel("Title (optional)").fill(title);
  await page.getByRole("button", { name: "Generate notes" }).click();
  await expect(page.getByRole("heading", { name: "Summary" })).toBeVisible({ timeout: 20_000 });
}

test("search every meeting and jump to the matching transcript line", async ({ page }) => {
  await pasteMeeting(
    page,
    "Warehouse robotics review",
    [
      "[0:00] Ana: Welcome, this is the robotics review.",
      "[0:12] Bo: The zanzibar gripper failed twice on Tuesday.",
      "[1:05] Ana: Let's order spare zanzibar grippers before the pilot.",
    ].join("\n"),
  );

  const box = page.getByRole("searchbox", { name: "Search meetings" });
  await box.fill("zanzibar grip");
  await expect(page).toHaveURL(/#\/search\?q=zanzibar\+grip$/);
  const results = page.getByRole("region", { name: "Search results" });
  await expect(results.getByRole("heading", { level: 2 })).toHaveText("4 matches for “zanzibar grip”");
  await expect(results.locator("mark").first()).toHaveText(/zanzibar/i);

  // Typing replaced the history entry instead of adding one per keystroke.
  await results.getByRole("button", { name: /Transcript · 1:05/ }).click();
  await expect(page).toHaveURL(/#\/meetings\/[\w-]+\?t=65$/);
  await expect(page.getByRole("heading", { level: 2 })).toHaveText("Warehouse robotics review");
  const active = page.locator(".segment.active");
  await expect(active).toContainText("order spare zanzibar grippers");
  await expect(active).toBeInViewport();

  await page.goBack();
  await expect(results.getByRole("heading", { level: 2 })).toHaveText("4 matches for “zanzibar grip”");
  await expect(box).toHaveValue("zanzibar grip");

  // Phrase search: the words must be adjacent.
  await box.fill('"gripper failed"');
  await expect(results.getByRole("heading", { level: 2 })).toHaveText("2 matches for “\"gripper failed\"”");
  await box.fill('"failed gripper"');
  await expect(results.getByRole("heading", { level: 2 })).toHaveText("No matches for “\"failed gripper\"”");
});

test("check off an action item from the cross-meeting list", async ({ page }) => {
  await pasteMeeting(page, "Inbox meeting", "Ana: Quick sync about the inbox.");
  await page.getByRole("button", { name: "Action items" }).click();
  await expect(page).toHaveURL(/#\/action-items$/);
  await expect(page.getByRole("heading", { name: "Action items", level: 2 })).toBeVisible();

  await page.getByLabel("Owner").selectOption("Sam");
  const rows = page.getByRole("row").filter({ has: page.getByRole("checkbox") });
  await expect(rows.first()).toBeVisible();
  // Wait for the filtered list itself: counting rows right after the select can catch the
  // unfiltered list before the owner query lands (a flake this test used to have).
  await expect(rows.filter({ hasNotText: "Sam" })).toHaveCount(0);

  const first = rows.first();
  const task = (await first.locator("td.task").innerText()).replace(/\s+high$/i, "");
  await first.getByRole("checkbox").check();
  await expect(first).toHaveClass(/done/);

  // It left the open list and shows up under Done, after a reload too.
  await page.reload();
  await page.getByRole("tab", { name: "Done" }).click();
  await expect(page.getByRole("checkbox", { name: `Done: ${task}` }).first()).toBeChecked();
});
