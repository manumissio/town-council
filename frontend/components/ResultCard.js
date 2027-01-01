import { useState, useEffect, useMemo, useRef } from "react";
import DOMPurify from "isomorphic-dompurify";
import { 
  MapPin, Calendar, FileText, ExternalLink, ChevronUp, ChevronDown, 
  Sparkles, Building2, Table as TableIcon, Loader2, Link2,
  Flag, AlertCircle, CheckCircle, Info
} from "lucide-react";
import DataTable from "./DataTable";
import LineageTimeline from "./LineageTimeline";
import {
  buildApiUrl,
  buildProtectedCatalogApiUrl,
  getApiHeaders,
  isDemoMode,
  readJsonResponse,
  TRENDS_DASHBOARD_ENABLED,
} from "../lib/api";
import { startTaskPolling } from "../lib/taskPolling";
import textFormatter from "../lib/textFormatter";

const { renderFormattedExtractedText } = textFormatter;
const AI_DISCLAIMER_TEXT = "AI-generated content may be incomplete or inaccurate. Verify against source documents.";
const AGENDA_DISCLAIMER_TEXT = "Agenda items may be incomplete or inaccurate. Verify against the source document.";
const RELATED_RECORD_RESPONSE_ERROR = "Related meetings response is unreadable.";
const PORTAL_PLACEHOLDER = "Legistar agenda item";
const VOTE_SOURCES = new Map([["manual", "Manual entry"], ["legistar", "Legistar"], ["llm_extracted", "AI-extracted"]]);
const LEGACY_AGENDA_COUNT = /^BLUF: Agenda includes \d+ substantive items\.\s+Why this matters:\s+- The agenda indicates upcoming decisions with potential fiscal, policy, or procedural effects\./;

function VoteDetails({ result, votes }) {
  if (!result && !votes) return null;
  const tallies = [
    ["Yes", votes?.yes_count], ["No", votes?.no_count],
    ["Abstain", votes?.abstain_count], ["Absent", votes?.absent_count],
  ];
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-slate-700">
      {result && <strong>Outcome: {result}</strong>}
      <span>Vote source: {VOTE_SOURCES.get(votes?.source) || "Unknown"}</span>
      {tallies.map(([label, count]) => Number.isInteger(count) && count >= 0 && (
        <span key={label}>{label}: {count}</span>
      ))}
      {Array.isArray(votes) && votes.length > 0 && (
        <span>{votes.length} vote {votes.length === 1 ? "entry" : "entries"}</span>
      )}
    </div>
  );
}

function isReadableStatus(status, catalogId) {
  if (status.catalog_id !== undefined && status.catalog_id !== catalogId) return false;
  if (status.summary != null && typeof status.summary !== "string") return false;
  if (status.summary_blocked_reason != null && typeof status.summary_blocked_reason !== "string") return false;
  const flags = [status.has_summary, status.summary_is_stale, status.summary_not_generated_yet];
  if (flags.some(flag => flag !== undefined && typeof flag !== "boolean")) return false;
  return status.summary !== undefined || flags.some(flag => flag !== undefined)
    || status.summary_blocked_reason || status.agenda_segmentation_status !== undefined
    || typeof status.agenda_not_generated_yet === "boolean";
}

function summaryDisplay(text, stale) {
  if (stale) return { label: "Outdated summary", text: "This summary is out of date. Check Full Text or regenerate the summary." };
  if (LEGACY_AGENDA_COUNT.test(text)) {
    return { label: "Earlier summary", text: "This earlier format can count headings as business. Check the source document or regenerate the summary." };
  }
  const fallback = text?.match(/\n- Source excerpt: (.+)\n[\s\S]*\nGeneration note: Deterministic fallback used because the local AI provider (.+)$/);
  if (fallback) return { label: "Source excerpt", text: `The local AI provider ${fallback[2]}\n\n${fallback[1]}` };
  return { label: "Saved summary", text };
}

/**
 * ResultCard Component
 * 
 * DESIGN: Uses a tabbed interface for Full Text, AI Summary, and Structured Agenda.
 * All AI features are "On-Demand" to minimize API costs and respect rate limits.
 */
