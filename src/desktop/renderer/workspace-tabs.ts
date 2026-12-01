export interface TabScrollMetrics {
  scrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
  tabStart: number;
  tabEnd: number;
  edgePadding?: number;
}

export function computeRevealedScrollLeft(metrics: TabScrollMetrics): number {
  const maxScrollLeft = Math.max(0, metrics.scrollWidth - metrics.clientWidth);
  const current = Math.min(Math.max(0, metrics.scrollLeft), maxScrollLeft);
  if (metrics.clientWidth <= 0 || metrics.tabEnd <= metrics.tabStart) {
    return current;
  }
  const padding = Math.max(0, Math.min(metrics.edgePadding ?? 6, Math.floor(metrics.clientWidth / 6)));
  const desiredStart = Math.max(0, metrics.tabStart - padding);
  const desiredEnd = Math.min(metrics.scrollWidth, metrics.tabEnd + padding);

  let next = current;
  if (desiredEnd - desiredStart > metrics.clientWidth) {
    next = Math.max(0, metrics.tabStart);
  } else if (desiredStart < current) {
    next = desiredStart;
  } else if (desiredEnd > current + metrics.clientWidth) {
    next = desiredEnd - metrics.clientWidth;
  }
  return Math.min(Math.max(0, next), maxScrollLeft);
}

export function isTabFullyVisible(metrics: Omit<TabScrollMetrics, "edgePadding">): boolean {
  if (metrics.clientWidth <= 0 || metrics.tabEnd <= metrics.tabStart) {
    return true;
  }
  if (metrics.tabEnd - metrics.tabStart > metrics.clientWidth) {
    return Math.abs(metrics.scrollLeft - metrics.tabStart) <= 1;
  }
  return metrics.tabStart >= metrics.scrollLeft - 1 && metrics.tabEnd <= metrics.scrollLeft + metrics.clientWidth + 1;
}

export interface MeasurableTabElement {
  offsetLeft: number;
  offsetWidth: number;
  getBoundingClientRect?: () => { left: number; width: number };
}

export interface MeasurableTabStrip {
  scrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
  clientLeft?: number;
  getBoundingClientRect?: () => { left: number; width: number };
}

export function measureTabInStrip(
  strip: MeasurableTabStrip,
  tab: MeasurableTabElement
): { tabStart: number; tabEnd: number } {
  if (typeof strip.getBoundingClientRect === "function" && typeof tab.getBoundingClientRect === "function") {
    const stripRect = strip.getBoundingClientRect();
    const tabRect = tab.getBoundingClientRect();
    if (stripRect.width > 0 || tabRect.width > 0) {
      const clientLeft = strip.clientLeft ?? 0;
      const tabStart = tabRect.left - stripRect.left - clientLeft + strip.scrollLeft;
      return { tabStart, tabEnd: tabStart + tabRect.width };
    }
  }
  return {
    tabStart: tab.offsetLeft,
    tabEnd: tab.offsetLeft + tab.offsetWidth,
  };
}

export class WorkspaceTabStripController {
  private lastActiveWindowId: string | undefined;
  private lastWindowCount = 0;
  private userScrolledAway = false;
  private applyingProgrammaticScroll = false;

  setScrollLeft(strip: MeasurableTabStrip, value: number): void {
    const maxScrollLeft = Math.max(0, strip.scrollWidth - strip.clientWidth);
    const clamped = Math.min(Math.max(0, value), maxScrollLeft);
    if (Math.abs(strip.scrollLeft - clamped) < 0.5) {
      return;
    }
    this.applyingProgrammaticScroll = true;
    try {
      strip.scrollLeft = clamped;
    } finally {
      this.applyingProgrammaticScroll = false;
    }
  }

  revealTab(strip: MeasurableTabStrip, tab: MeasurableTabElement | null | undefined): void {
    if (!tab) return;
    const { tabStart, tabEnd } = measureTabInStrip(strip, tab);
    const next = computeRevealedScrollLeft({
      scrollLeft: strip.scrollLeft,
      scrollWidth: strip.scrollWidth,
      clientWidth: strip.clientWidth,
      tabStart,
      tabEnd,
    });
    this.userScrolledAway = false;
    this.setScrollLeft(strip, next);
  }

  handleScroll(strip: MeasurableTabStrip, selectedTab: MeasurableTabElement | null | undefined): void {
    if (this.applyingProgrammaticScroll || !selectedTab) {
      return;
    }
    const { tabStart, tabEnd } = measureTabInStrip(strip, selectedTab);
    this.userScrolledAway = !isTabFullyVisible({
      scrollLeft: strip.scrollLeft,
      scrollWidth: strip.scrollWidth,
      clientWidth: strip.clientWidth,
      tabStart,
      tabEnd,
    });
  }

  syncAfterRender(options: {
    strip: MeasurableTabStrip;
    selectedTab: MeasurableTabElement | null | undefined;
    activeWindowId: string;
    windowCount: number;
    previousScrollLeft: number;
  }): boolean {
    const activeChanged = options.activeWindowId !== this.lastActiveWindowId;
    const countIncreased = options.windowCount > this.lastWindowCount;
    this.lastActiveWindowId = options.activeWindowId;
    this.lastWindowCount = options.windowCount;

    this.setScrollLeft(options.strip, options.previousScrollLeft);
    const shouldReveal = activeChanged || countIncreased || !this.userScrolledAway;
    if (shouldReveal && options.selectedTab) {
      this.revealTab(options.strip, options.selectedTab);
      return true;
    }
    return false;
  }

  syncOnResize(strip: MeasurableTabStrip, selectedTab: MeasurableTabElement | null | undefined): void {
    if (!this.userScrolledAway && selectedTab) {
      this.revealTab(strip, selectedTab);
      return;
    }
    this.setScrollLeft(strip, strip.scrollLeft);
  }
}

export interface TabWheelEventLike {
  deltaX: number;
  deltaY: number;
  shiftKey: boolean;
  preventDefault: () => void;
}

export function handleWorkspaceTabsWheel(
  event: TabWheelEventLike,
  strip: MeasurableTabStrip,
  switchWindow: (offset: 1 | -1) => void
): "native-horizontal" | "shift-scroll" | "switch-window" | "noop" {
  if (event.shiftKey && event.deltaY !== 0 && event.deltaX === 0) {
    event.preventDefault();
    const maxScrollLeft = Math.max(0, strip.scrollWidth - strip.clientWidth);
    strip.scrollLeft = Math.min(Math.max(0, strip.scrollLeft + event.deltaY), maxScrollLeft);
    return "shift-scroll";
  }
  if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
    event.preventDefault();
    switchWindow(event.deltaY > 0 ? 1 : -1);
    return "switch-window";
  }
  if (event.deltaX !== 0) {
    return "native-horizontal";
  }
  return "noop";
}
