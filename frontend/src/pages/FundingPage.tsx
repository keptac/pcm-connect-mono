import { useCallback, useMemo, useRef, useState } from "react";
import { isAxiosError } from "axios";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { fundingApi, programsApi, universitiesApi, type FundingRecord } from "../api/endpoints";
import { FundingReceiptDialog } from "../components/FundingReceiptDialog";
import { UniversitySelectOptions } from "../components/UniversitySelectOptions";
import { EmptyState, MetricCard, ModalDialog, PageHeader, Panel, StatusBadge, TableActionButton, TablePagination, TableSearchField, usePagination } from "../components/ui";
import { exportRowsAsCsv } from "../lib/export";
import { formatCurrency, formatDate, formatNumber, formatTreasuryAmount } from "../lib/format";
import { matchesTableSearch } from "../lib/tableSearch";
import { useUniversityScope } from "../lib/universityScope";

const inflowCategories = ["Donation", "Zunde", "Offering", "Subscriptions", "Other"];
const outflowCategories = ["Programme Delivery", "Transport", "Administration", "Welfare", "Events", "Other"];
const paymentChannels = [
  "Cash", "Bank transfer", "Bank deposit", "Mobile money", "Card",
  "Cheque", "Direct debit", "Online payment", "Internal transfer"
];
const CUSTOM_CHANNEL = "other";
const treasuryNames = { alumni: "Alumni", students: "Student Association" };
const HQ_SCOPE = "hq";
const CATEGORY_PAIR_WIDTH = 124;
const CATEGORY_VISIBLE_PAIR_LIMIT = 7;
const CATEGORY_MIN_CHART_WIDTH = 720;
const PERIOD_PAIR_WIDTH = 96;
const PERIOD_VISIBLE_PAIR_LIMIT = 4;
const PERIOD_MIN_CHART_WIDTH = 320;
const financeViewOptions = [
  { value: "all", label: "All Finance" },
  { value: "hq", label: "PCM Office" },
  { value: "alumni", label: "Alumni" },
  { value: "students", label: "Students" }
];

function buildInitialForm(defaultUniversityId?: number | null, canUseHq = false, treasury = "") {
  return {
    university_id: defaultUniversityId ? String(defaultUniversityId) : (canUseHq ? HQ_SCOPE : ""),
    program_id: "",
    treasury,
    source_name: "",
    flow_direction: "inflow",
    receipt_category: "Donation",
    category_detail: "",
    reporting_window: "monthly",
    amount: "",
    currency: "USD",
    transaction_date: "",
    channel: "",
    customChannel: false,
    designation: "",
    notes: ""
  };
}

function paymentChannelOption(channel: string) {
  const normalized = channel.trim().toLowerCase().replace(/[_-]+/g, " ");
  if (normalized === "internal") return "Internal transfer";
  return paymentChannels.find((option) => option.toLowerCase() === normalized) || "";
}

function normalizeDirection(entry: any) {
  return entry.flow_direction || (entry.entry_type === "expense" ? "outflow" : "inflow");
}

function normalizeCategory(entry: any) {
  if (entry.receipt_category) return entry.receipt_category;
  if (entry.entry_type === "donation") return "Donation";
  if (entry.entry_type === "zunde") return "Zunde";
  if (entry.entry_type === "offering") return "Offering";
  if (entry.entry_type === "subscription" || entry.entry_type === "subscriptions") return "Subscriptions";
  return "Other";
}

function formatMonthLabel(key: string) {
  const [year, month] = key.split("-");
  const date = new Date(Number(year), Number(month) - 1, 1);
  return new Intl.DateTimeFormat("en-US", { month: "short", year: "numeric" }).format(date);
}

function periodKey(dateValue: string, mode: "monthly" | "weekly") {
  const date = new Date(`${dateValue}T00:00:00`);
  if (mode === "monthly") {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
  }
  const day = date.getDay();
  const diff = day === 0 ? -6 : 1 - day;
  date.setDate(date.getDate() + diff);
  return date.toISOString().slice(0, 10);
}

function periodLabel(key: string, mode: "monthly" | "weekly") {
  if (mode === "monthly") return formatMonthLabel(key);
  return `Week of ${formatDate(key)}`;
}

function normalizeProgramAudience(program?: any) {
  return program?.audience || "Students";
}

function matchesAudienceFilter(audience: string, filter: string) {
  if (filter === "all") return true;
  if (filter === "alumni") return audience === "Alumni" || audience === "Students and Alumni";
  if (filter === "students") return audience === "Students" || audience === "Students and Alumni";
  return true;
}

