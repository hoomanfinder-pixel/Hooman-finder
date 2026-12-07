import React, { useId, useMemo } from "react";

function toggleMultiWithExclusive(currentValue, clickedValue, exclusiveValues = []) {
  const current = Array.isArray(currentValue)
    ? currentValue.map(String)
    : currentValue ? [String(currentValue)] : [];
  const value = String(clickedValue);
  const exclusive = new Set(exclusiveValues.map(String));
  if (exclusive.has(value)) return [value];
  let next = current.filter((item) => !exclusive.has(item));
  next = next.includes(value) ? next.filter((item) => item !== value) : [...next, value];
  return next;
}

function DogSilhouette({ size }) {
  const illustrations = {
    small: { src: "/assets/dog-size-small.webp", height: "58px" },
    medium: { src: "/assets/dog-size-medium.webp", height: "68px" },
    large: { src: "/assets/dog-size-large.webp", height: "78px" },
    extra_large: { src: "/assets/dog-size-extra-large.webp", height: "88px" },
  };
  const illustration = illustrations[size] || illustrations.medium;
  return (
    <img
      src={illustration.src}
      alt=""
      aria-hidden="true"
      draggable="false"
      decoding="async"
      className="block w-full object-contain object-bottom"
      style={{ height: illustration.height }}
    />
  );
}

function optionMark(option, questionId) {
  if (questionId === "size_preference" && option.value !== "flexible") return <DogSilhouette size={String(option.value)} />;
  if (option.icon && !/[\u{1F300}-\u{1FAFF}]/u.test(option.icon)) return option.icon;
  return null;
}

export default function OptionSelect({
  title, description, options = [], multiple = false, value, onChange,
  exclusiveValues = [], rankingDisclosure = "", inputMode = "text",
  placeholder = "", type = "single", questionId = "", headingRef,
}) {
  const id = useId();
  const normalizedExclusive = useMemo(() => exclusiveValues.map(String), [exclusiveValues]);
  const titleId = `${id}-title`;
  const descriptionId = `${id}-description`;
  const isTextQuestion = type === "text";
  const averageLabelLength = options.reduce((sum, option) => sum + String(option.label || "").length, 0) / Math.max(options.length, 1);
  const maxLabelLength = Math.max(0, ...options.map((option) => String(option.label || "").length));
  const isSizeQuestion = questionId === "size_preference";
  const twoColumns = !isTextQuestion && !isSizeQuestion && options.length === 4 && averageLabelLength <= 16 && maxLabelLength <= 20 && questionId !== "kids_in_home";

  function selected(optionValue) {
    return multiple
      ? Array.isArray(value) && value.map(String).includes(String(optionValue))
      : String(value ?? "") === String(optionValue);
  }

  function change(optionValue) {
    onChange(multiple ? toggleMultiWithExclusive(value, optionValue, normalizedExclusive) : optionValue);
  }

  return (
    <section className="hf-quiz-question-card" aria-labelledby={titleId} aria-describedby={description ? descriptionId : undefined}>
      <div className="mb-4 sm:mb-6">
        <h2 ref={headingRef} id={titleId} tabIndex={-1} style={{ outline: "none" }} className="max-w-3xl font-['Inter',sans-serif] text-[2.05rem] font-bold leading-[1.04] tracking-[-0.035em] text-[#183D35] focus:outline-none sm:text-[2.7rem]">{title}</h2>
        {description && <p id={descriptionId} className="mt-2 max-w-2xl text-[15px] leading-6 text-[#635D56] sm:text-base">{description}</p>}
        {rankingDisclosure && <p className="mt-3 max-w-2xl text-sm leading-5 text-[#635D56]">{rankingDisclosure}</p>}
      </div>

      {isTextQuestion ? (
        <label className="block max-w-xl">
          <span className="sr-only">{title}</span>
          <input id={`${id}-text`} type="text" inputMode={inputMode} value={typeof value === "string" ? value : ""} onChange={(event) => onChange(event.target.value)} placeholder={placeholder} className="min-h-14 w-full border-b-2 border-[#A79C8C] bg-transparent px-1 py-3 text-lg text-[#183D35] outline-none placeholder:text-[#857B70] focus:border-[#183D35]" />
        </label>
      ) : (
        <fieldset aria-labelledby={titleId} className={isSizeQuestion ? "grid grid-cols-2 gap-2.5 sm:gap-3" : twoColumns ? "grid grid-cols-2 gap-2.5 sm:gap-3" : "grid gap-2.5 sm:gap-3"}>
          <legend className="sr-only">{title}</legend>
          {options.map((option, index) => {
            const checked = selected(option.value);
            const inputId = `${id}-option-${index}`;
            const mark = optionMark(option, questionId);
            const flexibleSize = isSizeQuestion && String(option.value) === "flexible";
            return (
              <label key={option.key ?? String(option.value)} htmlFor={inputId} data-selected={checked ? "true" : "false"} className={`hf-quiz-option group relative flex cursor-pointer rounded-[1.1rem] border px-3.5 py-3 transition-colors focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[#183D35] ${isSizeQuestion && !flexibleSize ? "col-span-1 min-h-[144px] flex-col justify-center gap-1.5 text-center sm:min-h-[152px]" : "min-h-[60px] items-center gap-3 sm:min-h-[66px] sm:px-4"} ${flexibleSize ? "col-span-2" : ""} ${checked ? "border-[#183D35] bg-[#E7E9DD] text-[#183D35] shadow-[0_3px_12px_rgba(24,61,53,0.08)]" : "border-transparent bg-white/55 text-[#292D27] hover:border-[#C7D4BB] hover:bg-white"}`}>
                <input id={inputId} className="peer sr-only" type={multiple ? "checkbox" : "radio"} name={multiple ? `${id}-set-${questionId}` : `${id}-single-${questionId}`} value={String(option.value)} checked={checked} onChange={() => change(option.value)} />
                {mark && <span className={`${isSizeQuestion ? "flex h-24 w-full shrink-0 items-end justify-center text-[#806B54]" : "flex h-10 w-10 shrink-0 items-center justify-center text-[#806B54]"}`} aria-hidden="true">{mark}</span>}
                <span className={`${isSizeQuestion && !flexibleSize ? "min-w-0 w-full" : "min-w-0 flex-1"}`}>
                  <span className={`block text-[15px] font-semibold leading-snug sm:text-base ${isSizeQuestion && !flexibleSize ? "text-center" : ""}`}>{option.label}</span>
                  {option.help && <span className="mt-1 block text-sm leading-5 text-[#635D56]">{option.help}</span>}
                </span>
                <span aria-hidden="true" className={`flex h-5 w-5 shrink-0 items-center justify-center border ${multiple ? "rounded-md" : "rounded-full"} ${isSizeQuestion && !flexibleSize ? "absolute right-2.5 top-2.5" : ""} ${checked ? "border-[#183D35] bg-[#183D35] text-white" : "border-[#887F72] bg-transparent text-transparent"}`}>{checked ? "✓" : ""}</span>
              </label>
            );
          })}
        </fieldset>
      )}
    </section>
  );
}
