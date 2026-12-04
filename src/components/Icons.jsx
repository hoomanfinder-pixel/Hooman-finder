import React from "react";

export function ArrowLeftIcon({ className = "h-4 w-4" }) {
  return (
    <svg aria-hidden="true" focusable="false" viewBox="0 0 20 20" fill="none" className={className}>
      <path d="M12.75 4.5 7.25 10l5.5 5.5M7.5 10h9" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function MapPinIcon({ className = "h-4 w-4" }) {
  return (
    <svg aria-hidden="true" focusable="false" viewBox="0 0 20 20" fill="none" className={className}>
      <path d="M16 8.25c0 4.25-6 9-6 9s-6-4.75-6-9a6 6 0 1 1 12 0Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      <circle cx="10" cy="8" r="2" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}
