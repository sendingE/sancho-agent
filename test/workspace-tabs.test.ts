import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  WorkspaceTabStripController,
  computeRevealedScrollLeft,
  handleWorkspaceTabsWheel,
  isTabFullyVisible,
  measureTabInStrip,
  type MeasurableTabElement,
  type MeasurableTabStrip,
} from "../src/desktop/renderer/workspace-tabs.js";

function createMockStrip(options: {
  stripScreenLeft?: number;
  clientWidth: number;
  tabs: Array<{ start: number; width: number }>;
  scrollLeft?: number;
}): { strip: MeasurableTabStrip; tabs: MeasurableTabElement[] } {
  const stripScreenLeft = options.stripScreenLeft ?? 232;
  const contentWidth = options.tabs.reduce((max, tab) => Math.max(max, tab.start + tab.width), 0);
  const strip: MeasurableTabStrip = {
    scrollLeft: options.scrollLeft ?? 0,
    scrollWidth: Math.max(options.clientWidth, contentWidth),
    clientWidth: options.clientWidth,
    clientLeft: 0,
    getBoundingClientRect: () => ({
      left: stripScreenLeft,
      width: options.clientWidth,
    }),
  };
  const tabs: MeasurableTabElement[] = options.tabs.map((spec) => ({
    offsetLeft: stripScreenLeft + spec.start,
    offsetWidth: spec.width,
    getBoundingClientRect: () => ({
      left: stripScreenLeft + spec.start - strip.scrollLeft,
      width: spec.width,
    }),
  }));
  return { strip, tabs };
}

