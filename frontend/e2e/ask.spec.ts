import { expect, test } from "@playwright/test";

test("ask a question and follow a citation to the moment it was said", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("tab", { name: "Paste transcript" }).click();
  await page
    .getByLabel("Transcript")
    .fill(
      [
        "[0:00] Ana: Welcome to the zoo logistics sync.",
        "[0:20] Bo: The weather has been fine all week.",
        "[0:40] Bo: The weather report says rain later.",
        "[1:10] Ana: Bo, please order the new quokka feeders by Thursday.",
        "[1:30] Bo: Sure, I will order them today.",
      ].join("\n"),
    );
  await page.getByLabel("Title (optional)").fill("Zoo logistics sync");
  await page.getByRole("button", { name: "Generate notes" }).click();
  await expect(page.getByRole("heading", { name: "Summary" })).toBeVisible({ timeout: 20_000 });

  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(page).toHaveURL(/#\/ask$/);
  await page.getByLabel("Question").fill("Who orders the quokka feeders?");
  await page.getByRole("button", { name: "Ask", exact: true }).last().click();
  await expect(page).toHaveURL(/#\/ask\?q=Who\+orders\+the\+quokka\+feeders%3F$/);

  // The answer streams in word by word (through the Vite proxy, as through nginx).
  const answer = page.getByRole("article", { name: "Answer" });
  await expect(answer.locator(".caret")).toBeVisible();
  await expect(answer).toHaveAttribute("aria-busy", "true");
  await expect(answer).toContainText("Offline demo answer");
  await expect(answer).not.toHaveAttribute("aria-busy");
  await expect(answer).toContainText("quokka feeders");
  await expect(answer.getByRole("button", { name: /^Source 1: Zoo logistics sync/ })).toBeVisible();
  const sources = page.getByRole("region", { name: "Sources" });
  await expect(sources.getByRole("listitem").first()).toBeVisible();

  // The question lives in the URL, so a reload asks it again.
  await page.reload();
  await expect(answer).toContainText("quokka feeders");

  // A transcript source opens the meeting at that line.
  const transcriptSource = page.locator(".source").filter({ hasText: "Transcript · Zoo logistics sync" }).first();
  await transcriptSource.getByRole("button").click();
  await expect(page).toHaveURL(/#\/meetings\/[\w-]+\?t=70$/);
  await expect(page.locator(".segment.active")).toContainText("order the new quokka feeders");

  // Nothing about it in any meeting: no made-up answer.
  await page.goto("/#/ask?q=kubernetes%20migration%20plan");
  await expect(answer).toContainText("couldn't find an answer");
  await expect(page.getByRole("region", { name: "Sources" })).toHaveCount(0);
});
