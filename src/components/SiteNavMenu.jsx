import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";

const MENU_LINKS = [
  ["Browse dogs", "/dogs"],
  ["Saved dogs", "/saved"],
  ["About Hooman Finder", "/about"],
  ["For shelters and rescues", "/shelters/join"],
];
const EDGE_GUTTER = 16;
const MENU_WIDTH = 256;
const MENU_HEIGHT_BUFFER = 220;

function getMenuPosition(trigger) {
  const rect = trigger?.getBoundingClientRect();
  const width = Math.min(MENU_WIDTH, Math.max(0, window.innerWidth - EDGE_GUTTER * 2));
  if (!rect) return { top: 0, left: EDGE_GUTTER, width };

  return {
    top: Math.min(
      Math.max(EDGE_GUTTER, rect.bottom + 8),
      Math.max(EDGE_GUTTER, window.innerHeight - MENU_HEIGHT_BUFFER)
    ),
    left: Math.min(
      Math.max(EDGE_GUTTER, rect.right - width),
      Math.max(EDGE_GUTTER, window.innerWidth - width - EDGE_GUTTER)
    ),
    width,
  };
}

export default function SiteNavMenu() {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState({ top: 0, left: EDGE_GUTTER, width: MENU_WIDTH });
  const triggerRef = useRef(null);
  const panelRef = useRef(null);

  const updatePosition = useCallback(() => {
    setPosition(getMenuPosition(triggerRef.current));
  }, []);

  useLayoutEffect(() => {
    if (!open) return undefined;
    updatePosition();
    panelRef.current?.querySelector("a")?.focus({ preventScroll: true });
    return undefined;
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return undefined;

    function onPointerDown(event) {
      if (triggerRef.current?.contains(event.target) || panelRef.current?.contains(event.target)) return;
      setOpen(false);
    }

    function onKeyDown(event) {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }

      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const links = [...(panelRef.current?.querySelectorAll("a") || [])];
      if (!links.length) return;
      const current = links.indexOf(document.activeElement);
      let next = current;
      if (event.key === "Home") next = 0;
      else if (event.key === "End") next = links.length - 1;
      else if (event.key === "ArrowDown") next = (current + 1 + links.length) % links.length;
      else next = (current - 1 + links.length) % links.length;
      event.preventDefault();
      links[next].focus();
    }

    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open, updatePosition]);

  return (
    <>
      <div className="hf-site-menu sm:hidden">
        <button
          ref={triggerRef}
          type="button"
          className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-full border border-[#176A8D]/20 bg-white text-[#123D56] shadow-sm hover:bg-[#E8F6FB] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2690C0]"
          aria-label={open ? "Close navigation menu" : "Open navigation menu"}
          aria-expanded={open}
          aria-controls="hf-mobile-navigation"
          onClick={() => setOpen((value) => !value)}
        >
          <svg aria-hidden="true" viewBox="0 0 20 20" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
            {open ? <path d="m5 5 10 10M15 5 5 15" /> : <path d="M3 5.5h14M3 10h14M3 14.5h14" />}
          </svg>
        </button>
      </div>
      {open ? createPortal(
        <nav
          id="hf-mobile-navigation"
          ref={panelRef}
          aria-label="Site navigation"
          className="hf-mobile-menu-panel fixed z-[100] overflow-y-auto rounded-2xl border border-[#176A8D]/15 bg-[#FFFAF1] p-2 shadow-[0_18px_48px_rgba(18,61,86,0.16)]"
          style={{ top: position.top, left: position.left, width: position.width, maxHeight: `calc(100dvh - ${position.top + EDGE_GUTTER}px)` }}
        >
          {MENU_LINKS.map(([label, to]) => (
            <Link
              key={to}
              to={to}
              onClick={() => setOpen(false)}
              className="flex min-h-11 items-center rounded-xl px-3.5 text-sm font-semibold text-[#123D56] transition hover:bg-[#E8F6FB] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#2690C0]"
            >
              {label}
            </Link>
          ))}
        </nav>,
        document.body
      ) : null}
    </>
  );
}
