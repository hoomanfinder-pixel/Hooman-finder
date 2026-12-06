import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import SEO from "../components/SEO";
import QuestionCard from "../components/QuestionCard";
import usePrefersReducedMotion from "../hooks/usePrefersReducedMotion";
import { QUIZ_MODES, getQuestionsForMode, getCompletionCounts } from "../lib/quizQuestions";
import { getActiveQuizSessionId, loadQuizResponses, saveQuizResponses, setActiveQuizSessionId } from "../lib/quizStorage";
import { trackQuizComplete, trackQuizStart } from "../lib/googleAnalytics";
import { INDEXABLE_ROUTE_SEO } from "../lib/siteSeo";

function ensureSessionId(existing) {
  if (existing) return existing;
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  return String(Date.now());
}

function hasAnswer(value) {
  return value !== undefined && value !== null && !(Array.isArray(value) && value.length === 0) && !(typeof value === "string" && value.trim() === "");
}

function reportQuizError(context, error) {
  console.error(`Quiz ${context} failed`, error);
  return "We couldn’t save your quiz right now. Your answers are still saved on this device. Please try again.";
}

const REFINE_SECTIONS = [
  { title: "Household & Compatibility", mobileTitle: "Home" },
  { title: "Behavior & Training", mobileTitle: "Behavior" },
  { title: "Care & Lifestyle", mobileTitle: "Care" },
];

