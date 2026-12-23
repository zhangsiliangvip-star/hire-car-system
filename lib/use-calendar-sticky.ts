"use client";

import { useLayoutEffect } from "react";

export function useCalendarSticky(enabled: boolean) {
  useLayoutEffect(() => {
    if (!enabled) return;
    const header = document.querySelector<HTMLElement>(".dashboard-header");
    const toolbar = document.querySelector<HTMLElement>(".calendar-toolbar");
    const filters = document.querySelector<HTMLElement>(".calendar-vehicle-filters");
    if (!header || !toolbar || !filters) return;
    const update = () => {
      const root = document.querySelector<HTMLElement>(".dashboard");
      if (!root) return;
      root.style.setProperty("--calendar-header-height", `${header.getBoundingClientRect().height}px`);
      root.style.setProperty("--calendar-toolbar-height", `${toolbar.getBoundingClientRect().height}px`);
      root.style.setProperty("--calendar-filters-height", `${filters.getBoundingClientRect().height}px`);
    };
    update();
    const observer = new ResizeObserver(update);
    [header, toolbar, filters].forEach(element => observer.observe(element));
    return () => observer.disconnect();
  });
}