describe("workspace tab strip overflow, compression, and active-tab reveal", () => {
  it("keeps .workspace-strip bounded, hides the native horizontal scrollbar, and lets .workspace-tab shrink cleanly", async () => {
    const css = await readFile(resolve("src/desktop/renderer/styles.css"), "utf8");
    expect(css).toMatch(/\.workspace-strip\s*\{[^}]*overflow:\s*hidden/);
    expect(css).toMatch(/\.window-tabs\s*\{[^}]*overflow-x:\s*auto/);
    expect(css).toMatch(/\.window-tabs\s*\{[^}]*overflow-y:\s*hidden/);
    expect(css).toMatch(/\.window-tabs\s*\{[^}]*scrollbar-width:\s*none/);
    expect(css).toMatch(/\.window-tabs::-webkit-scrollbar\s*\{[^}]*display:\s*none/);
    expect(css).toMatch(/\.workspace-tab\s*\{[^}]*flex:\s*0\s+1\s+auto/);
    expect(css).toMatch(/\.workspace-tab\s*\{[^}]*min-width:\s*108px/);
    expect(css).toMatch(/\.workspace-tab\s*\{[^}]*max-width:\s*240px/);
    expect(css).toMatch(/\.window-tabs\s+\.tab-close\s*\{[^}]*flex:\s*0\s+0\s+auto/);
  });

  it("measures tab coordinates relative to strip content regardless of sidebar offset or current scrollLeft", () => {
    const { strip, tabs } = createMockStrip({
      stripScreenLeft: 232,
      clientWidth: 600,
      scrollLeft: 180,
      tabs: [
        { start: 0, width: 120 },
        { start: 740, width: 130 },
      ],
    });
    expect(measureTabInStrip(strip, tabs[0]!)).toEqual({ tabStart: 0, tabEnd: 120 });
    expect(measureTabInStrip(strip, tabs[1]!)).toEqual({ tabStart: 740, tabEnd: 870 });
  });

  it("reveals rightmost and leftmost clipped tabs while leaving already-visible tabs untouched", () => {
    // Already visible in [100, 700]
    expect(
      computeRevealedScrollLeft({
        scrollLeft: 100,
        scrollWidth: 1000,
        clientWidth: 600,
        tabStart: 220,
        tabEnd: 360,
      })
    ).toBe(100);

    // Clipped at right edge (like "7: New se..." in 8-tab strip)
    const revealedRight = computeRevealedScrollLeft({
      scrollLeft: 0,
      scrollWidth: 920,
      clientWidth: 600,
      tabStart: 780,
      tabEnd: 920,
    });
    expect(revealedRight).toBe(320);
    expect(
      isTabFullyVisible({
        scrollLeft: revealedRight,
        scrollWidth: 920,
        clientWidth: 600,
        tabStart: 780,
        tabEnd: 920,
      })
    ).toBe(true);

    // Clipped at left edge
    expect(
      computeRevealedScrollLeft({
        scrollLeft: 320,
        scrollWidth: 920,
        clientWidth: 600,
        tabStart: 124,
        tabEnd: 240,
      })
    ).toBe(118);
  });

  it("reveals newly created/selected tabs, preserves manual scroll during background renders, and re-reveals on active click", () => {
    const controller = new WorkspaceTabStripController();
    const specs = Array.from({ length: 8 }, (_, index) => ({
      start: index * 124,
      width: 120,
    }));
    const { strip, tabs } = createMockStrip({
      clientWidth: 600,
      tabs: specs,
      scrollLeft: 0,
    });

    // Initial render with rightmost tab #7 active scrolls #7 completely into view.
    controller.syncAfterRender({
      strip,
      selectedTab: tabs[7],
      activeWindowId: "win-7",
      windowCount: 8,
      previousScrollLeft: 0,
    });
    expect(strip.scrollLeft).toBe(specs[7]!.start + specs[7]!.width - 600);

    // User manually swipes left to inspect tab #0 while tab #7 stays active.
    strip.scrollLeft = 40;
    controller.handleScroll(strip, tabs[7]);

    // Streaming/title update re-renders tabs without changing activeWindowId or count:
    // scrollLeft stays at 40 (never yanked back to tab #7).
    const simulatedResetBeforeReplace = 40;
    strip.scrollLeft = 0; // simulate DOM replaceChildren resetting scrollLeft
    const didReveal = controller.syncAfterRender({
      strip,
      selectedTab: tabs[7],
      activeWindowId: "win-7",
      windowCount: 8,
      previousScrollLeft: simulatedResetBeforeReplace,
    });
    expect(didReveal).toBe(false);
    expect(strip.scrollLeft).toBe(40);

    // Clicking active tab #7 or switching to tab #6 reveals it cleanly.
    controller.revealTab(strip, tabs[7]);
    expect(strip.scrollLeft).toBe(specs[7]!.start + specs[7]!.width - 600);

    // Narrowing the window while active tab is tracked keeps the active tab visible.
    strip.clientWidth = 450;
    controller.syncOnResize(strip, tabs[7]);
    expect(strip.scrollLeft).toBe(specs[7]!.start + specs[7]!.width - 450);
  });

  it("supports trackpad horizontal swipe, Shift+Wheel horizontal scroll, and vertical wheel tab switching", () => {
    const { strip } = createMockStrip({
      clientWidth: 500,
      tabs: Array.from({ length: 8 }, (_, index) => ({ start: index * 130, width: 125 })),
      scrollLeft: 100,
    });
    const switched: Array<1 | -1> = [];

    // Trackpad horizontal swipe passes through without preventDefault
    const preventHorizontal = vi.fn();
    expect(
      handleWorkspaceTabsWheel(
        { deltaX: 48, deltaY: 6, shiftKey: false, preventDefault: preventHorizontal },
        strip,
        (offset) => switched.push(offset)
      )
    ).toBe("native-horizontal");
    expect(preventHorizontal).not.toHaveBeenCalled();
    expect(switched).toEqual([]);

    // Shift + vertical wheel scrolls horizontally without switching active tab
    const preventShift = vi.fn();
    expect(
      handleWorkspaceTabsWheel(
        { deltaX: 0, deltaY: 120, shiftKey: true, preventDefault: preventShift },
        strip,
        (offset) => switched.push(offset)
      )
    ).toBe("shift-scroll");
    expect(preventShift).toHaveBeenCalledOnce();
    expect(strip.scrollLeft).toBe(220);
    expect(switched).toEqual([]);

    // Plain vertical wheel switches active tab
    const preventVertical = vi.fn();
    expect(
      handleWorkspaceTabsWheel(
        { deltaX: 0, deltaY: -80, shiftKey: false, preventDefault: preventVertical },
        strip,
        (offset) => switched.push(offset)
      )
    ).toBe("switch-window");
    expect(preventVertical).toHaveBeenCalledOnce();
    expect(switched).toEqual([-1]);
  });
});
