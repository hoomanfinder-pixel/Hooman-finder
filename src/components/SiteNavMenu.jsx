import React, { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";

const MENU_LINKS = [
  ["Browse dogs", "/dogs"],
  ["Saved dogs", "/saved"],
  ["About Hooman Finder", "/about"],
  ["For shelters and rescues", "/shelters/join"],
];

export default function SiteNavMenu() {
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);
  const triggerRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;

    function onPointerDown(event) {
      if (!rootRef.current?.contains(event.target)) setOpen(false);
    }

    function onKeyDown(event) {
      if (event.key !== "Escape") return;
      setOpen(false);
      triggerRef.current?.focus();
    }

    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div className="hf-site-menu relative sm:hidden" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-full border border-[#294F46]/15 bg-white text-[#294F46] shadow-sm hover:bg-[#EEF3EA] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#176B91]"
        aria-label={open ? "Close navigation menu" : "Open navigation menu"}
        aria-expanded={open}
        aria-controls="hf-mobile-navigation"
        onClick={() => setOpen((value) => !value)}
      >
        <svg aria-hidden="true" viewBox="0 0 20 20" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
          {open ? <path d="m5 5 10 10M15 5 5 15" /> : <path d="M3 5.5h14M3 10h14M3 14.5h14" />}
        </svg>
      </button>
      <nav
        id="hf-mobile-navigation"
        aria-label="Site links"
        hidden={!open}
        className="hf-mobile-menu-panel absolute right-0 top-[calc(100%+0.6rem)] z-[70] w-64 origin-top-right rounded-2xl border border-[#294F46]/10 bg-[#F7F5EF] p-2 shadow-[0_18px_48px_rgba(24,61,53,0.18)]"
      >
        {MENU_LINKS.map(([label, to]) => (
          <Link
            key={to}
            to={to}
            onClick={() => setOpen(false)}
            className="flex min-h-11 items-center rounded-xl px-3.5 text-sm font-semibold text-[#294F46] transition hover:bg-[#E5EDE5] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#176B91]"
          >
            {label}
          </Link>
        ))}
      </nav>
    </div>
  );
}
