/* The homepage renderer owns the flags. This module has no network or storage access. */
(() => {
  "use strict";
  const shell = document.querySelector("[data-aegis]");
  if (!shell || shell.dataset.level) return;
  const flags = new Set(shell.dataset.aegis.split(/\s+/));
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const desktop = matchMedia("(min-width: 1024px) and (pointer: fine)");
  const observed = shell.querySelectorAll(".capability, .sentinel, .mc-hero");
  let frame = 0;
  let booted = false;
  let observer;
  let progress;
  let current;
  const links = [...shell.querySelectorAll('.site-nav a[href^="#"], .mobile-nav__list a[href^="#"]')];
  const sections = [...new Set(links.map(link => document.getElementById(link.hash.slice(1))).filter(Boolean))];
  const header = shell.querySelector("[data-header]");

  function renderPosition() {
    frame = 0;
    const range = document.documentElement.scrollHeight - innerHeight;
    const offset = Math.min(1, Math.max(0, range > 0 ? scrollY / range : 0));
    progress.style.setProperty("--cg-progress", String(offset));
    const inset = parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0;
    const edge = Math.max(inset, header.getBoundingClientRect().bottom) + 1;
    let active;
    for (const section of sections) {
      if (section.getBoundingClientRect().top <= edge) active = section;
    }
    if (range > 0 && offset === 1) active = sections.at(-1);
    if (active === current) return;
    current = active;
    for (const link of links) {
      if (active && link.hash === "#" + active.id) link.setAttribute("aria-current", "location");
      else link.removeAttribute("aria-current");
    }
  }

  function schedule() {
    if (progress && !document.hidden && !frame) frame = requestAnimationFrame(renderPosition);
  }

  function govern() {
    const level = reduced.matches || document.hidden ? "minimal" : desktop.matches ? "full" : "balanced";
    shell.dataset.level = level;
    if (!booted && level === "full" && flags.has("motion")) shell.setAttribute("data-boot", "");
    if (level !== "full") shell.removeAttribute("data-boot");
    booted = true;
    if (document.hidden && frame) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
    schedule();
  }

  if (flags.has("telemetry") && header) {
    progress = document.createElement("span");
    progress.className = "cg-progress";
    progress.setAttribute("aria-hidden", "true");
    header.append(progress);
    addEventListener("scroll", schedule, { passive: true });
    addEventListener("resize", schedule);
    addEventListener("load", schedule);
  }
  if ("IntersectionObserver" in window && (flags.has("radar") || flags.has("motion"))) {
    observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        entry.target.toggleAttribute("data-visible", entry.isIntersecting);
        if (entry.isIntersecting && entry.target.matches(".capability")) {
          if (shell.dataset.level === "full") entry.target.setAttribute("data-reveal", "");
          observer.unobserve(entry.target);
        }
      }
    });
    observed.forEach(element => observer.observe(element));
  }
  shell.addEventListener("animationend", event => {
    if (event.animationName === "cg-edge") {
      event.target.removeAttribute("data-reveal");
      if (event.target.matches(".hero__frame")) shell.removeAttribute("data-boot");
    }
  });
  reduced.addEventListener("change", govern);
  desktop.addEventListener("change", govern);
  document.addEventListener("visibilitychange", govern);
  addEventListener("pageshow", govern);
  govern();
})();