export default function Quiz() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const modeParam = searchParams.get("mode") || QUIZ_MODES.DEALBREAKERS;
  const mode = modeParam === QUIZ_MODES.REFINE ? QUIZ_MODES.REFINE : QUIZ_MODES.DEALBREAKERS;
  const isEditing = searchParams.get("edit") === "1";
  const sessionFromUrl = searchParams.get("session");
  const sessionId = useMemo(() => ensureSessionId(sessionFromUrl || getActiveQuizSessionId()), [sessionFromUrl]);
  const [answersById, setAnswersById] = useState({});
  const [loading, setLoading] = useState(true);
  const [saveError, setSaveError] = useState("");
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [questionIndex, setQuestionIndex] = useState(0);
  const [questionTurnDirection, setQuestionTurnDirection] = useState("initial");
  const [isQuestionTurning, setIsQuestionTurning] = useState(false);
  const [outgoingQuestion, setOutgoingQuestion] = useState(null);
  const [questionCarouselHeight, setQuestionCarouselHeight] = useState(null);
  const questionHeadingRef = useRef(null);
  const questionCarouselRef = useRef(null);
  const initializedPositionRef = useRef("");
  const questionTurnLockRef = useRef(false);
  const questionTurnFallbackRef = useRef(null);
  const prefersReducedMotion = usePrefersReducedMotion();

  const questions = useMemo(() => getQuestionsForMode(mode, answersById), [mode, answersById]);
  const completion = useMemo(() => getCompletionCounts(mode, answersById), [mode, answersById]);
  const activeIndex = Math.min(questionIndex, Math.max(questions.length - 1, 0));
  const activeQuestion = questions[activeIndex];
  const hasAnyAnswers = Object.values(answersById).some(hasAnswer);
  const essentialCompletion = getCompletionCounts(QUIZ_MODES.DEALBREAKERS, answersById);
  const essentialsComplete = essentialCompletion.total > 0 && essentialCompletion.answered === essentialCompletion.total;
  const refineCompletion = getCompletionCounts(QUIZ_MODES.REFINE, answersById);
  const personalizationComplete = refineCompletion.total > 0 && refineCompletion.answered === refineCompletion.total;
  const currentAnswered = activeQuestion ? hasAnswer(answersById[activeQuestion.id]) : false;
  const isOptionalMiddleQuestion = mode === QUIZ_MODES.REFINE && activeIndex < questions.length - 1;
  const progressValue = Math.min(activeIndex + (currentAnswered ? 1 : 0), completion.total);
  const stageLabel = mode === QUIZ_MODES.DEALBREAKERS ? "Essentials" : "Personalize";
  const activeSection = activeQuestion?.refineSection || "Essentials";
  const progressText = `Question ${Math.min(activeIndex + 1, completion.total)} of ${completion.total}; ${completion.answered} answered`;
  const refineSections = REFINE_SECTIONS.map(({ title, mobileTitle }) => {
    const group = questions.filter((question) => question.refineSection === title);
    return { title, mobileTitle, firstIndex: questions.findIndex((question) => question.refineSection === title), total: group.length, answered: group.filter((question) => hasAnswer(answersById[question.id])).length };
  }).filter((group) => group.firstIndex >= 0);

  useEffect(() => { setActiveQuizSessionId(sessionId); }, [sessionId]);

  useEffect(() => () => {
    if (questionTurnFallbackRef.current) window.clearTimeout(questionTurnFallbackRef.current);
  }, []);

  useEffect(() => {
    let mounted = true;
    async function load() {
      try {
        setLoading(true);
        setSaveError("");
        const { answersById: loaded } = await loadQuizResponses(sessionId);
        if (mounted) setAnswersById(loaded || {});
      } catch (error) {
        if (mounted) setSaveError(reportQuizError("load", error));
      } finally {
        if (mounted) setLoading(false);
      }
    }
    load();
    return () => { mounted = false; };
  }, [sessionId]);

  useEffect(() => {
    releaseQuestionTurn();
    setQuestionTurnDirection("initial");
    setQuestionIndex(0);
  }, [mode]);

  useLayoutEffect(() => {
    if (!isQuestionTurning || prefersReducedMotion) return undefined;
    let firstFrame = 0;
    let secondFrame = 0;
    firstFrame = window.requestAnimationFrame(() => {
      secondFrame = window.requestAnimationFrame(() => {
        const carousel = questionCarouselRef.current;
        const incoming = carousel?.querySelector('[data-quiz-motion-role="incoming"]');
        const content = incoming?.querySelector(".hf-quiz-question-card");
        if (!incoming || !content) return;
        const cardStyle = getComputedStyle(incoming);
        const targetHeight = content.getBoundingClientRect().height
          + Number.parseFloat(cardStyle.paddingTop)
          + Number.parseFloat(cardStyle.paddingBottom)
          + Number.parseFloat(cardStyle.borderTopWidth)
          + Number.parseFloat(cardStyle.borderBottomWidth);
        setQuestionCarouselHeight(Math.ceil(targetHeight));
      });
    });
    return () => {
      window.cancelAnimationFrame(firstFrame);
      window.cancelAnimationFrame(secondFrame);
    };
  }, [activeQuestion?.id, isQuestionTurning, prefersReducedMotion]);

  useEffect(() => {
    if (loading) return;
    const positionKey = `${sessionId}:${mode}:${isEditing ? "edit" : "normal"}`;
    if (initializedPositionRef.current === positionKey) return;
    initializedPositionRef.current = positionKey;
    if (mode === QUIZ_MODES.REFINE && !isEditing) {
      const optionalQuestions = getQuestionsForMode(QUIZ_MODES.REFINE, answersById);
      const firstUnanswered = optionalQuestions.findIndex((question) => !hasAnswer(answersById[question.id]));
      setQuestionIndex(firstUnanswered >= 0 ? firstUnanswered : 0);
    } else {
      setQuestionIndex(0);
    }
  }, [answersById, isEditing, loading, mode, sessionId]);

  useEffect(() => {
    if (!loading) questionHeadingRef.current?.focus({ preventScroll: true });
  }, [activeIndex, activeQuestion?.id, loading]);

  async function updateAnswer(questionId, nextValue) {
    const nextAnswers = { ...answersById, [questionId]: nextValue };
    const isFirstAnswer = !Object.values(answersById).some(hasAnswer) && Object.values(nextAnswers).some(hasAnswer);
    setAnswersById(nextAnswers);
    if (isFirstAnswer) trackQuizStart(sessionId);
    if (!sessionFromUrl) {
      const next = new URLSearchParams(searchParams);
      next.set("session", sessionId);
      next.set("mode", mode);
      setSearchParams(next, { replace: true });
    }
    if (!isEditing) {
      try {
        setSaveError("");
        await saveQuizResponses(sessionId, nextAnswers);
      } catch (error) {
        setSaveError(reportQuizError("save", error));
      }
    }
  }

  function goRefine() {
    const editParam = isEditing ? "&edit=1" : "";
    navigate(`/quiz?session=${encodeURIComponent(sessionId)}&mode=${QUIZ_MODES.REFINE}${editParam}`);
  }

  function goDealbreakers() {
    const editParam = isEditing ? "&edit=1" : "";
    navigate(`/quiz?session=${encodeURIComponent(sessionId)}&mode=${QUIZ_MODES.DEALBREAKERS}${editParam}`);
  }

  async function navigateToResults() {
    if (!essentialsComplete) return;
    try {
      setSaveError("");
      await saveQuizResponses(sessionId, answersById);
    } catch (error) {
      setSaveError(reportQuizError("save", error));
      return;
    }
    if (essentialsComplete) trackQuizComplete(sessionId);
    const resultLevel = personalizationComplete ? "complete" : "preliminary";
    navigate(`/results?session=${encodeURIComponent(sessionId)}&personalization=${resultLevel}`);
  }

  async function updateMatches() {
    await navigateToResults();
  }

  function resetAnswers() {
    releaseQuestionTurn();
    const nextSessionId = ensureSessionId("");
    const next = new URLSearchParams({ session: nextSessionId, mode: QUIZ_MODES.DEALBREAKERS });
    setAnswersById({});
    setQuestionIndex(0);
    setSaveError("");
    setResetConfirmOpen(false);
    setActiveQuizSessionId(nextSessionId);
    setSearchParams(next, { replace: true });
  }

  function releaseQuestionTurn() {
    questionTurnLockRef.current = false;
    setIsQuestionTurning(false);
    setOutgoingQuestion(null);
    setQuestionCarouselHeight(null);
    if (questionTurnFallbackRef.current) {
      window.clearTimeout(questionTurnFallbackRef.current);
      questionTurnFallbackRef.current = null;
    }
  }

  function handleQuestionTurnAnimationEnd(event) {
    if (event.target !== event.currentTarget || !event.animationName.startsWith("hf-quiz-carousel-")) return;
    if (event.currentTarget.dataset.quizMotionRole === "outgoing") {
      setOutgoingQuestion(null);
      return;
    }
    releaseQuestionTurn();
    const carousel = document.querySelector("[data-quiz-carousel]");
    const headerBottom = document.querySelector(".hf-quiz-header")?.getBoundingClientRect().bottom ?? 0;
    const bounds = carousel?.getBoundingClientRect();
    if (bounds && (bounds.top < headerBottom + 12 || bounds.top > window.innerHeight - 160)) {
      carousel.scrollIntoView({ behavior: prefersReducedMotion ? "auto" : "smooth", block: "start" });
    }
  }

  function moveTo(index) {
    if (questionTurnLockRef.current) return;
    const nextIndex = Math.max(0, Math.min(index, questions.length - 1));
    if (nextIndex === activeIndex) return;

    const direction = nextIndex > activeIndex ? "forward" : "backward";
    setQuestionTurnDirection(direction);
    if (!prefersReducedMotion) {
      const currentHeight = questionCarouselRef.current?.getBoundingClientRect().height;
      setQuestionCarouselHeight(currentHeight ? Math.ceil(currentHeight) : null);
      setOutgoingQuestion({
        id: `${activeQuestion.id}-${Date.now()}`,
        question: activeQuestion,
        value: answersById[activeQuestion.id],
        direction,
      });
      questionTurnLockRef.current = true;
      setIsQuestionTurning(true);
      const carousel = document.querySelector("[data-quiz-carousel]");
      const durationValue = getComputedStyle(carousel || document.documentElement)
        .getPropertyValue("--hf-quiz-carousel-duration").trim();
      const duration = durationValue.endsWith("s")
        ? Number.parseFloat(durationValue) * (durationValue.endsWith("ms") ? 1 : 1000)
        : 460;
      questionTurnFallbackRef.current = window.setTimeout(releaseQuestionTurn, (Number.isFinite(duration) ? duration : 460) + 180);
    } else {
      setIsQuestionTurning(false);
      setOutgoingQuestion(null);
      setQuestionCarouselHeight(null);
    }
    setQuestionIndex(nextIndex);
  }

  function goBackQuestion() {
    if (activeIndex > 0) moveTo(activeIndex - 1);
    else if (mode === QUIZ_MODES.REFINE) goDealbreakers();
  }

  function continueQuestion() {
    if (!currentAnswered || activeIndex >= questions.length - 1) return;
    moveTo(activeIndex + 1);
  }

  function skipOptionalQuestion() {
    if (activeIndex < questions.length - 1) moveTo(activeIndex + 1);
    else navigateToResults();
  }

  return (
    <div className="hf-blue-page hf-quiz-movement min-h-screen bg-[#FFF9EF] font-['Inter',sans-serif] text-[#163B52]" data-quiz-mode={mode}>
      <SEO title={INDEXABLE_ROUTE_SEO["/quiz"].title} description={INDEXABLE_ROUTE_SEO["/quiz"].description} canonicalPath="/quiz" ogImage="/home-hero-dogs.jpg" ogImageAlt="Shelter and rescue dogs looking for a good lifestyle match" noindex={Boolean(sessionFromUrl) || hasAnyAnswers} />
      <div className="mx-auto flex min-h-[100dvh] w-full max-w-3xl flex-col px-4 pb-[env(safe-area-inset-bottom)] sm:px-8">
        <header className="hf-quiz-header sticky top-0 z-30 -mx-4 border-b border-[#D8D0C3] bg-[#F5F1E9]/96 px-4 py-2 backdrop-blur-md sm:-mx-8 sm:px-8">
          <div className="flex min-h-10 items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2 sm:gap-3">
              <Link to="/" aria-label="Go to Hooman Finder homepage" className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white/80 p-1">
                <img src="/logo-180.png" alt="Hooman Finder" width="180" height="163" decoding="async" className="h-full w-full object-contain" />
              </Link>
              <button type="button" className="min-h-10 rounded-full px-2 text-xs font-semibold text-[#514D47] hover:bg-white/70 sm:px-3 sm:text-sm" onClick={() => isEditing ? navigate(`/results?session=${encodeURIComponent(sessionId)}`) : navigate("/dogs")}>
                {isEditing ? "← Back to results" : "← Back to dogs"}
              </button>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {hasAnyAnswers && <button type="button" onClick={() => setResetConfirmOpen(true)} className="min-h-10 px-2 text-xs font-semibold text-[#62594D] underline underline-offset-4">Reset</button>}
            </div>
          </div>
          {resetConfirmOpen && <div className="mt-2 flex items-center justify-between gap-3 rounded-lg bg-white px-3 py-2" role="alertdialog" aria-label="Confirm reset answers"><p className="text-sm">Clear every answer and start over?</p><div className="flex gap-2"><button type="button" onClick={() => setResetConfirmOpen(false)} className="min-h-10 px-3 text-sm">Cancel</button><button type="button" onClick={resetAnswers} className="min-h-10 rounded-full bg-[#183D35] px-4 text-sm font-semibold text-white">Reset</button></div></div>}
          <div className="hf-quiz-progress-track mt-2.5 h-1 overflow-hidden rounded-full bg-[#183D35]/10" role="progressbar" aria-label={`${stageLabel} quiz progress`} aria-valuemin="0" aria-valuemax={completion.total} aria-valuenow={progressValue} aria-valuetext={progressText}>
            <div className="hf-quiz-progress-fill h-full rounded-full bg-[#183D35] transition-[width] duration-300 ease-out" style={{ width: `${completion.total ? (progressValue / completion.total) * 100 : 0}%` }} />
          </div>
          <p className="sr-only" aria-live="polite">{progressText}</p>
        </header>

        <main className="flex flex-1 flex-col">
          <h1 className="sr-only">Find an adoptable dog that fits your lifestyle</h1>
          <section className="flex-1 pt-4 pb-32 sm:pt-7 sm:pb-36" aria-label={`${stageLabel} question`}>
            <div data-quiz-context className="mb-3 flex min-h-6 items-center justify-between gap-3">
              <p className="min-w-0 truncate text-[10px] font-bold uppercase tracking-[0.17em] text-[#806B54]">
                <span className="sm:hidden">{stageLabel}</span>
                <span className="hidden sm:inline">{stageLabel} · Stage {mode === QUIZ_MODES.DEALBREAKERS ? "1" : "2"} of 2</span>
              </p>
              <p className="shrink-0 text-xs font-medium tabular-nums text-[#635D56]">Question {activeIndex + 1} of {completion.total}</p>
            </div>

            {mode === QUIZ_MODES.REFINE && <nav aria-label="Personalization sections" className="mb-4 grid grid-cols-3 gap-1.5 sm:flex sm:gap-2">
              {refineSections.map((section) => <button key={section.title} type="button" onClick={() => moveTo(section.firstIndex)} disabled={isQuestionTurning} aria-label={`${section.title}, ${section.answered} of ${section.total} answered`} aria-current={section.title === activeSection ? "step" : undefined} className={`inline-flex min-h-12 min-w-0 flex-col items-center justify-center rounded-xl px-1.5 text-center transition-colors sm:min-h-10 sm:flex-row sm:rounded-full sm:px-3 ${section.title === activeSection ? "bg-[#183D35] text-white" : "bg-white/65 text-[#514D47] hover:bg-white"}`}>
                <span className="block truncate text-[9px] font-bold uppercase leading-tight tracking-[0.04em] sm:hidden">{section.mobileTitle}</span>
                <span className="hidden sm:inline text-xs font-semibold">{section.title}</span>
                <span className="text-[9px] font-medium leading-tight opacity-75 sm:ml-1 sm:text-xs">{section.answered}/{section.total}</span>
              </button>)}
            </nav>}

            {loading ? <div className="py-12" role="status"><span>Loading your saved answers…</span></div> : activeQuestion ? (
              <div ref={questionCarouselRef} className="hf-quiz-carousel scroll-mt-28 sm:scroll-mt-24" data-quiz-carousel style={{ height: questionCarouselHeight ? `${questionCarouselHeight}px` : undefined }}>
                {outgoingQuestion && <div
                  key={outgoingQuestion.id}
                  aria-hidden="true"
                  inert
                  data-quiz-motion-role="outgoing"
                  data-quiz-direction={outgoingQuestion.direction}
                  data-quiz-outgoing-question={outgoingQuestion.question.id}
                  onAnimationEnd={handleQuestionTurnAnimationEnd}
                  className="hf-quiz-carousel-card hf-quiz-carousel-outgoing"
                >
                  <QuestionCard question={outgoingQuestion.question} value={outgoingQuestion.value} onChange={() => {}} />
                </div>}
                <div
                  key={activeQuestion.id}
                  data-quiz-question={activeQuestion.id}
                  data-quiz-step
                  data-quiz-turn
                  data-quiz-direction={questionTurnDirection}
                  data-quiz-motion-role={isQuestionTurning ? "incoming" : "current"}
                  onAnimationEnd={handleQuestionTurnAnimationEnd}
                  className={`hf-quiz-carousel-card hf-quiz-carousel-current ${isQuestionTurning ? "hf-quiz-carousel-incoming" : ""}`}
                >
                  <QuestionCard question={activeQuestion} value={answersById[activeQuestion.id]} onChange={(value) => updateAnswer(activeQuestion.id, value)} headingRef={questionHeadingRef} />
                </div>
              </div>
            ) : <p role="status">No questions are available right now.</p>}
            {saveError && <div role="alert" className="mt-5 border-l-2 border-[#9B4A3C] bg-white/50 px-4 py-3 text-sm text-[#71382F]">{saveError}</div>}
            {mode === QUIZ_MODES.DEALBREAKERS && essentialsComplete && activeIndex === questions.length - 1 && <section aria-labelledby="personalization-invitation" className="mt-7 border-t border-[#D8D0C3] pt-5 sm:mt-9 sm:pt-7">
              <p className="text-[11px] font-semibold uppercase tracking-[0.17em] text-[#806B54]">Essentials complete · next, personalize</p>
              <h2 id="personalization-invitation" className="mt-2 font-['Fraunces',serif] text-3xl font-medium leading-tight tracking-[-0.03em] text-[#183D35] sm:text-4xl">Now for the good stuff.</h2>
              <p className="mt-2 max-w-2xl text-[15px] leading-6 text-[#635D56]">We’ve learned the basics. Now let’s discover what kind of dog could truly fit into your everyday life.</p>
            </section>}
          </section>

          {!loading && <footer className="hf-quiz-actionbar sticky bottom-0 z-30 -mx-4 mt-auto border-t border-[#D8D0C3] bg-[#F5F1E9]/96 px-4 pt-2 pb-[calc(env(safe-area-inset-bottom)+0.5rem)] backdrop-blur-md sm:-mx-8 sm:px-8">
            <p className="mx-auto mb-1 max-w-3xl text-right text-[10px] leading-4 text-[#7C756B]">{isEditing ? "Changes apply when you update matches" : "Your answers save automatically"}</p>
            {isOptionalMiddleQuestion ? <div className="mx-auto max-w-3xl">
              <div className="mb-1 flex justify-end gap-1 sm:hidden">
                {isEditing && <button type="button" onClick={updateMatches} className="min-h-10 whitespace-nowrap rounded-full px-2 text-xs font-semibold text-[#183D35]">Update</button>}
                <button type="button" onClick={skipOptionalQuestion} disabled={isQuestionTurning} className="min-h-10 whitespace-nowrap rounded-full px-2 text-xs font-semibold text-[#183D35]">Skip</button>
                <button type="button" onClick={navigateToResults} className="min-h-10 whitespace-nowrap rounded-full px-2 text-xs font-semibold text-[#183D35]">See my matches</button>
              </div>
              <div className="flex items-center justify-between gap-2">
                <button type="button" onClick={goBackQuestion} disabled={isQuestionTurning} className="min-h-12 whitespace-nowrap rounded-full px-2 text-sm font-semibold text-[#514D47] underline decoration-[#806B54]/40 underline-offset-4 sm:px-4">{activeIndex === 0 ? "← Back to essentials" : "Back"}</button>
                <div className="flex min-w-0 items-center justify-end gap-2">
                  <div className="hidden items-center gap-1 sm:flex">
                    {isEditing && <button type="button" onClick={updateMatches} className="min-h-12 rounded-full px-3 text-sm font-semibold text-[#183D35]">Update Matches</button>}
                    <button type="button" onClick={skipOptionalQuestion} disabled={isQuestionTurning} className="min-h-12 rounded-full px-3 text-sm font-semibold text-[#183D35]">Skip</button>
                    <button type="button" onClick={navigateToResults} className="min-h-12 rounded-full px-3 text-sm font-semibold text-[#183D35]">See my matches</button>
                  </div>
                  <button type="button" onClick={continueQuestion} disabled={!currentAnswered || isQuestionTurning} className="hf-quiz-primary-action min-h-12 min-w-36 shrink-0 rounded-full bg-[#183D35] px-6 text-sm font-semibold text-white shadow-md transition hover:bg-[#244B40] hover:shadow-lg active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-45 sm:min-w-40 sm:px-8">Continue</button>
                </div>
              </div>
            </div> : <div className="mx-auto flex max-w-3xl items-center justify-between gap-2">
              <button type="button" onClick={goBackQuestion} disabled={isQuestionTurning || (activeIndex === 0 && mode !== QUIZ_MODES.REFINE)} className="min-h-12 rounded-full px-3 text-sm font-semibold text-[#514D47] underline decoration-[#806B54]/40 underline-offset-4 disabled:cursor-not-allowed disabled:opacity-40 sm:px-4">{activeIndex === 0 && mode === QUIZ_MODES.REFINE ? "← Back to essentials" : "Back"}</button>
              <div className="flex flex-1 flex-wrap justify-end gap-2">
                {mode === QUIZ_MODES.DEALBREAKERS && activeIndex === questions.length - 1 && essentialsComplete ? <>
                  {isEditing ? <>
                    <button type="button" onClick={goRefine} className="min-h-12 rounded-full px-3 text-sm font-semibold text-[#183D35] sm:px-4">Personalize my matches</button>
                    <button type="button" onClick={updateMatches} className="hf-quiz-primary-action min-h-12 rounded-full bg-[#183D35] px-5 text-sm font-semibold text-[#FFF9EF] shadow-sm transition hover:bg-[#244B40] active:scale-[0.98] sm:px-7">Update Matches</button>
                  </> : <>
                  <button type="button" onClick={navigateToResults} className="min-h-12 rounded-full px-3 text-sm font-semibold text-[#183D35] sm:px-4">See my matches</button>
                    <button type="button" onClick={goRefine} className="hf-quiz-primary-action min-h-12 rounded-full bg-[#183D35] px-5 text-sm font-semibold text-[#FFF9EF] shadow-sm transition hover:bg-[#244B40] active:scale-[0.98] sm:px-7">Personalize my matches</button>
                  </>}
                </> : mode === QUIZ_MODES.REFINE && activeIndex === questions.length - 1 ? <>
                  {isEditing && <button type="button" onClick={updateMatches} className="min-h-12 rounded-full px-3 text-sm font-semibold text-[#183D35]">Update Matches</button>}
                  <button type="button" onClick={navigateToResults} className="min-h-12 rounded-full px-3 text-sm font-semibold text-[#183D35]">See my matches</button>
                  <button type="button" onClick={navigateToResults} disabled={!currentAnswered || isQuestionTurning} className="hf-quiz-primary-action min-h-12 rounded-full bg-[#183D35] px-5 text-sm font-semibold text-white shadow-sm transition hover:bg-[#244B40] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-45 sm:px-7">{personalizationComplete ? "Finish personalization" : "Finish & see my matches"}</button>
                </> : <>
                  {isEditing && <button type="button" onClick={updateMatches} className="min-h-12 rounded-full px-3 text-sm font-semibold text-[#183D35]">Update Matches</button>}
                  {mode === QUIZ_MODES.REFINE && <button type="button" onClick={skipOptionalQuestion} disabled={isQuestionTurning} className="min-h-12 rounded-full px-3 text-sm font-semibold text-[#183D35]">Skip</button>}
                  {mode === QUIZ_MODES.REFINE && activeIndex < questions.length - 1 && <button type="button" onClick={navigateToResults} className="min-h-12 rounded-full px-3 text-sm font-semibold text-[#183D35]">See my matches</button>}
                  <button type="button" onClick={continueQuestion} disabled={!currentAnswered || isQuestionTurning} className="hf-quiz-primary-action min-h-12 min-w-36 rounded-full bg-[#183D35] px-6 text-sm font-semibold text-white shadow-md transition hover:bg-[#244B40] hover:shadow-lg active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-45 sm:min-w-40 sm:px-8">Continue</button>
                </>}
              </div>
            </div>}
          </footer>}
        </main>
      </div>
    </div>
  );
}