export default function FundingPage() {
  const client = useQueryClient();
  const { roles, canSelectUniversity, scopedUniversityId, defaultUniversityId, isUniversityScoped, scopeKey, scopeParams, scopeType } = useUniversityScope();
  const canView = roles.some((role) => ["super_admin", "student_admin", "alumni_admin", "finance_officer", "students_finance", "executive", "director"].includes(role));
  const canManageRecords = roles.some((role) => ["super_admin", "finance_officer", "students_finance", "executive"].includes(role));
  const canShareReceipts = canManageRecords || roles.includes("student_admin") || roles.includes("alumni_admin");
  const canUseHq = roles.some((role) => ["super_admin", "executive"].includes(role)) && !isUniversityScoped;
  const canSelectFundingScope = canSelectUniversity || (roles.includes("executive") && !isUniversityScoped);
  const financeListScope = canUseHq && scopeType === "network" ? null : scopeParams;

  const { data: funding } = useQuery({
    queryKey: ["funding", canUseHq && scopeType === "network" ? "all" : scopeKey],
    queryFn: () => fundingApi.list(financeListScope),
    enabled: canView
  });
  const { data: programs } = useQuery({
    queryKey: ["programs", canUseHq && scopeType === "network" ? "all-finance" : scopeKey],
    queryFn: () => programsApi.list(financeListScope),
    enabled: canView
  });
  const { data: universities } = useQuery({
    queryKey: ["universities", canUseHq && scopeType === "network" ? "all-finance" : scopeKey],
    queryFn: () => universitiesApi.list(financeListScope),
    enabled: canView
  });

  const [receiptSelection, setReceiptSelection] = useState<{ id: number; scope: string } | null>(null);
  const closeReceipt = useCallback(() => setReceiptSelection(null), []);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [selectedTransferId, setSelectedTransferId] = useState<string | null>(null);
  const transferSubmission = useRef<string>();
  const submitting = useRef(false);
  const [isSaving, setIsSaving] = useState(false);
  const [formError, setFormError] = useState("");
  const [ledgerError, setLedgerError] = useState("");
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [form, setForm] = useState(() => buildInitialForm(defaultUniversityId, canUseHq));
  const [financeView, setFinanceView] = useState<"all" | "hq" | "alumni" | "students">("all");
  const [directionFilter, setDirectionFilter] = useState("all");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [periodMode, setPeriodMode] = useState<"monthly" | "weekly">("monthly");
  const [search, setSearch] = useState("");

  const selectedUniversityId = form.university_id && form.university_id !== HQ_SCOPE ? Number(form.university_id) : null;
  const isHqScope = form.university_id === HQ_SCOPE;
  const isTransfer = form.flow_direction === "transfer";

  const visiblePrograms = useMemo(() => {
    if (!selectedUniversityId) return [];
    return (programs || []).filter((program: any) => program.university_id === selectedUniversityId);
  }, [programs, selectedUniversityId]);

  const universityLookup = useMemo(
    () => Object.fromEntries((universities || []).map((university: any) => [university.id, university.name])),
    [universities]
  );
  const programMetaLookup = useMemo(
    () => Object.fromEntries((programs || []).map((program: any) => [program.id, program])),
    [programs]
  );
  const programLookup = useMemo(
    () => Object.fromEntries((programs || []).map((program: any) => [program.id, program.name])),
    [programs]
  );
  const scopePrograms = useMemo(() => {
    if (!canUseHq) return programs || [];
    if (financeView === "hq") return [];
    if (scopedUniversityId) {
      return (programs || []).filter((program: any) => program.university_id === scopedUniversityId);
    }
    return (programs || []).filter((program: any) => Boolean(program.university_id));
  }, [canUseHq, financeView, programs, scopedUniversityId]);
  const scopeFunding = useMemo(() => {
    if (!canUseHq) return funding || [];
    if (financeView === "hq") {
      return (funding || []).filter((entry: any) => !entry.university_id);
    }
    if (scopedUniversityId) {
      return (funding || []).filter((entry: any) => entry.university_id === scopedUniversityId);
    }
    return (funding || []).filter((entry: any) => Boolean(entry.university_id));
  }, [canUseHq, financeView, funding, scopedUniversityId]);
  const filteredPrograms = useMemo(
    () => scopePrograms.filter((program: any) => financeView === "all" || financeView === "hq" ? true : matchesAudienceFilter(normalizeProgramAudience(program), financeView)),
    [financeView, scopePrograms]
  );

  const filteredFunding = useMemo(() => {
    return scopeFunding.filter((entry) => {
      const direction = normalizeDirection(entry);
      const category = normalizeCategory(entry);
      const programAudience = entry.program_id ? normalizeProgramAudience(programMetaLookup[entry.program_id]) : null;
      const matchesDirection = directionFilter === "all" || direction === directionFilter;
      const matchesCategory = categoryFilter === "all" || category === categoryFilter;
      const matchesAudience = financeView === "all" || financeView === "hq" || (
        entry.treasury ? entry.treasury === financeView : Boolean(programAudience && matchesAudienceFilter(programAudience, financeView))
      );
      const matchesSearch = matchesTableSearch(search, [
        entry.receipt_number,
        entry.transfer_id,
        entry.treasury ? treasuryNames[entry.treasury] : "",
        entry.transaction_date,
        entry.source_name,
        entry.university_id ? (universityLookup[entry.university_id] || entry.university_name) : "PCM Office / National Office",
        entry.program_id ? (programLookup[entry.program_id] || entry.program_name) : "General treasury",
        programAudience,
        direction,
        category,
        entry.category_detail,
        entry.amount,
        entry.currency,
        entry.reporting_window,
        entry.channel,
        entry.designation,
        entry.notes
      ]);
      return matchesDirection && matchesCategory && matchesAudience && matchesSearch;
    });
  }, [categoryFilter, directionFilter, financeView, programLookup, programMetaLookup, scopeFunding, search, universityLookup]);
  const fundingPagination = usePagination(filteredFunding);
  const receiptEntry = receiptSelection?.scope === scopeKey
    ? filteredFunding.find((entry) => entry.id === receiptSelection.id)
    : undefined;

  const summaryFunding = useMemo(() => (
    financeView === "all" ? filteredFunding.filter((entry) => !entry.transfer_id) : filteredFunding
  ), [filteredFunding, financeView]);

  const inflowTotal = summaryFunding
    .filter((entry: any) => normalizeDirection(entry) === "inflow")
    .reduce((total: number, entry: any) => total + Number(entry.amount || 0), 0);
  const outflowTotal = summaryFunding
    .filter((entry: any) => normalizeDirection(entry) === "outflow")
    .reduce((total: number, entry: any) => total + Number(entry.amount || 0), 0);
  const plannedBudget = filteredPrograms.reduce((total: number, program: any) => total + Number(program.annual_budget || 0), 0);
  const receiptCount = summaryFunding.filter((entry: any) => normalizeDirection(entry) === "inflow").length;
  const expenditureCount = summaryFunding.filter((entry: any) => normalizeDirection(entry) === "outflow").length;

  const allCategories = useMemo(() => {
    const seed = new Set<string>([...inflowCategories, ...outflowCategories]);
    filteredFunding.forEach((entry: any) => seed.add(normalizeCategory(entry)));
    return Array.from(seed);
  }, [filteredFunding]);

  const categoryRows = useMemo(() => {
    return allCategories
      .map((category) => ({
        label: category,
        inflow: summaryFunding
          .filter((entry: any) => normalizeDirection(entry) === "inflow" && normalizeCategory(entry) === category)
          .reduce((total: number, entry: any) => total + Number(entry.amount || 0), 0),
        outflow: summaryFunding
          .filter((entry: any) => normalizeDirection(entry) === "outflow" && normalizeCategory(entry) === category)
          .reduce((total: number, entry: any) => total + Number(entry.amount || 0), 0)
      }))
      .filter((row) => row.inflow > 0 || row.outflow > 0);
  }, [allCategories, summaryFunding]);

  const periodRows = useMemo(() => {
    const grouped = new Map<string, { inflow: number; outflow: number }>();
    summaryFunding.forEach((entry: any) => {
      const key = periodKey(entry.transaction_date, periodMode);
      const current = grouped.get(key) || { inflow: 0, outflow: 0 };
      if (normalizeDirection(entry) === "outflow") {
        current.outflow += Number(entry.amount || 0);
      } else {
        current.inflow += Number(entry.amount || 0);
      }
      grouped.set(key, current);
    });

    return Array.from(grouped.entries())
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, value]) => ({
        key,
        label: periodLabel(key, periodMode),
        inflow: value.inflow,
        outflow: value.outflow
      }));
  }, [summaryFunding, periodMode]);

  const maxCategoryAmount = Math.max(1, ...categoryRows.flatMap((row) => [row.inflow, row.outflow]));
  const maxPeriodAmount = Math.max(1, ...periodRows.flatMap((row) => [row.inflow, row.outflow]));
  const categoryChartWidth = Math.max(categoryRows.length * CATEGORY_PAIR_WIDTH, CATEGORY_MIN_CHART_WIDTH);
  const categoryViewportWidth = Math.max(
    Math.min(categoryRows.length, CATEGORY_VISIBLE_PAIR_LIMIT) * CATEGORY_PAIR_WIDTH,
    CATEGORY_MIN_CHART_WIDTH,
  );
  const periodChartWidth = Math.max(periodRows.length * PERIOD_PAIR_WIDTH, PERIOD_MIN_CHART_WIDTH);
  const periodViewportWidth = Math.max(
    Math.min(periodRows.length, PERIOD_VISIBLE_PAIR_LIMIT) * PERIOD_PAIR_WIDTH,
    PERIOD_MIN_CHART_WIDTH,
  );

  function resetForm() {
    setSelectedId(null);
    setSelectedTransferId(null);
    transferSubmission.current = undefined;
    setFormError("");
    const treasury = financeView === "alumni" || financeView === "students" ? financeView : "";
    setForm(buildInitialForm(defaultUniversityId, canUseHq, treasury));
  }

  function closeForm() {
    if (submitting.current) return;
    setIsFormOpen(false);
    resetForm();
  }

  function openCreateForm() {
    if (!canManageRecords) return;
    resetForm();
    setIsFormOpen(true);
  }

  function hydrateForm(entry: FundingRecord) {
    if (!canManageRecords) return;
    const direction = normalizeDirection(entry);
    const category = normalizeCategory(entry);
    setSelectedId(entry.id);
    setSelectedTransferId(entry.transfer_id);
    setFormError("");
    setForm({
      university_id: entry.university_id ? String(entry.university_id) : HQ_SCOPE,
      program_id: entry.program_id ? String(entry.program_id) : "",
      treasury: entry.treasury || "",
      source_name: entry.source_name || "",
      flow_direction: entry.transfer_id ? "transfer" : direction,
      receipt_category: category,
      category_detail: entry.category_detail || "",
      reporting_window: entry.reporting_window || "monthly",
      amount: String(entry.amount || ""),
      currency: entry.currency || "USD",
      transaction_date: entry.transaction_date || "",
      channel: entry.channel || "",
      customChannel: Boolean(entry.channel?.trim() && !paymentChannelOption(entry.channel)),
      designation: entry.designation || "",
      notes: entry.notes || ""
    });
    setIsFormOpen(true);
  }

  async function refreshFunding() {
    await Promise.all([
      client.invalidateQueries({ queryKey: ["funding"] }),
      client.invalidateQueries({ queryKey: ["analytics-funding"] }),
      client.invalidateQueries({ queryKey: ["analytics-overview"] })
    ]);
  }

  async function removeEntry(entry: FundingRecord) {
    if (entry.transfer_id && !window.confirm("Delete both sides of this treasury transfer?")) return;
    setLedgerError("");
    try {
      if (entry.transfer_id) await fundingApi.deleteTransfer(entry.transfer_id);
      else await fundingApi.delete(entry.id);
      await refreshFunding();
    } catch {
      setLedgerError("Could not delete this treasury entry. Try again.");
    }
  }

  if (!canView) {
    return <Panel><p className="text-sm text-slate-600">Access denied.</p></Panel>;
  }

  const availableCategories = form.flow_direction === "outflow" ? outflowCategories : inflowCategories;
  const isOtherCategory = form.receipt_category === "Other";
  const lockedUniversityName =
    universities?.find((university: any) => university.id === Number(form.university_id || defaultUniversityId))?.name || "Your university or campus";

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow="Treasury operations"
        title="Finance dashboard"
        description="Record weekly or monthly cash receipts and expenditures for university, campus, and regional treasuries "
        actions={canManageRecords ? (
          <button className="primary-button" type="button" onClick={openCreateForm}>
            Record a treasury entry
          </button>
        ) : undefined}
      />

      <div className="flex flex-wrap items-center gap-3">
        {(canUseHq ? financeViewOptions : financeViewOptions.filter((option) => option.value !== "hq")).map((option) => (
          <button
            key={option.value}
            className={financeView === option.value ? "primary-button" : "secondary-button"}
            type="button"
            onClick={() => setFinanceView(option.value as "all" | "hq" | "alumni" | "students")}
          >
            {option.label}
          </button>
        ))}
      </div>

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-5">
        <MetricCard label="Cash inflow" value={formatCurrency(inflowTotal)} helper={`${formatNumber(receiptCount)} receipt entries`} />
        <MetricCard label="Cash outflow" value={formatCurrency(outflowTotal)} tone="coral" helper={`${formatNumber(expenditureCount)} expenditure entries`} />
        <MetricCard label="Budget" value={formatCurrency(plannedBudget)} tone="gold" helper="Annual budgets across visible ministry programs" />
        <MetricCard label="Net cash position" value={formatCurrency(inflowTotal - outflowTotal)} tone="ink" helper="Inflow less outflow in current scope" />
        <MetricCard label="Records in scope" value={formatNumber(filteredFunding.length)} tone="gold" helper="Treasury entries across the visible university or campus scope" />
      </div>

      <div className="grid gap-6 xl:grid-cols-[9fr_3fr]">
        <Panel className="min-w-0 space-y-5">
          <div className="flex items-end justify-between gap-4">
            <div>
              <p className="eyebrow">Category comparison</p>
              <h3 className="text-xl font-semibold text-slate-950">Cash by category</h3>
            </div>
            <div className="finance-chart-legend">
              <span className="finance-chart-legend-item">
                <span className="finance-chart-legend-swatch finance-chart-legend-swatch-inflow" />
                Inflow
              </span>
              <span className="finance-chart-legend-item">
                <span className="finance-chart-legend-swatch finance-chart-legend-swatch-outflow" />
                Outflow
              </span>
            </div>
          </div>

          {categoryRows.length === 0 ? (
            <EmptyState
              title="No category data yet"
              description="Record receipts or expenditures to populate the category graph."
            />
          ) : (
            <div className="finance-chart-scroll" style={{ maxWidth: `${categoryViewportWidth}px` }}>
              <div
                className="finance-chart finance-chart-wide"
                style={{ width: `${categoryChartWidth}px` }}
              >
              {categoryRows.map((row) => (
                <div key={row.label} className="finance-chart-group">
                  <div className="finance-chart-columns">
                    <div className="finance-chart-column">
                      <span className="finance-chart-value">{formatCurrency(row.inflow)}</span>
                      <div className="finance-chart-track-vertical">
                        <div
                          className="finance-chart-bar finance-chart-bar-inflow"
                          style={{ height: `${Math.max((row.inflow / maxCategoryAmount) * 100, row.inflow > 0 ? 6 : 0)}%` }}
                        />
                      </div>
                    </div>
                    <div className="finance-chart-column">
                      <span className="finance-chart-value">{formatCurrency(row.outflow)}</span>
                      <div className="finance-chart-track-vertical">
                        <div
                          className="finance-chart-bar finance-chart-bar-outflow"
                          style={{ height: `${Math.max((row.outflow / maxCategoryAmount) * 100, row.outflow > 0 ? 6 : 0)}%` }}
                        />
                      </div>
                    </div>
                  </div>
                  <div className="finance-chart-labels">
                    <div className="finance-chart-label">{row.label}</div>
                  </div>
                </div>
              ))}
              </div>
            </div>
          )}
        </Panel>

        <Panel className="min-w-0 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="eyebrow">Cash movement</p>
            <div className="flex flex-wrap gap-2" role="group" aria-label="Cash movement period">
              <button className={`${periodMode === "weekly" ? "primary-button" : "secondary-button"} !px-3 !py-2 text-sm`} type="button" aria-pressed={periodMode === "weekly"} onClick={() => setPeriodMode("weekly")}>
                Weekly
              </button>
              <button className={`${periodMode === "monthly" ? "primary-button" : "secondary-button"} !px-3 !py-2 text-sm`} type="button" aria-pressed={periodMode === "monthly"} onClick={() => setPeriodMode("monthly")}>
                Monthly
              </button>
            </div>
          </div>

          {periodRows.length === 0 ? (
            <EmptyState
              title="No treasury movement yet"
              description="Once records are saved, weekly and monthly movement will appear here."
            />
          ) : (
            <div className="finance-chart-scroll finance-chart-scroll-compact" style={{ maxWidth: `${periodViewportWidth}px` }}>
              <div
                className="finance-chart finance-chart-compact"
                style={{ width: `${periodChartWidth}px` }}
              >
              {periodRows.map((row) => (
                <div key={row.key} className="finance-chart-group finance-chart-group-compact">
                  <div className="finance-chart-columns">
                    <div className="finance-chart-column">
                      <span className="finance-chart-value">{formatCurrency(row.inflow)}</span>
                      <div className="finance-chart-track-vertical">
                        <div
                          className="finance-chart-bar finance-chart-bar-inflow"
                          style={{ height: `${Math.max((row.inflow / maxPeriodAmount) * 100, row.inflow > 0 ? 6 : 0)}%` }}
                        />
                      </div>
                    </div>
                    <div className="finance-chart-column">
                      <span className="finance-chart-value">{formatCurrency(row.outflow)}</span>
                      <div className="finance-chart-track-vertical">
                        <div
                          className="finance-chart-bar finance-chart-bar-outflow"
                          style={{ height: `${Math.max((row.outflow / maxPeriodAmount) * 100, row.outflow > 0 ? 6 : 0)}%` }}
                        />
                      </div>
                    </div>
                  </div>
                  <div className="finance-chart-labels">
                    <div className="finance-chart-label">{row.label}</div>
                  </div>
                </div>
              ))}
              </div>
            </div>
          )}
        </Panel>
      </div>

      <Panel className="space-y-5">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <p className="eyebrow">Treasury ledger</p>
            <h3 className="text-xl font-semibold text-slate-950">Receipts and expenditures</h3>
          </div>
          <div className="grid gap-3 md:grid-cols-3">
            <TableSearchField
              value={search}
              onChange={setSearch}
              placeholder="Search source, campus, program, category, or notes"
            />
            <label className="field-shell min-w-[180px]">
              <span className="field-label">Direction</span>
              <select className="field-input" value={directionFilter} onChange={(event) => setDirectionFilter(event.target.value)}>
                <option value="all">All</option>
                <option value="inflow">Inflow</option>
                <option value="outflow">Outflow</option>
              </select>
            </label>
            <label className="field-shell min-w-[180px]">
              <span className="field-label">Category</span>
              <select className="field-input" value={categoryFilter} onChange={(event) => setCategoryFilter(event.target.value)}>
                <option value="all">All categories</option>
                {allCategories.map((category) => (
                  <option key={category} value={category}>{category}</option>
                ))}
              </select>
            </label>
          </div>
        </div>

        {ledgerError && <p role="alert" className="text-sm text-rose-700">{ledgerError}</p>}
        {filteredFunding.length === 0 ? (
          <EmptyState
            title={funding?.length ? "No treasury records match this search" : "No treasury records yet"}
          />
        ) : (
          <>
            <div className="table-shell">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Source / Payee</th>
                    <th>Scope</th>
                    <th>Direction</th>
                    <th>Category</th>
                    <th>Amount</th>
                    <th>Window</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {fundingPagination.pageItems.map((entry) => {
                    const direction = normalizeDirection(entry);
                    const category = normalizeCategory(entry);
                    return (
                      <tr key={entry.id}>
                        <td>{formatDate(entry.transaction_date)}</td>
                        <td>
                          <div className="table-primary">{entry.source_name}</div>
                          <div className="table-secondary">{entry.designation || "No designation"} / {entry.channel || "No channel"}</div>
                          {entry.transfer_id && <div className="table-secondary">Transfer {entry.transfer_id.slice(0, 8)}</div>}
                          {entry.notes ? <div className="table-secondary">{entry.notes}</div> : null}
                        </td>
                        <td>
                          <div className="table-primary">
                            {entry.university_id ? (universityLookup[entry.university_id] || entry.university_name) : "PCM Office / National Office"}
                          </div>
                          <div className="table-secondary">
                            {entry.treasury && <span>{treasuryNames[entry.treasury]}{entry.program_id ? " / " : ""}</span>}
                            {entry.program_id
                              ? `${programLookup[entry.program_id] || entry.program_name}${entry.treasury ? "" : ` / ${normalizeProgramAudience(programMetaLookup[entry.program_id])}`}`
                              : entry.treasury ? "" : "General treasury"}
                          </div>
                        </td>
                        <td>
                          <StatusBadge label={direction} tone={direction === "outflow" ? "danger" : "success"} />
                        </td>
                        <td>
                          <StatusBadge label={category === "Other" && entry.category_detail ? `Other: ${entry.category_detail}` : category} tone="info" />
                        </td>
                        <td>{formatTreasuryAmount(entry.amount, entry.currency)}</td>
                        <td>{entry.reporting_window || "monthly"}</td>
                        <td>
                          <div className="table-actions">
                            <button
                              className="secondary-button px-3 py-1.5"
                              type="button"
                              onClick={() => setReceiptSelection({ id: entry.id, scope: scopeKey })}
                            >
                              Receipt
                            </button>
                            {canManageRecords && (
                              <>
                                <TableActionButton label="Edit treasury entry" tone="edit" onClick={() => hydrateForm(entry)} />
                                <TableActionButton
                                  label="Delete treasury entry"
                                  tone="delete"
                                  onClick={() => removeEntry(entry)}
                                />
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <TablePagination
              pagination={fundingPagination}
              itemLabel="entries"
              onExport={() => exportRowsAsCsv("finance-ledger", filteredFunding.map((entry) => {
                const direction = normalizeDirection(entry);
                const category = normalizeCategory(entry);
                return {
                  date: formatDate(entry.transaction_date),
                  source: entry.source_name || "",
                  university_or_campus: entry.university_id ? (universityLookup[entry.university_id] || entry.university_name) : "PCM Office / National Office",
                  program: entry.program_id ? (programLookup[entry.program_id] || entry.program_name) : "General treasury",
                  treasury: entry.treasury ? treasuryNames[entry.treasury] : "",
                  transfer_reference: entry.transfer_id || "",
                  audience: entry.program_id ? normalizeProgramAudience(programMetaLookup[entry.program_id]) : "",
                  direction,
                  category: category === "Other" && entry.category_detail ? `Other: ${entry.category_detail}` : category,
                  amount: entry.amount || 0,
                  currency: entry.currency || "USD",
                  reporting_window: entry.reporting_window || "monthly",
                  channel: entry.channel || "",
                  designation: entry.designation || "",
                  notes: entry.notes || ""
                };
              }))}
            />
          </>
        )}
      </Panel>

      {receiptEntry && (
        <FundingReceiptDialog
          key={receiptEntry.id}
          entry={receiptEntry}
          canShare={canShareReceipts}
          onClose={closeReceipt}
        />
      )}

      <ModalDialog open={canManageRecords && isFormOpen} onClose={closeForm}>
        <div className="space-y-5">
          <div className="flex items-center justify-between gap-4">
            <div>
              <p className="eyebrow">Receipting and expenditure</p>
              <h3 className="text-xl font-semibold text-slate-950">{isTransfer ? (selectedTransferId ? "Edit treasury transfer" : "Transfer to Student Association") : (selectedId ? "Edit treasury record" : "Record a treasury entry")}</h3>
            </div>
            <button className="secondary-button" type="button" onClick={closeForm} disabled={isSaving}>Close</button>
          </div>

          <form
            className="grid gap-4"
            onSubmit={async (event) => {
              event.preventDefault();
              if (submitting.current) return;
              setFormError("");
              const universityId = form.university_id && !isHqScope ? Number(form.university_id) : null;
              const payment = {
                amount: form.amount.trim(),
                currency: form.currency,
                transaction_date: form.transaction_date,
                reporting_window: form.reporting_window,
                channel: form.customChannel ? form.channel.trim() || null : form.channel || null,
                designation: form.designation || null,
                notes: form.notes || null
              };
              submitting.current = true;
              setIsSaving(true);
              try {
                if (isTransfer) {
                  if (selectedTransferId) {
                    await fundingApi.updateTransfer(selectedTransferId, payment);
                  } else if (universityId) {
                    transferSubmission.current ??= Array.from(
                      crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")
                    ).join("");
                    await fundingApi.createTransfer({
                      ...payment, university_id: universityId, transfer_id: transferSubmission.current
                    });
                  } else {
                    setFormError("Select the campus for this treasury transfer.");
                    return;
                  }
                } else {
                  const payload = {
                    ...payment,
                    university_id: universityId,
                    program_id: !isHqScope && form.program_id ? Number(form.program_id) : null,
                    treasury: isHqScope ? null : form.treasury || null,
                    source_name: form.source_name,
                    flow_direction: form.flow_direction,
                    receipt_category: form.receipt_category,
                    category_detail: isOtherCategory ? form.category_detail : null,
                    entry_type: form.flow_direction === "outflow" ? "expense" : form.receipt_category.toLowerCase().replace(/\s+/g, "_"),
                    amount: Number(form.amount)
                  };
                  if (selectedId) await fundingApi.update(selectedId, payload);
                  else await fundingApi.create(payload);
                }
                await refreshFunding();
                submitting.current = false;
                closeForm();
              } catch (error) {
                const detail = isAxiosError(error) ? error.response?.data?.detail : null;
                const message = typeof detail === "string" ? detail : detail?.[0]?.msg;
                setFormError(message || "Could not save the treasury entry. Try again.");
              } finally {
                submitting.current = false;
                setIsSaving(false);
              }
            }}
          >
            <fieldset disabled={isSaving} className="grid min-w-0 gap-4">
              <div className="grid gap-4 md:grid-cols-2">
                {canSelectFundingScope && !selectedTransferId ? (
                  <label className="field-shell">
                    <span className="field-label">{canUseHq ? "Treasury scope" : "University / campus"}</span>
                    <select
                      className="field-input"
                      value={form.university_id}
                      onChange={(event) => setForm({
                        ...form,
                        university_id: event.target.value,
                        program_id: "",
                        treasury: event.target.value === HQ_SCOPE ? "" : form.treasury
                      })}
                      required={isTransfer}
                    >
                      <UniversitySelectOptions
                        universities={universities}
                        emptyOptionLabel={canUseHq && !isTransfer ? undefined : "Select university or campus"}
                        extraOptions={canUseHq && !isTransfer ? <option value={HQ_SCOPE}>PCM Office / National Office</option> : null}
                      />
                    </select>
                  </label>
                ) : (
                  <div className="field-shell">
                    <span className="field-label">University / campus</span>
                    <div className="field-input flex items-center text-slate-600">{lockedUniversityName}</div>
                  </div>
                )}
                {!isTransfer && !isHqScope && (
                  <label className="field-shell">
                    <span className="field-label">Treasury</span>
                    <select className="field-input" value={form.treasury} onChange={(event) => setForm({ ...form, treasury: event.target.value })}>
                      <option value="">General treasury / program audience</option>
                      <option value="alumni">Alumni</option>
                      <option value="students">Student Association</option>
                    </select>
                  </label>
                )}
                {!isTransfer && <label className="field-shell">
                  <span className="field-label">Ministry program</span>
                  <select
                    className="field-input"
                    value={form.program_id}
                    onChange={(event) => setForm({ ...form, program_id: event.target.value })}
                    disabled={isHqScope}
                  >
                    <option value="">{isHqScope ? "HQ treasury entry" : "General treasury"}</option>
                    {visiblePrograms.map((program: any) => (
                      <option key={program.id} value={program.id}>{program.name}</option>
                    ))}
                  </select>
                </label>}
              </div>

              {isTransfer && (
                <p className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-700">
                  Records an Alumni outflow and an equal Student Association inflow for the same campus.
                </p>
              )}

              <div className="grid gap-4 md:grid-cols-3">
                <label className="field-shell">
                  <span className="field-label">Cash direction</span>
                  <select
                    className="field-input"
                    value={form.flow_direction}
                    disabled={Boolean(selectedTransferId)}
                    onChange={(event) => {
                      const nextDirection = event.target.value;
                      setForm({
                        ...form,
                        flow_direction: nextDirection,
                        university_id: nextDirection === "transfer" && isHqScope ? String(defaultUniversityId || "") : form.university_id,
                        receipt_category: nextDirection === "outflow" ? outflowCategories[0] : inflowCategories[0],
                        category_detail: ""
                      });
                    }}
                  >
                    <option value="inflow">Inflow</option>
                    <option value="outflow">Outflow</option>
                    {(!selectedId || selectedTransferId) && <option value="transfer">Alumni transfer to Student Association</option>}
                  </select>
                </label>
                <label className="field-shell">
                  <span className="field-label">Reporting window</span>
                  <select className="field-input" value={form.reporting_window} onChange={(event) => setForm({ ...form, reporting_window: event.target.value })}>
                    <option value="weekly">Weekly</option>
                    <option value="monthly">Monthly</option>
                  </select>
                </label>
                {!isTransfer && <label className="field-shell">
                  <span className="field-label">{form.flow_direction === "inflow" ? "Receipt category" : "Expense category"}</span>
                  <select className="field-input" value={form.receipt_category} onChange={(event) => setForm({ ...form, receipt_category: event.target.value, category_detail: "" })}>
                    {availableCategories.map((category) => (
                      <option key={category} value={category}>{category}</option>
                    ))}
                  </select>
                </label>}
              </div>

              {!isTransfer && isOtherCategory ? (
                <label className="field-shell">
                  <span className="field-label">Other category (specify)</span>
                  <input className="field-input" value={form.category_detail} onChange={(event) => setForm({ ...form, category_detail: event.target.value })} placeholder="Specify the category" />
                </label>
              ) : null}

              <div className="grid gap-4 md:grid-cols-2">
                {!isTransfer && <label className="field-shell">
                  <span className="field-label">{form.flow_direction === "inflow" ? "Source / receipt from" : "Payee / expense to"}</span>
                  <input className="field-input" value={form.source_name} onChange={(event) => setForm({ ...form, source_name: event.target.value })} required />
                </label>}
                <label className="field-shell">
                  <span className="field-label">Purpose / designation</span>
                  <input className="field-input" value={form.designation} onChange={(event) => setForm({ ...form, designation: event.target.value })} placeholder="General support, outreach, transport..." />
                </label>
              </div>

              <div className="grid gap-4 md:grid-cols-3">
                <label className="field-shell">
                  <span className="field-label">Amount</span>
                  <input className="field-input" inputMode="decimal" required value={form.amount} onChange={(event) => setForm({ ...form, amount: event.target.value })} />
                </label>
                <label className="field-shell">
                  <span className="field-label">Currency</span>
                  <input className="field-input" value={form.currency} onChange={(event) => setForm({ ...form, currency: event.target.value })} />
                </label>
                <label className="field-shell">
                  <span className="field-label">Transaction date</span>
                  <input className="field-input" type="date" required value={form.transaction_date} onChange={(event) => setForm({ ...form, transaction_date: event.target.value })} />
                </label>
              </div>

              <label className="field-shell">
                <span className="field-label">Channel</span>
                <select
                  className="field-input"
                  value={form.customChannel ? CUSTOM_CHANNEL : paymentChannelOption(form.channel)}
                  onChange={(event) => {
                    const channel = event.target.value;
                    setForm({ ...form, channel: channel === CUSTOM_CHANNEL ? "" : channel, customChannel: channel === CUSTOM_CHANNEL });
                  }}
                >
                  <option value="">Select a channel</option>
                  {paymentChannels.map((channel) => <option key={channel}>{channel}</option>)}
                  <option value={CUSTOM_CHANNEL}>Other</option>
                </select>
              </label>
              {form.customChannel && (
                <label className="field-shell">
                  <span className="field-label">Specify channel</span>
                  <input
                    className="field-input"
                    value={form.channel}
                    onChange={(event) => setForm({ ...form, channel: event.target.value })}
                    pattern=".*\S.*"
                    title="Enter a payment channel"
                    required
                  />
                </label>
              )}

              <label className="field-shell">
                <span className="field-label">Notes</span>
                <textarea className="field-input min-h-[120px]" value={form.notes} onChange={(event) => setForm({ ...form, notes: event.target.value })} />
              </label>

              {formError && <p role="alert" className="text-sm text-rose-700">{formError}</p>}
              <div className="flex flex-wrap gap-3">
                <button className="primary-button disabled:opacity-60" type="submit">
                  {isSaving ? "Saving…" : selectedId ? "Save changes" : isTransfer ? "Record transfer" : "Record treasury entry"}
                </button>
                {!selectedId && <button className="secondary-button" type="button" onClick={resetForm}>Reset</button>}
              </div>
            </fieldset>
          </form>
        </div>
      </ModalDialog>
    </div>
  );
}