export default function ResultCard({ hit, onTopicClick, onRelatedMeetingClick, initiallyExpanded = false }) {
  const activePollStopsRef = useRef([]);
  const recordLifetimeRef = useRef(null);
  useEffect(() => {
    const controller = new AbortController();
    recordLifetimeRef.current = controller;
    return () => controller.abort();
  }, []);
  const [isExpanded, setIsExpanded] = useState(initiallyExpanded);
  const [viewMode, setViewMode] = useState("text"); // 'text', 'summary', 'agenda'
  
  const statusRequest = useRef(0);
  const agendaRequest = useRef(0);
  const [canUseSearchSummary, setCanUseSearchSummary] = useState(true);
  const [topics, setTopics] = useState(hit.topics || []);
  const [summaryBlockReason, setSummaryBlockReason] = useState(null);
  const [topicsBlockReason, setTopicsBlockReason] = useState(null);
  const [agendaItems, setAgendaItems] = useState(hit.agenda_items || null);
  const [isLoadingAgendaItems, setIsLoadingAgendaItems] = useState(false);
  const [agendaLoadError, setAgendaLoadError] = useState(null);
  const [relatedMeetings, setRelatedMeetings] = useState(null);
  const [relatedLoadError, setRelatedLoadError] = useState(null);
  const [relatedRetryVersion, setRelatedRetryVersion] = useState(0);
  const [isGenerating, setIsGenerating] = useState(false);
  const [isTaggingTopics, setIsTaggingTopics] = useState(false);
  const [isSegmenting, setIsSegmenting] = useState(false);
  const [isExtracting, setIsExtracting] = useState(false);
  const [summaryActionError, setSummaryActionError] = useState(null);
  const [topicsActionError, setTopicsActionError] = useState(null);
  const [agendaActionError, setAgendaActionError] = useState(null);
  const [extractActionError, setExtractActionError] = useState(null);
  const [extractedTextOverride, setExtractedTextOverride] = useState(null);
  const [isLoadingCanonicalText, setIsLoadingCanonicalText] = useState(false);
  const [canonicalTextLoadError, setCanonicalTextLoadError] = useState(null);
  const [canonicalTextFetchFailed, setCanonicalTextFetchFailed] = useState(false);
  const [derivedStatus, setDerivedStatus] = useState(null);
  const [isCheckingStatus, setIsCheckingStatus] = useState(false);
  const [derivedStatusLoadError, setDerivedStatusLoadError] = useState(null);
  const [isLoadingRelated, setIsLoadingRelated] = useState(false);
  const [isReporting, setIsReporting] = useState(false);
  const [reportStatus, setReportStatus] = useState(null); // 'loading', 'success', 'error'
  const [reportActionError, setReportActionError] = useState(null);
  const demoMode = isDemoMode();
  const canMutate = !demoMode;
  const sourceUrl = !demoMode && /^https?:\/\//i.test(hit.url || "") ? hit.url : null;

  // Readability is a display concern only: keep DB content raw, format in UI.
  const fullTextSource = useMemo(() => {
    // Use the canonical DB text when we have it, even if it's empty:
    // an empty string means "not extracted yet" (common after startup purge).
    if (typeof extractedTextOverride === "string") return extractedTextOverride;

    // Only fall back to the search snippet when we could not fetch canonical text.
    if (canonicalTextFetchFailed && typeof hit.content === "string") return hit.content;
    return "";
  }, [extractedTextOverride, canonicalTextFetchFailed, hit.content]);

  const formattedFullTextHtml = useMemo(() => {
    return renderFormattedExtractedText(fullTextSource);
  }, [fullTextSource]);

  const isAgendaItem = hit.result_type === 'agenda_item';
  const hasPairedSummary = derivedStatus?.summary !== undefined;
  const summaryIsStale = derivedStatus?.summary_is_stale || (!hasPairedSummary && hit.summary_is_stale);
  const topicsIsStale = (derivedStatus && derivedStatus.topics_is_stale) ?? hit.topics_is_stale ?? false;
  const summaryNotGeneratedYet = (derivedStatus && derivedStatus.summary_not_generated_yet) || false;
  // A search hit can predate a cancellation. The saved text and its status must travel together.
  const awaitingStatus = hit.catalog_id && !demoMode && !hasPairedSummary
    && (!derivedStatus || isCheckingStatus || derivedStatusLoadError);
  const allowIndexedText = canUseSearchSummary && !awaitingStatus && !hasPairedSummary
    && (demoMode || derivedStatus?.has_summary || derivedStatus?.summary_is_stale !== undefined)
    && derivedStatus?.has_summary !== false && !summaryNotGeneratedYet && !derivedStatus?.summary_blocked_reason;
  const summary = allowIndexedText ? hit.summary : derivedStatus?.summary;
  const summaryView = summaryDisplay(summary, summaryIsStale);
  const showSummaryDetails = summaryView.label === "Saved summary";
  const topicsNotGeneratedYet = (derivedStatus && derivedStatus.topics_not_generated_yet) || false;
  const agendaNotGeneratedYet = !agendaItems?.length && derivedStatus?.agenda_not_generated_yet === true;
  const effectiveSummaryBlockReason = (derivedStatus && derivedStatus.summary_blocked_reason) || summaryBlockReason;
  const missingSavedText = !canUseSearchSummary && !hasPairedSummary && !effectiveSummaryBlockReason
    && !summaryNotGeneratedYet && derivedStatus?.has_summary !== false;
  const effectiveTopicsBlockReason = (derivedStatus && derivedStatus.topics_blocked_reason) || topicsBlockReason;
  const summaryHasUnknowns = /\bunknowns:\b/i.test(summary || "");
  const summaryIsDeepBrief = /\bwhy this matters:\b/i.test(summary || "") && /\bdecision\/action requested:\b/i.test(summary || "");
  const summaryPartialMatch = (summary || "").match(/first\s+(\d+)\s+of\s+(\d+)\s+agenda items/i);
  const summaryPartialLabel = summaryPartialMatch ? `Partial (${summaryPartialMatch[1]}/${summaryPartialMatch[2]} items)` : null;
  const agendaConfirmedEmpty = derivedStatus?.agenda_is_empty === true && !derivedStatusLoadError;
  const hasSummaryPayload = Boolean((summary && summary.trim()) || (hit.summary_extractive && hit.summary_extractive.trim()));
  const hasTopicsPayload = Boolean(topics && topics.length > 0);
  const showAiDisclaimer = viewMode === "summary" && (hasSummaryPayload || hasTopicsPayload);
  const showAgendaDisclaimer = viewMode === "agenda" && Boolean(agendaItems && agendaItems.length > 0);
  const addPollStop = (stopFn) => {
    if (typeof stopFn === "function") {
      activePollStopsRef.current.push(stopFn);
    }
  };
  const handleTopicClick = (topic) => {
    // Topics are meant to be a quick way to narrow the search.
    // We keep this simple: clicking a topic sets the main search query
    // (handled in the parent page).
    if (onTopicClick) onTopicClick(topic);
  };

  const handleReportIssue = async (issueType) => {
    if (!canMutate) return;
    setReportStatus('loading');
    setReportActionError(null);
    try {
      const res = await fetch(`/api/report-issue`, {
        method: "POST",
        headers: getApiHeaders({ json: true }),
        body: JSON.stringify({
          event_id: hit.event_id || hit.id,
          issue_type: issueType,
          description: "Reported from web UI"
        })
      });
      await readJsonResponse(res, "Report issue");
      if (res.ok) {
        setReportStatus('success');
        // Hide the form after 3 seconds of success
        setTimeout(() => {
          setIsReporting(false);
          setReportStatus(null);
        }, 3000);
      } else {
        setReportStatus('error');
      }
    } catch (err) {
      console.error("Reporting failed", err);
      setReportStatus('error');
      setReportActionError(err instanceof Error ? err.message : "Report issue failed.");
    }
  };

  // Fetch related meetings when expanded
  useEffect(() => {
    if (!isExpanded || !hit.related_ids?.length || relatedMeetings !== null) return;
    const controller = new AbortController();
    void fetchRelatedMeetings(controller.signal);
    return () => controller.abort();
  }, [isExpanded, hit.related_ids, relatedMeetings, relatedRetryVersion]);

  // Fetch derived staleness status (summary/topics) when expanded so the UI can
  // show "stale" badges after a re-extraction.
  useEffect(() => {
    if (!isExpanded || !hit.catalog_id) return;
    const controller = new AbortController();
    fetchDerivedStatus(controller.signal);
    return () => controller.abort();
  }, [isExpanded, hit.catalog_id]);

  // Full Text should come from the DB, not from the search index.
  // Meilisearch results can be stale after startup purge or indexing changes.
  useEffect(() => {
    if (!isExpanded || !hit.catalog_id) return;
    const controller = new AbortController();
    fetchCanonicalContent(controller.signal);
    return () => controller.abort();
  }, [isExpanded, hit.catalog_id]);

  useEffect(() => {
    if (!isExpanded || viewMode !== "agenda" || !hit.catalog_id || demoMode || agendaItems !== null) return;
    fetchAgendaItems();
  }, [isExpanded, viewMode, hit.catalog_id, demoMode, agendaItems]);

  useEffect(() => {
    return () => {
      for (const stop of activePollStopsRef.current) {
        try {
          stop();
        } catch (error) {
          console.error("Unable to stop record task polling", error);
        }
      }
      activePollStopsRef.current = [];
    };
  }, []);

  const fetchDerivedStatus = async (signal) => {
    signal ??= recordLifetimeRef.current?.signal;
    if (!hit.catalog_id || signal?.aborted) return;
    const request = ++statusRequest.current;
    setIsCheckingStatus(true);
    setDerivedStatusLoadError(null);
    try {
      const res = await fetch(buildProtectedCatalogApiUrl(`/catalog/${hit.catalog_id}/derived_status`), {
        headers: getApiHeaders(),
        signal,
      });
      const data = await readJsonResponse(res, "Load derived status");
      if (signal?.aborted || request !== statusRequest.current) return;
      if (!isReadableStatus(data, hit.catalog_id)) throw new Error("Could not read this meeting's status.");
      setDerivedStatus(data);
    } catch (err) {
      if (signal?.aborted || request !== statusRequest.current) return;
      console.error("Failed to fetch derived status", err);
      setDerivedStatusLoadError(err instanceof Error ? err.message : "Failed to load derived status.");
    } finally {
      if (!signal?.aborted && request === statusRequest.current) setIsCheckingStatus(false);
    }
  };

  const fetchCanonicalContent = async (signal) => {
    signal ??= recordLifetimeRef.current?.signal;
    if (!hit.catalog_id || signal?.aborted) return;
    setIsLoadingCanonicalText(true);
    setCanonicalTextLoadError(null);
    try {
      const res = await fetch(buildProtectedCatalogApiUrl(`/catalog/${hit.catalog_id}/content`), {
        headers: getApiHeaders(),
        signal,
      });
      const data = await readJsonResponse(res, "Load extracted text");
      if (signal?.aborted) return;
      setExtractedTextOverride(typeof data.content === "string" ? data.content : "");
      setCanonicalTextFetchFailed(false);
    } catch (err) {
      if (signal?.aborted) return;
      console.error("Failed to fetch canonical text", err);
      setCanonicalTextFetchFailed(true);
      setCanonicalTextLoadError(err instanceof Error ? err.message : "Failed to load extracted text.");
    } finally {
      if (!signal?.aborted) setIsLoadingCanonicalText(false);
    }
  };

  const fetchAgendaItems = async (signal) => {
    signal ??= recordLifetimeRef.current?.signal;
    if (!hit.catalog_id || demoMode || signal?.aborted) return;
    const request = ++agendaRequest.current;
    setIsLoadingAgendaItems(true);
    setAgendaLoadError(null);
    try {
      const res = await fetch(buildProtectedCatalogApiUrl(`/catalog/${hit.catalog_id}/agenda_items`), {
        headers: getApiHeaders(),
        signal,
      });
      const data = await readJsonResponse(res, "Load agenda items");
      if (signal?.aborted || request !== agendaRequest.current) return;
      if (!Array.isArray(data.items) || (data.catalog_id !== undefined && data.catalog_id !== hit.catalog_id)) {
        throw new Error("Saved agenda response is unreadable.");
      }
      setAgendaItems(data.items);
    } catch (err) {
      if (signal?.aborted || request !== agendaRequest.current) return;
      console.error("Failed to fetch agenda items", err);
      setAgendaLoadError(err instanceof Error ? err.message : "Failed to load agenda items.");
    } finally {
      if (!signal?.aborted && request === agendaRequest.current) setIsLoadingAgendaItems(false);
    }
  };

  const fetchRelatedMeetings = async (signal) => {
    setIsLoadingRelated(true);
    setRelatedLoadError(null);
    try {
      const params = new URLSearchParams();
      hit.related_ids.forEach(id => params.append('ids', id));
      
      const res = await fetch(buildApiUrl(`/catalog/batch?${params.toString()}`), {
        headers: getApiHeaders({ useAuth: canMutate }), signal,
      });
      const meetings = await readJsonResponse(res, "Load related meetings");
      if (!Array.isArray(meetings) || !meetings.every(meeting => meeting && Number.isInteger(meeting.id) && meeting.id > 0 && typeof meeting.title === "string")) {
        throw new Error(RELATED_RECORD_RESPONSE_ERROR);
      }
      if (!signal.aborted) setRelatedMeetings(meetings);
    } catch (err) {
      if (!signal.aborted) setRelatedLoadError(err instanceof Error ? err.message : RELATED_RECORD_RESPONSE_ERROR);
    } finally {
      if (!signal.aborted) setIsLoadingRelated(false);
    }
  };

  const handleGenerateSummary = async ({ force = false } = {}) => {
    if (!hit.catalog_id || demoMode) return;
    const signal = recordLifetimeRef.current?.signal;
    
    setIsGenerating(true);
    setSummaryActionError(null);
    try {
      const url = new URL(`/api/summarize/${hit.catalog_id}`, window.location.origin);
      if (force) url.searchParams.set("force", "true");

      const res = await fetch(url.pathname + url.search, {
        method: "POST",
        signal,
        headers: getApiHeaders()
      });
      const data = await readJsonResponse(res, "Generate summary");
      if (signal?.aborted) return;
      // A search hit predates this request. Only a saved summary can confirm the result.
      setCanUseSearchSummary(false);
      
      if ((data.status === 'cached' || data.status === 'stale') && data.summary) {
        setSummaryBlockReason(null);
        setIsGenerating(false);
        fetchDerivedStatus();
      } else if (data.status === "blocked_low_signal" || data.status === "blocked_ungrounded") {
        setSummaryBlockReason(data.reason || "Not enough extracted text to generate a reliable summary.");
        setIsGenerating(false);
        fetchDerivedStatus();
      } else if (data.task_id) {
        addPollStop(startTaskPolling(data.task_id, async (result, signal) => {
          if (result && (result.status === "blocked_low_signal" || result.status === "blocked_ungrounded")) {
            setSummaryBlockReason(result.reason || "Not enough extracted text to generate a reliable summary.");
          } else {
            setSummaryBlockReason(null);
          }
          setIsGenerating(false);
          await fetchDerivedStatus(signal);
        }, (error) => {
          setSummaryActionError(error ? `Summary generation failed: ${error}` : "Summary generation failed.");
          setIsGenerating(false);
        }));
      } else {
        setIsGenerating(false);
      }
    } catch (err) {
      if (signal?.aborted) return;
      console.error("AI Generation failed", err);
      setSummaryActionError(err instanceof Error ? err.message : "Summary generation failed.");
      setIsGenerating(false);
    }
  };

  const handleGenerateTopics = async ({ force = false } = {}) => {
    if (!hit.catalog_id || demoMode) return;
    const signal = recordLifetimeRef.current?.signal;
    setIsTaggingTopics(true);
    setTopicsActionError(null);
    try {
      const url = new URL(`/api/topics/${hit.catalog_id}`, window.location.origin);
      if (force) url.searchParams.set("force", "true");

      const res = await fetch(url.pathname + url.search, {
        method: "POST",
        signal,
        headers: getApiHeaders(),
      });
      const data = await readJsonResponse(res, "Generate topics");
      if (signal?.aborted) return;

      if ((data.status === "cached" || data.status === "stale") && data.topics) {
        setTopics(data.topics || []);
        setTopicsBlockReason(null);
        setIsTaggingTopics(false);
        fetchDerivedStatus();
      } else if (data.status === "blocked_low_signal") {
        setTopics([]);
        setTopicsBlockReason(data.reason || "Not enough extracted text to generate reliable topics.");
        setIsTaggingTopics(false);
        fetchDerivedStatus();
      } else if (data.task_id) {
        addPollStop(startTaskPolling(
          data.task_id,
          async (result, signal) => {
            if (result && result.status === "blocked_low_signal") {
              setTopics([]);
              setTopicsBlockReason(result.reason || "Not enough extracted text to generate reliable topics.");
            } else {
              setTopics((result && result.topics) || []);
              setTopicsBlockReason(null);
            }
            setIsTaggingTopics(false);
            await fetchDerivedStatus(signal);
          },
          (error) => {
            setTopicsActionError(error ? `Topic generation failed: ${error}` : "Topic generation failed.");
            setIsTaggingTopics(false);
          }
        ));
      } else {
        setIsTaggingTopics(false);
      }
    } catch (err) {
      if (signal?.aborted) return;
      console.error("Topic generation failed", err);
      setTopicsActionError(err instanceof Error ? err.message : "Topic generation failed.");
      setIsTaggingTopics(false);
    }
  };

  const handleGenerateAgenda = async ({ force = false } = {}) => {
    if (!hit.catalog_id || demoMode) return;
    const signal = recordLifetimeRef.current?.signal;
    
    setIsSegmenting(true);
    setAgendaActionError(null);
    try {
      const url = new URL(`/api/segment/${hit.catalog_id}`, window.location.origin);
      if (force) url.searchParams.set("force", "true");

      const res = await fetch(url.pathname + url.search, {
        method: "POST",
        signal,
        headers: getApiHeaders()
      });
      const data = await readJsonResponse(res, "Segment agenda");
      if (signal?.aborted) return;
      
      // Task rows are assembled before vote extraction. Read the same saved rows as a fresh visit.
      const refreshSavedAgenda = async (_result, signal) => {
        await Promise.all([fetchDerivedStatus(signal), fetchAgendaItems(signal)]);
        if (!signal?.aborted) setIsSegmenting(false);
      };
      if (data.status === 'cached') {
        await refreshSavedAgenda(data, signal);
      } else if (data.task_id) {
        addPollStop(startTaskPolling(data.task_id, refreshSavedAgenda, (error) => {
          setAgendaActionError(error ? `Agenda segmentation failed: ${error}` : "Agenda segmentation failed.");
          setIsSegmenting(false);
        }));
      } else {
        setIsSegmenting(false);
      }
    } catch (err) {
      if (signal?.aborted) return;
      console.error("Agenda segmentation failed", err);
      setAgendaActionError(err instanceof Error ? err.message : "Agenda segmentation failed.");
      setIsSegmenting(false);
    }
  };

  const handleReextractText = async ({ ocrFallback = true } = {}) => {
    if (!hit.catalog_id || demoMode) return;
    const signal = recordLifetimeRef.current?.signal;
    setIsExtracting(true);
    setExtractActionError(null);
    try {
      const url = new URL(`/api/extract/${hit.catalog_id}`, window.location.origin);
      url.searchParams.set("force", "true");
      if (ocrFallback) url.searchParams.set("ocr_fallback", "true");

      const res = await fetch(url.pathname + url.search, {
        method: "POST",
        signal,
        headers: getApiHeaders(),
      });
      const data = await readJsonResponse(res, "Re-extract text");
      if (signal?.aborted) return;
      if (data.status === "cached") {
        // Pull fresh text from the DB endpoint even when cached so the UI refreshes.
        await fetchCanonicalContent();
        setIsExtracting(false);
        fetchDerivedStatus();
        return;
      }

      if (data.task_id) {
        addPollStop(startTaskPolling(
          data.task_id,
          async (_result, signal) => {
            await fetchCanonicalContent(signal);
            if (signal.aborted) return;
            setIsExtracting(false);
            await fetchDerivedStatus(signal);
          },
          (error) => {
            setExtractActionError(error ? `Re-extraction failed: ${error}` : "Re-extraction failed.");
            setIsExtracting(false);
          }
        ));
        return;
      }

      setIsExtracting(false);
    } catch (err) {
      if (signal?.aborted) return;
      console.error("Re-extraction failed", err);
      setExtractActionError(err instanceof Error ? err.message : "Re-extraction failed.");
      setIsExtracting(false);
    }
  };

  return (
    <div className={`group bg-white border rounded-2xl shadow-sm hover:shadow-md transition-all duration-200 overflow-hidden text-left ${isAgendaItem ? 'border-blue-100 ring-1 ring-blue-50/50' : 'border-gray-200'}`}>
      <div className="p-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:justify-between items-start mb-4">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex items-center gap-2 mb-1">
               {isAgendaItem && (
                 <span className="bg-blue-600 text-white text-[9px] font-black uppercase tracking-tighter px-1.5 py-0.5 rounded flex items-center gap-1 shadow-sm">
                   <Sparkles className="w-2.5 h-2.5" /> Agenda entry
                 </span>
               )}
               <h2 className="min-w-0 break-words text-xl font-bold text-gray-900 group-hover:text-blue-600 transition-colors leading-tight cursor-pointer" onClick={() => setIsExpanded(!isExpanded)}>
                {/* For agenda items, prefer the raw title. Meilisearch highlighting injects <em> tags into _formatted.title,
                    and rendering that as plain text looks broken (the snippet already highlights the match). */}
                {isAgendaItem ? (hit.title || "Untitled Agenda Item") : (hit.event_name || "Untitled Meeting")}
              </h2>
            </div>
            
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px] text-gray-500">
              <span className="inline-flex items-center gap-1.5 font-bold text-blue-700 bg-blue-50 px-2.5 py-0.5 rounded-lg uppercase tracking-wider text-[10px]">
                <MapPin className="w-3 h-3" /> {hit.city}
              </span>
              {isAgendaItem && (
                <>
                  <span className="text-gray-400 italic">Part of: {hit.event_name}</span>
                  {hit.classification && hit.classification !== "Agenda Item" && (
                    <span className="bg-purple-50 text-purple-600 px-2 py-0.5 rounded text-[10px] font-bold uppercase">{hit.classification}</span>
                  )}
                  <VoteDetails result={hit.result} votes={hit.votes} />
                </>
              )}
              <span className="inline-flex items-center gap-1.5">
                <Calendar className="w-4 h-4 text-gray-400" /> {hit.date ? new Date(hit.date).toLocaleDateString(undefined, { dateStyle: 'long', timeZone: 'UTC' }) : "Unknown Date"}
              </span>
              {!isAgendaItem && (
                <span className="inline-flex min-w-0 items-center gap-1.5 opacity-75">
                  <FileText className="w-4 h-4 shrink-0 text-gray-400" /> <span className="break-all">{hit.filename}</span>
                </span>
              )}
              {!isAgendaItem && Boolean(hit.content_truncated) && (
                <span className="bg-amber-50 text-amber-700 px-2 py-0.5 rounded text-[10px] font-bold uppercase">
                  Search text truncated
                </span>
              )}
            </div>
          </div>
          
          <div className="flex shrink-0 gap-2 self-end sm:self-auto">
            <button 
              onClick={() => setIsReporting(!isReporting)}
              disabled={!canMutate}
              className={`p-2.5 rounded-xl transition-all border disabled:opacity-40 disabled:cursor-not-allowed ${isReporting ? 'bg-red-50 text-red-600 border-red-200' : 'bg-gray-50 text-gray-400 hover:bg-red-50 hover:text-red-600 border-transparent hover:border-red-100'}`}
              title={canMutate ? "Report Data Error" : "Unavailable in static demo mode"}
            >
              <Flag className="w-5 h-5" />
            </button>
            {sourceUrl ? <a
              href={sourceUrl}
              target="_blank" 
              rel="noopener noreferrer"
              className="p-2.5 bg-gray-50 text-gray-400 hover:bg-blue-50 hover:text-blue-600 rounded-xl transition-all border border-transparent hover:border-blue-100"
              title="Open source document"
            >
              <ExternalLink className="w-5 h-5" />
            </a> : <span className="text-xs text-gray-500">{demoMode ? "Synthetic source; no original PDF" : "Source link unavailable"}</span>}
            <button 
              onClick={() => setIsExpanded(!isExpanded)}
              className={`p-2.5 rounded-xl transition-all border ${isExpanded ? 'bg-blue-600 text-white border-blue-600 shadow-lg shadow-blue-200' : 'bg-gray-50 text-gray-400 hover:bg-gray-100 hover:text-gray-600 border-transparent'}`}
              title={isExpanded ? "Collapse Document" : "Expand Document Text"}
            >
              {isExpanded ? <ChevronUp className="w-5 h-5" /> : <ChevronDown className="w-5 h-5" />}
            </button>
          </div>
        </div>

        {isReporting && (
          <div className="mb-6 p-4 bg-red-50/50 border border-red-100 rounded-2xl animate-in fade-in zoom-in-95 duration-200">
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2 text-red-700 font-bold text-[11px] uppercase tracking-widest">
                <AlertCircle className="w-4 h-4" />
                Report Data Issue
              </div>
              <button onClick={() => setIsReporting(false)} className="text-gray-400 hover:text-gray-600 text-xs font-medium">Cancel</button>
            </div>
            
            {reportStatus === 'success' ? (
              <div className="py-4 flex flex-col items-center gap-2 text-center">
                <div className="bg-green-100 p-2 rounded-full">
                  <CheckCircle className="w-6 h-6 text-green-600" />
                </div>
                <p className="text-sm font-bold text-green-800">Thank you! Report received.</p>
                <p className="text-[11px] text-green-600">Our team will review this meeting.</p>
              </div>
            ) : (
              <div className="space-y-3">
                {reportActionError && (
                  <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700">
                    {reportActionError}
                  </div>
                )}
                <p className="text-xs text-red-600/70 mb-3">What seems to be the problem with this data?</p>
                <div className="grid grid-cols-2 gap-2">
                  {[
                    { id: 'broken_link', label: 'Broken Link' },
                    { id: 'garbled_text', label: 'Garbled Text' },
                    { id: 'wrong_city', label: 'Wrong City' },
                    { id: 'other', label: 'Other Issue' }
                  ].map((type) => (
                    <button
                      key={type.id}
                      disabled={reportStatus === 'loading'}
                      onClick={() => handleReportIssue(type.id)}
                      className="px-3 py-2 bg-white border border-red-100 text-[11px] font-bold text-gray-700 rounded-xl hover:bg-red-600 hover:text-white hover:border-red-600 transition-all text-left flex items-center justify-between group"
                    >
                      {type.label}
                      {reportStatus === 'loading' ? <Loader2 className="w-3 h-3 animate-spin" /> : <ChevronDown className="w-3 h-3 -rotate-90 opacity-0 group-hover:opacity-100" />}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {!isExpanded && (
          <div className="mb-2">
            {isAgendaItem ? (
              <p 
                className="text-gray-600 text-sm leading-relaxed line-clamp-3"
                dangerouslySetInnerHTML={{
                  __html: hit.description === PORTAL_PLACEHOLDER ? "" : DOMPurify.sanitize(hit._formatted?.description || hit.description || "No description available.")
                }}
              />
            ) : (
              hit._formatted && hit._formatted.content ? (
                <p 
                  className="text-gray-600 text-sm leading-relaxed line-clamp-3"
                  dangerouslySetInnerHTML={{
                    __html: DOMPurify.sanitize(hit._formatted.content)
                  }}
                />
              ) : (
                <p className="text-gray-600 text-sm line-clamp-3">{hit.content}</p>
              )
            )}
          </div>
        )}

        {isExpanded && (
          <div className="mt-6 space-y-6 animate-in fade-in slide-in-from-top-2 duration-300">
            <div className="flex items-center justify-between p-2 bg-gray-50 rounded-2xl border border-gray-100">
              <div className="flex gap-1 p-1 bg-white rounded-xl border border-gray-100 shadow-sm overflow-x-auto">
                <button 
                  onClick={() => setViewMode("text")}
                  className={`px-4 py-2 text-xs font-bold rounded-lg transition-all whitespace-nowrap ${viewMode === "text" ? 'bg-blue-600 text-white shadow-sm' : 'text-gray-500 hover:bg-gray-50'}`}
                >
                  Full Text
                </button>
                {!isAgendaItem && (
                  <button 
                    onClick={() => setViewMode("agenda")}
                    className={`px-4 py-2 text-xs font-bold rounded-lg transition-all flex items-center gap-2 whitespace-nowrap ${viewMode === "agenda" ? 'bg-indigo-600 text-white shadow-sm' : 'text-gray-500 hover:bg-gray-50'}`}
                  >
                    <TableIcon className={`w-3.5 h-3.5 ${viewMode === "agenda" ? 'text-white' : 'text-indigo-500'}`} />
                    Structured Agenda
                  </button>
                )}
                <button 
                  onClick={() => setViewMode("summary")}
                  className={`px-4 py-2 text-xs font-bold rounded-lg transition-all flex items-center gap-2 whitespace-nowrap ${viewMode === "summary" ? 'bg-purple-600 text-white shadow-sm' : 'text-gray-500 hover:bg-gray-50'}`}
                >
                  <Sparkles className={`w-3.5 h-3.5 ${viewMode === "summary" ? 'text-white' : 'text-purple-500'}`} />
                  AI Summary
                </button>
              </div>
	              <span className="hidden sm:block px-4 text-[10px] font-bold text-gray-400 uppercase tracking-widest">
	                {demoMode ? "Demo Mode" : (viewMode === "text" ? "Extracted Text" : (viewMode === "agenda" ? "Agenda items" : "Local AI"))}
	              </span>
            </div>

            <div className="relative">
              {demoMode && (
                <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2">
                  <p className="text-[12px] text-amber-800">
                    Demo mode uses static fixtures. AI generation, segmentation, topic tagging, and re-extraction are disabled.
                  </p>
                </div>
              )}
              {derivedStatusLoadError && (
                <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] text-amber-800">
                  {derivedStatusLoadError}
                  <button className="underline ml-2" onClick={() => fetchDerivedStatus()}>Retry status</button>
                </div>
              )}
              {viewMode === "summary" ? (
                <div className="p-8 bg-purple-50/30 border border-purple-100 rounded-3xl space-y-6">
                    <div className="space-y-3">
                      <div className="flex items-center gap-2 text-purple-700 font-bold text-[11px] uppercase tracking-widest">
                        <Sparkles className="w-4 h-4" />
                        Executive Summary
                      </div>
                      {summaryActionError && (
                        <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] text-amber-800">
                          {summaryActionError}
                        </div>
                      )}
                      {showAiDisclaimer && (
                        <div className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2">
                          <p className="text-[12px] text-slate-600 flex items-center gap-2">
                            <Info className="w-3.5 h-3.5 shrink-0 text-slate-500" />
                            <span>{AI_DISCLAIMER_TEXT}</span>
                          </p>
                        </div>
                      )}
                    {awaitingStatus ? (
                      <p role="status">{derivedStatusLoadError ? "Summary unavailable. Retry status to check the saved text." : "Checking saved summary..."}</p>
                    ) : missingSavedText ? (
                      <p role="status">Summary unavailable. <button className="underline" onClick={() => fetchDerivedStatus()}>Retry status</button></p>
                    ) : summary ? (
		                        <div className="space-y-4">
                            {summaryBlockReason && (
                              <p role="status" className="text-sm text-amber-800">
                                Summary not updated: {summaryBlockReason}
                              </p>
                            )}
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="bg-purple-100 text-purple-700 text-[9px] font-black uppercase px-1.5 py-0.5 rounded shadow-sm">{summaryView.label}</span>
		                          {summaryIsStale && (
		                            <span className="bg-amber-100 text-amber-800 text-[9px] font-black uppercase px-1.5 py-0.5 rounded shadow-sm">
		                              Stale
		                            </span>
		                          )}
                              {showSummaryDetails && (
                                <span className="bg-slate-100 text-slate-700 text-[9px] font-black uppercase px-1.5 py-0.5 rounded shadow-sm">
                                  Freshness unknown
                                </span>
                              )}
                              {showSummaryDetails && summaryIsDeepBrief && (
                                <span className="bg-indigo-100 text-indigo-700 text-[9px] font-black uppercase px-1.5 py-0.5 rounded shadow-sm">
                                  Single-item deep brief
                                </span>
                              )}
                              {showSummaryDetails && summaryHasUnknowns && (
                                <span className="bg-slate-100 text-slate-700 text-[9px] font-black uppercase px-1.5 py-0.5 rounded shadow-sm">
                                  Unknowns present
                                </span>
                              )}
                              {showSummaryDetails && summaryPartialLabel && (
                                <span className="bg-blue-100 text-blue-700 text-[9px] font-black uppercase px-1.5 py-0.5 rounded shadow-sm">
                                  {summaryPartialLabel}
                                </span>
                              )}
		                        </div>
		                        <p className="text-gray-800 text-[15px] whitespace-pre-line leading-relaxed">
                              {summaryView.text}
		                        </p>
	                        <button
	                          type="button"
	                          onClick={() => handleGenerateSummary({ force: true })}
	                          disabled={!canMutate || isGenerating}
	                          className="text-[10px] font-bold text-purple-600 hover:text-purple-800 flex items-center gap-1 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
	                          title={canMutate ? "Regenerate the cached summary (useful after summarization logic changes)" : "Unavailable in static demo mode"}
	                        >
	                          <Sparkles className="w-3 h-3" /> Regenerate summary
	                        </button>
	                      </div>
                    ) : effectiveSummaryBlockReason ? (
                      <div className="space-y-4">
                        <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4">
                          <p className="text-[12px] font-bold text-amber-800 uppercase tracking-wide">Summary blocked</p>
                          <p className="text-[13px] text-amber-700 mt-1">{effectiveSummaryBlockReason}</p>
                        </div>
                        <div className="flex gap-3 items-center">
                          {canMutate && hit.catalog_id && (
                            <button
                              type="button"
                              onClick={() => handleReextractText({ ocrFallback: true })}
                              disabled={isExtracting}
                              className="text-[10px] font-bold text-blue-600 hover:text-blue-800 underline underline-offset-4 disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                              {isExtracting ? "Re-extracting..." : "Re-extract text"}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleGenerateSummary({ force: true })}
                            disabled={!canMutate || isGenerating}
                            className="text-[10px] font-bold text-purple-600 hover:text-purple-800 flex items-center gap-1 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                          >
                            <Sparkles className="w-3 h-3" /> Retry summary
                          </button>
                        </div>
                      </div>
                    ) : allowIndexedText && !summaryIsStale && hit.summary_extractive ? (
                      <div className="space-y-4">
                        <div className="flex items-center justify-between">
                          <span className="bg-indigo-100 text-indigo-700 text-[9px] font-black uppercase px-1.5 py-0.5 rounded shadow-sm">Local Fast-Pass AI</span>
	                          <button 
	                            onClick={() => handleGenerateSummary()}
	                            disabled={!canMutate || isGenerating}
	                            className="text-[10px] font-bold text-purple-600 hover:text-purple-800 flex items-center gap-1 transition-colors"
	                          >
	                            <Sparkles className="w-3 h-3" /> Upgrade to Local Generative AI
	                          </button>
                        </div>
                        <p className="text-gray-700 text-[14px] leading-relaxed line-clamp-6">
                          {hit.summary_extractive}
                        </p>
                      </div>
                    ) : (
                      <div className="py-6 flex flex-col items-center justify-center border-2 border-dashed border-purple-200 rounded-3xl bg-white/50">
                        <div className="mb-4 bg-purple-100 p-3 rounded-full">
                          <Sparkles className="w-6 h-6 text-purple-600" />
                        </div>
                        <h4 className="font-bold text-purple-900 mb-1">
                          {summaryNotGeneratedYet ? "Not generated yet" : "No summary yet"}
                        </h4>
                        <p className="text-purple-600/60 text-xs mb-6 max-w-[240px] text-center">
                          {demoMode ? "Missing summary is intentional in this sample. Generation is unavailable in the read-only preview." : "Generate an executive summary using local AI."}
                        </p>
	                        <button 
	                          onClick={() => handleGenerateSummary()}
	                          disabled={!canMutate || isGenerating}
	                          className="px-6 py-2.5 bg-purple-600 text-white text-xs font-bold rounded-xl shadow-lg shadow-purple-200 hover:bg-purple-700 transition-all active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
	                        >
                          {isGenerating ? (
                            <><Loader2 className="w-4 h-4 animate-spin" /> Reading...</>
                          ) : (
                            <><Sparkles className="w-3.5 h-3.5" /> Generate Local Summary</>
                          )}
                        </button>
                      </div>
                    )}
                  </div>

                  {(hit.entities || (topics && topics.length > 0) || effectiveTopicsBlockReason || topicsActionError || topicsNotGeneratedYet) && (
                    <div className="grid md:grid-cols-2 gap-6 pt-6 border-t border-purple-100">
                      {hit.entities && (
                        <div className="space-y-3">
                          <div className="text-[10px] font-bold text-purple-400 uppercase tracking-widest">Entities Mentioned</div>
                          <div className="flex flex-wrap gap-2">
                            {(hit.entities.orgs || []).slice(0, 8).map((org, i) => (
                              <span key={`org-${i}`} className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-white border border-purple-100 text-gray-700 text-[11px] rounded-xl shadow-sm font-medium">
                                <Building2 className="w-3.5 h-3.5 text-purple-400" /> {org}
                              </span>
                            ))}
                          </div>
                        </div>
                      )}
			                      {(topics && topics.length > 0) || effectiveTopicsBlockReason || topicsActionError || topicsNotGeneratedYet ? (
		                        <div className="space-y-3">
		                          <div className="flex items-center justify-between">
		                            <div className="flex items-center gap-2">
		                              <div className="text-[10px] font-bold text-purple-400 uppercase tracking-widest">Discovered Topics</div>
		                              {topicsIsStale && (
		                                <span className="bg-amber-100 text-amber-800 text-[9px] font-black uppercase px-1.5 py-0.5 rounded shadow-sm" title="The extracted text changed after these topics were generated.">
		                                  Stale
		                                </span>
		                              )}
                                  {topicsNotGeneratedYet && !topicsIsStale && !effectiveTopicsBlockReason && (
                                    <span className="bg-slate-100 text-slate-700 text-[9px] font-black uppercase px-1.5 py-0.5 rounded shadow-sm">
                                      Not generated yet
                                    </span>
                                  )}
		                            </div>
		                            {canMutate && hit.catalog_id && (
		                              <button
		                                type="button"
		                                onClick={() => handleGenerateTopics({ force: true })}
		                                disabled={isTaggingTopics}
		                                className="text-[10px] font-bold text-purple-600 hover:text-purple-800 flex items-center gap-1 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
		                                title="Regenerate topic tags for this catalog (explicit action; does not run automatically)."
		                              >
		                                <Sparkles className="w-3 h-3" /> Regenerate topics
		                              </button>
		                            )}
		                          </div>
                              {effectiveTopicsBlockReason ? (
                                <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2">
                                  <p className="text-[12px] text-amber-700">Topics unavailable: {effectiveTopicsBlockReason}</p>
                                </div>
                              ) : topicsActionError ? (
                                <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2">
                                  <p className="text-[12px] text-amber-700">{topicsActionError}</p>
                                </div>
                              ) : topicsNotGeneratedYet ? (
                                <div className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2">
                                  <p className="text-[12px] text-slate-700">Topics are not generated yet.</p>
                                </div>
                              ) : (
		                            <div className="flex flex-wrap gap-2">
		                              {(topics || []).map((topic, i) => (
		                                <button
		                                  key={i}
		                                  type="button"
		                                  onClick={() => handleTopicClick(topic)}
		                                  disabled={topicsIsStale}
		                                  className={`px-3 py-1.5 text-[11px] font-bold rounded-xl border uppercase tracking-tight transition-colors ${
		                                    topicsIsStale
		                                      ? "bg-gray-100 text-gray-400 border-gray-200 cursor-not-allowed"
		                                      : "bg-purple-100/50 text-purple-700 border-purple-200 hover:bg-purple-100 hover:border-purple-300"
		                                  }`}
		                                  title={topicsIsStale ? "Topics are stale; regenerate to use them for search." : "Search for this topic"}
		                                >
		                                  #{topic}
		                                </button>
		                              ))}
	                            </div>
                              )}
	                        </div>
	                      ) : null}
                    </div>
                  )}
                </div>
              ) : viewMode === "agenda" ? (
                <div className="p-8 bg-indigo-50/30 border border-indigo-100 rounded-3xl space-y-6">
                  <div className="space-y-3">
                    <div className="flex items-center gap-2 text-indigo-700 font-bold text-[11px] uppercase tracking-widest">
                      <TableIcon className="w-4 h-4" />
                      Agenda and meeting context
                      {agendaNotGeneratedYet && (
                        <span className="bg-slate-100 text-slate-700 text-[9px] font-black uppercase px-1.5 py-0.5 rounded shadow-sm">
                          Not generated yet
                        </span>
                      )}
                    </div>
                    {(agendaLoadError || agendaActionError) && (
                      <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] text-amber-800">
                        {agendaLoadError || agendaActionError}
                      </div>
                    )}
                    {isLoadingAgendaItems && (
                      <div className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-[12px] text-slate-600 flex items-center gap-2">
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        Loading structured agenda...
                      </div>
                    )}
                    {showAgendaDisclaimer && (
                      <div className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2">
                        <p className="text-[12px] text-slate-600 flex items-center gap-2">
                          <Info className="w-3.5 h-3.5 shrink-0 text-slate-500" />
                          <span>{AGENDA_DISCLAIMER_TEXT}</span>
                        </p>
                        {agendaItems.every(item => item.meeting_context) && (
                          <p className="mt-2 text-xs text-slate-700">Only meeting context was saved. Check Full Text or the source document for business items.</p>
                        )}
                        {agendaItems.some(item => !item.votes) && (
                          <p className="mt-2 text-xs text-slate-700">Missing vote details do not mean there was no vote. Check the minutes or the source document.</p>
                        )}
                      </div>
                    )}
                    {agendaItems && agendaItems.length > 0 ? (
                      <div className="grid gap-4">
                        {agendaItems.map((item, i) => (
                          <div key={i} className="p-4 bg-white border border-indigo-100 rounded-2xl shadow-sm hover:border-indigo-300 transition-colors group/item">
                            <div className="flex items-start gap-3">
                              <span className="bg-indigo-100 text-indigo-700 w-6 h-6 rounded-full flex items-center justify-center text-[10px] font-bold shrink-0">{item.order || i+1}</span>
                              <div className="min-w-0 flex-1 space-y-1 break-words">
                                {item.meeting_context && <span className="text-xs font-semibold text-slate-600">Meeting context</span>}
                                <div className="flex justify-between items-start">
                                  <h5 className="font-bold text-gray-900 text-sm leading-tight">{item.title}</h5>
                                </div>
                                {item.description !== PORTAL_PLACEHOLDER && (
                                  <p className="text-xs text-gray-600 leading-relaxed">{item.description}</p>
                                )}
                                <p className="text-xs text-gray-500">{demoMode ? "Synthetic sample item" : item.meeting_context ? "Saved row; verify against the source" : item.source === "catalog_agenda_items" ? "Saved agenda item; verify against the source" : "Derived agenda item; verify against the source"}</p>
                                {sourceUrl && Number.isInteger(item.page_number) && item.page_number > 0
                                  ? <span className="text-xs text-gray-500">Source page {item.page_number}; open the source document to verify.</span>
                                  : <span className="text-xs text-gray-500">{demoMode ? "No original source page in this sample" : "Source page unavailable"}</span>}
                                <VoteDetails result={item.result} votes={item.votes} />
                                {!item.meeting_context && item.classification && (
                                  <div className="pt-1 text-[10px] font-bold uppercase text-indigo-600">{item.classification}</div>
                                )}
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="py-12 flex flex-col items-center justify-center border-2 border-dashed border-indigo-200 rounded-3xl bg-white/50">
                        <div className="mb-4 bg-indigo-100 p-3 rounded-full">
                          <TableIcon className="w-6 h-6 text-indigo-600" />
                        </div>
                        <h4 className="font-bold text-indigo-900 mb-1">
                          {agendaLoadError ? "Agenda items unavailable" : derivedStatus?.agenda_segmentation_status === "failed" ? "Segmentation failed" : agendaNotGeneratedYet
                            ? "Not generated yet"
                            : agendaConfirmedEmpty ? "No items found" : derivedStatus?.has_content === false ? "Text not extracted" : "Agenda status unknown"}
                        </h4>
                        <p className="text-indigo-600/60 text-xs mb-6 max-w-[240px] text-center">
                          {agendaLoadError ? "Retry loading the stored agenda items." : agendaNotGeneratedYet ? "This document has not been segmented yet. No conclusion about its business items is available." : derivedStatus?.agenda_segmentation_status === "failed" ? "The last attempt failed. Any previously saved items remain available." : agendaConfirmedEmpty
                            ? "No agenda items were found in this document."
                            : "The available status does not establish whether this document has agenda items. Load its text and retry the status check."}
                        </p>
                        {agendaLoadError || isLoadingAgendaItems ? (
                          <button
                            onClick={() => fetchAgendaItems()}
                            disabled={isLoadingAgendaItems}
                            className="px-6 py-2.5 bg-indigo-600 text-white text-xs font-bold rounded-xl shadow-lg shadow-indigo-200 hover:bg-indigo-700 transition-all active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed"
                          >
                            Retry loading agenda
                          </button>
                        ) : <button
                          onClick={handleGenerateAgenda}
                          disabled={!canMutate || isSegmenting}
                          className="px-6 py-2.5 bg-indigo-600 text-white text-xs font-bold rounded-xl shadow-lg shadow-indigo-200 hover:bg-indigo-700 transition-all active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
                        >
                          {isSegmenting ? (
                            <><Loader2 className="w-4 h-4 animate-spin" /> Splitting...</>
                          ) : (
                            <><Sparkles className="w-3.5 h-3.5" /> {agendaItems && agendaItems.length === 0 ? "Retry Segmentation" : "Segment Agenda Items"}</>
                          )}
                        </button>}
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <div className="p-8 bg-gray-50/50 border border-gray-100 rounded-3xl">
	                  <div className="prose prose-sm max-w-none text-gray-700 max-h-[500px] overflow-y-auto pr-4 scrollbar-thin scrollbar-thumb-gray-200 text-left">
	                    <div className="flex items-center gap-2 mb-6 text-gray-400 font-bold text-[10px] uppercase tracking-widest">
	                      <FileText className="w-4 h-4" />
	                      Extracted Text
                        {(derivedStatus && derivedStatus.has_content === false) && (
                          <span className="bg-slate-100 text-slate-700 text-[9px] font-black uppercase px-1.5 py-0.5 rounded shadow-sm">
                            Not extracted yet
                          </span>
                        )}
	                    </div>
                      {canonicalTextLoadError && (
                        <div className="mb-4 text-[12px] text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2">
                          {canonicalTextLoadError}{" "}
                          <button className="underline" onClick={() => fetchCanonicalContent()}>Retry text</button>{" "}
                          {canonicalTextFetchFailed && typeof hit.content === "string" && hit.content.length > 0
                            ? "Showing search snippet instead."
                            : null}
                        </div>
                      )}
                      {extractActionError && (
                        <div className="mb-4 text-[12px] text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2">
                          {extractActionError}
                        </div>
                      )}
                      {isLoadingCanonicalText && (
                        <div className="mb-4 text-[12px] text-gray-500">Loading extracted text...</div>
                      )}
	                    {canMutate && hit.catalog_id && (
	                      <button
	                        type="button"
	                        onClick={() => handleReextractText({ ocrFallback: true })}
	                        disabled={isExtracting}
	                        className="mb-4 text-[11px] font-bold text-blue-600 hover:text-blue-800 underline underline-offset-4 disabled:opacity-50 disabled:cursor-not-allowed"
	                        title="Re-extract text from the already-downloaded PDF file (no re-download). OCR fallback may be slower."
	                      >
	                        {isExtracting ? "Re-extracting..." : "Re-extract text"}
	                      </button>
	                    )}
                      {typeof extractedTextOverride === "string" ? (
                        extractedTextOverride.trim() === "" ? (
                          <p className="text-[13px] text-gray-500 italic">
                            {demoMode ? "This synthetic example has no extracted text. Re-extraction is unavailable in the sample preview." : <>Not extracted yet. Use <span className="font-semibold">Re-extract text</span> to load the canonical document text.</>}
                          </p>
                        ) : (
                          <div
                            className="leading-relaxed text-[14px]"
                            dangerouslySetInnerHTML={{
                              __html: DOMPurify.sanitize(formattedFullTextHtml)
                            }}
                          />
                        )
                      ) : formattedFullTextHtml ? (
	                      <div
	                        className="leading-relaxed text-[14px]"
	                        dangerouslySetInnerHTML={{
	                          __html: DOMPurify.sanitize(formattedFullTextHtml)
	                        }}
	                      />
	                    ) : hit._formatted && hit._formatted.content ? (
	                      <div 
	                        className="whitespace-pre-line leading-relaxed text-[14px]"
	                        dangerouslySetInnerHTML={{
	                          __html: DOMPurify.sanitize(hit._formatted.content)
	                        }}
	                      />
	                    ) : canonicalTextFetchFailed ? (
	                      <p className="whitespace-pre-line leading-relaxed text-[14px]">{hit.content}</p>
	                    ) : (
                        <p className="text-[13px] text-gray-500 italic">
                          {demoMode ? "This synthetic example has no extracted text. Re-extraction is unavailable in the sample preview." : <>Not extracted yet. Use <span className="font-semibold">Re-extract text</span> to load the canonical document text.</>}
                        </p>
                      )}
	                  </div>
	                </div>
	              )}
            </div>

            {hit.tables && hit.tables.length > 0 && (
              <div className="space-y-4 pt-4 border-t border-gray-100">
                <div className="flex items-center gap-2 text-gray-400 font-bold text-[10px] uppercase tracking-widest">
                  <TableIcon className="w-4 h-4" />
                  Structured Data Tables ({hit.tables.length})
                </div>
                {hit.tables.slice(0, 3).map((table, i) => (
                  <DataTable key={i} data={table} />
                ))}
              </div>
            )}

            {hit.related_ids && hit.related_ids.length > 0 && (
              <div className="space-y-4 pt-6 border-t border-gray-100">
                <div className="flex items-center gap-2 text-gray-400 font-bold text-[10px] uppercase tracking-widest">
                  <Link2 className="w-4 h-4" />
                  Related Discussions
                </div>
                {isLoadingRelated ? (
                  <div className="flex items-center gap-2 text-xs text-gray-400 italic">
                    <Loader2 className="w-3 h-3 animate-spin" /> Finding similar meetings...
                  </div>
                ) : relatedLoadError ? (
                  <div role="alert" className="text-xs text-amber-800">
                    <p>{relatedLoadError}</p>
                    <button className="underline" onClick={() => setRelatedRetryVersion(version => version + 1)}>Retry related meetings</button>
                  </div>
                ) : relatedMeetings?.length === 0 ? (
                  <p className="text-xs text-gray-500">No related meetings are available.</p>
                ) : relatedMeetings && (
                  <div className="grid gap-3">
                    {relatedMeetings.map((related) => (
                      <div key={related.id} className="flex items-center justify-between p-3 bg-gray-50/50 hover:bg-blue-50/50 rounded-xl border border-gray-100 transition-colors group/rel">
                        <div className="flex flex-col gap-0.5">
                          <span className="text-[13px] font-bold text-gray-800 group-hover/rel:text-blue-700 transition-colors">{related.title}</span>
                          <span className="text-[11px] text-gray-500 font-medium">{related.city} • {new Date(related.date).toLocaleDateString(undefined, { dateStyle: 'medium', timeZone: 'UTC' })}</span>
                        </div>
                        {onRelatedMeetingClick && <button
                          onClick={() => onRelatedMeetingClick(related)}
                          aria-label={`View related meeting: ${related.title}`}
                          className="text-[10px] font-black uppercase text-blue-600 flex items-center gap-1"
                        >
                          View <ChevronDown className="w-3 h-3 -rotate-90" />
                        </button>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <LineageTimeline
              catalogId={hit.catalog_id}
              enabled={Boolean(TRENDS_DASHBOARD_ENABLED && !isAgendaItem)}
            />
          </div>
        )}

        {!isExpanded && (
          <div className="mt-4 pt-4 border-t border-gray-50 flex justify-end px-2 pb-2">
            <button 
              onClick={() => setIsExpanded(true)}
              className="text-[11px] font-bold text-blue-600 hover:text-blue-800 transition-colors uppercase tracking-widest flex items-center gap-1 group/btn px-4 py-2"
            >
              View Full Text <ChevronDown className="w-3.5 h-3.5 group-hover/btn:translate-y-0.5 transition-transform" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
