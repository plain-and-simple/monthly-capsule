import { describe, expect, it } from "vitest";
import { B2_INNER_W, B2_INNER_X, layoutCapsuleDocument, type B2Photo, type PagePlan } from "./capsule-b2";

/** Synthetic copy only. Never real letters. */
function countedProse(count: number, paragraphs: number): string {
  const sentence = "The porch light stayed on through the rain and the street looked softer than it does in June.";
  const bank = sentence.split(/\s+/);
  const all: string[] = [];
  while (all.length < count) all.push(bank[all.length % bank.length]!);
  const size = Math.ceil(all.length / paragraphs);
  const parts: string[] = [];
  for (let index = 0; index < paragraphs; index += 1) {
    const slice = all.slice(index * size, (index + 1) * size);
    if (slice.length) parts.push(slice.join(" "));
  }
  return parts.join("\n\n");
}

function photo(id: string, width: number, height: number, faces: B2Photo["faces"] = [], order = 0): B2Photo {
  return { storagePath: id, width, height, faces, order };
}

function words(text: string): string[] {
  return text.trim().split(/\s+/).filter(Boolean);
}

function bodyWords(pages: PagePlan[]): string[] {
  return words(
    pages
      .flatMap((page) => page.lines.filter((line) => line.role === "body").map((line) => line.text))
      .join(" "),
  );
}

function expectPhotosOnce(pages: PagePlan[], photos: B2Photo[]) {
  const seen = pages.flatMap((page) => page.photos.map((item) => item.storagePath));
  expect(seen.slice().sort()).toEqual(photos.map((item) => item.storagePath).sort());
}

function layout(letters: Array<{ body: string; photos: B2Photo[] }>) {
  return layoutCapsuleDocument({
    groupName: "Cedar Street",
    monthLabel: "October 2026",
    theme: "classic",
    missedLine: "",
    contributors: "Contributors: Wren",
    letters: letters.map((letter) => ({ preferredName: "Wren", body: letter.body, photos: letter.photos })),
  });
}

function personPages(plan: { pages: PagePlan[] }, name: string): PagePlan[] {
  return plan.pages.filter((page) => page.personName === name);
}

/** Body columns in the order the reader meets them. */
function readingColumns(page: PagePlan): number[] {
  const order: number[] = [];
  for (const line of page.lines) {
    if (line.role !== "body") continue;
    const x = Math.round(line.x);
    if (order[order.length - 1] !== x) order.push(x);
  }
  return order;
}

describe("b2 letter reading order", () => {
  // One test per aspect, in its own file: capsule-b2.test.ts already runs close to
  // vitest's worker RPC limit on CI.
  it.each([
    [9, 16],
    [3, 4],
    [1, 1],
    [4, 3],
    [3, 2],
    [16, 9],
  ] as Array<[number, number]>)("reads newspaper order at %i:%i: top left first, left column down, then the right column", (w, h) => {
    let multiColumn = 0;
    {
      for (const count of [1, 2, 3]) {
        // 700 words runs to continuation pages; one photo keeps the sweep quick.
        for (const length of count === 1 ? [60, 250, 330, 700] : [60, 250, 330]) {
          const shots = Array.from({ length: count }, (_, index) =>
            photo(`r-${w}x${h}-${count}-${length}-${index}`, 800 * w, 800 * h, [], index),
          );
          const body = countedProse(length, 4);
          const plan = layout([{ body, photos: shots }]);
          const pages = personPages(plan, "Wren");
          expect(bodyWords(pages)).toEqual(words(body));
          expectPhotosOnce(pages, shots);
          for (const page of pages) {
            const body = page.lines.filter((line) => line.role === "body");
            if (body.length === 0) continue;
            const label = `${w}x${h} n=${count} words=${length} ${page.templateId}`;
            const columns = readingColumns(page);
            // Never returns to a column to the left: no right → left → right.
            for (let index = 1; index < columns.length; index += 1) {
              expect(columns[index]!, label).toBeGreaterThan(columns[index - 1]!);
            }
            // The first line is in the leftmost text column, at that column's top.
            const first = body[0]!;
            expect(Math.round(first.x), label).toBe(Math.min(...body.map((line) => Math.round(line.x))));
            const firstColumn = body.filter((line) => Math.round(line.x) === Math.round(first.x));
            expect(first.y, label).toBe(Math.min(...firstColumn.map((line) => line.y)));
            // No text sits to the right of a photo whose left edge is the page's left edge.
            for (const item of page.photos) {
              if (item.x > B2_INNER_X + 1) continue;
              for (const line of body) {
                const beside = line.x >= item.x + item.w - 1 && line.y < item.y + item.h && line.y + line.h > item.y;
                expect(beside && item.x + item.w < B2_INNER_X + B2_INNER_W * 0.9, label).toBe(false);
              }
            }
            if (columns.length >= 2) multiColumn += 1;
          }
        }
      }
    }
    expect(multiColumn).toBeGreaterThan(0);
  }, 60_000);
});
