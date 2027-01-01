import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { dataDir } from "../home.js";
import type { Blueprint } from "./blueprint.js";
import type { PlanStep, RemoveRequest } from "./planner.js";
import { ONBOARDING_USES_IT } from "../discord/onboardingChannels.js";

// Staged plans, one JSON file each in the data folder. Files rather than
// memory because a plan has to outlive the process that made it: Claude
// Desktop runs two copies of every server, a restart drops memory, and a
// plan that changes existing things is the user's approval of exactly
// those changes, which must not vanish or be answered by the other copy
// with "no such plan".
//
// A plan that edits existing items is single use. Executing it claims the
// file with a rename, which only one process can win, so two calls cannot
// both apply it.

const PLAN_TTL_MS = 30 * 60_000;
const ID_PATTERN = /^[a-f0-9]{16}$/;

export interface StagedPlan {
  planId: string;
  guildId: string;
  botUserId?: string;
  blueprint: Blueprint;
  updateExisting: boolean;
  remove?: RemoveRequest;
  steps: PlanStep[];
  stepsHash: string;
  warnings: string[];
  createdAt: number;
  // Kept past its usual time, while the person's yes to it is waited for.
  keepUntil?: number;
  // The AI was told that a dialog asks the user when it runs the plan.
  dialogAsks?: boolean;
}

function storeDir(): string {
  return join(dataDir(), "plans");
}

function fileFor(id: string, suffix = ".json"): string {
  if (!ID_PATTERN.test(id)) throw new Error("Invalid plan id.");
  return join(storeDir(), `${id}${suffix}`);
}

export function isValidPlanId(id: string): boolean {
  return ID_PATTERN.test(id);
}

// A stable digest of a step list: object keys sorted at every level, so the
// same steps always hash the same however they were built. How many members
// hold a role that a step deletes is shown, but is not part of what was
// approved: it moves whenever someone joins, and Discord often holds back
// the count (a few reads every two minutes), so a plan was refused as
// "changed" when nothing it does had. That onboarding uses a channel is not
// part of it either: the advice is to take it out, and then run the plan.
function approvedPart(step: PlanStep): PlanStep {
  if (step.action !== "delete_role") {
    if (!step.risks?.includes(ONBOARDING_USES_IT)) return step;
    const { risks, ...rest } = step;
    const others = risks.filter((r) => r !== ONBOARDING_USES_IT);
    return others.length > 0 ? { ...rest, risks: others } : rest;
  }
  const { risks: _risks, ...rest } = step as PlanStep & { risks?: unknown };
  const details = (rest as { details?: { loses?: unknown } }).details;
  const loses = Array.isArray(details?.loses) ? details.loses.filter((l) => typeof l !== "string" || !/^the role\b/.test(l)) : details?.loses;
  return { ...rest, ...(details ? { details: { ...details, loses } } : {}) } as PlanStep;
}

export function hashSteps(steps: PlanStep[]): string {
  steps = steps.map(approvedPart);
  const canonical = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canonical);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.keys(v as Record<string, unknown>)
          .sort()
          .map((k) => [k, canonical((v as Record<string, unknown>)[k])])
      );
    }
    return typeof v === "bigint" ? v.toString() : v;
  };
  return createHash("sha256").update(JSON.stringify(canonical(steps))).digest("hex");
}

// The items whose steps are not the same in both lists, by the name shown,
// for saying what moved since a plan was made.
export function changedItems(before: PlanStep[], now: PlanStep[]): string[] {
  const digest = (steps: PlanStep[]) =>
    new Map(steps.map((s) => [`${s.action.replace(/^[a-z]+_/, "")}:${s.id ?? s.exists?.id ?? s.name}`, { name: String(s.name), hash: hashSteps([{ ...s, order: 0 }]) }]));
  const a = digest(before);
  const b = digest(now);
  return [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k)?.hash !== b.get(k)?.hash).map((k) => (b.get(k) ?? a.get(k))!.name);
}

// The date a staged plan is kept until, for one that waits for a yes.
function keptUntil(path: string): number {
  if (path.endsWith(".used.json")) return 0;
  try {
    return Number((JSON.parse(readFileSync(path, "utf8")) as { keepUntil?: unknown }).keepUntil) || 0;
  } catch {
    return 0;
  }
}

// Keeps a staged plan for longer: the person was asked about it, and may take
// an hour to answer (src/safety.ts).
export function keepPlan(planId: string, until: number): void {
  changePlan(planId, (plan) => ((plan.keepUntil ?? 0) >= until ? undefined : { ...plan, keepUntil: until }));
}

// No dialog will ask about this plan after all: the AI has been told to ask in
// the chat.
export function askInChat(planId: string): void {
  changePlan(planId, (plan) => ({ ...plan, dialogAsks: false }));
}

function changePlan(planId: string, change: (plan: StagedPlan) => StagedPlan | undefined): void {
  if (!isValidPlanId(planId)) return;
  try {
    const file = fileFor(planId);
    const next = change(JSON.parse(readFileSync(file, "utf8")) as StagedPlan);
    if (!next) return;
    // Only into the file that is there: another copy of this server may have
    // just taken the plan to run it, and it must not come back. Padded, since
    // writing into a file leaves what the old text had beyond the new.
    const text = JSON.stringify(next, null, 2);
    writeFileSync(file, text.padEnd(statSync(file).size - 1) + "\n", { flag: "r+" });
  } catch {
    // Used or gone meanwhile: nothing to change.
  }
}

function sweep(now: number): void {
  const dir = storeDir();
  if (!existsSync(dir)) return;
  for (const file of readdirSync(dir)) {
    if (!/^[a-f0-9]{16}(\.used)?\.json$/.test(file)) continue;
    try {
      const path = join(dir, file);
      if (now - statSync(path).mtimeMs > PLAN_TTL_MS && keptUntil(path) < now) unlinkSync(path);
    } catch {
      // Another copy swept it first.
    }
  }
}

export function stagePlan(input: Omit<StagedPlan, "planId" | "createdAt" | "stepsHash">): StagedPlan {
  const now = Date.now();
  sweep(now);
  const plan: StagedPlan = {
    ...input,
    planId: randomBytes(8).toString("hex"),
    stepsHash: hashSteps(input.steps),
    createdAt: now,
  };
  mkdirSync(storeDir(), { recursive: true });
  writeFileSync(fileFor(plan.planId), JSON.stringify(plan, null, 2) + "\n");
  return plan;
}

// How a plan's one run ended, kept on the used plan, so a second call with
// the same plan can say so: told only that it had run, an AI tends to call
// a plan again and again after its run stopped partway.
export interface PlanRun {
  finished: boolean;
  changeId?: string;
  // Where it stopped, and why, when it did not finish.
  stoppedAt?: { order: number; action: string; name: string; error: string };
}

export type PlanLookup =
  | { status: "ok"; plan: StagedPlan }
  | { status: "used"; run?: PlanRun }
  | { status: "missing" };

export function getPlan(planId: string): PlanLookup {
  if (!isValidPlanId(planId)) return { status: "missing" };
  const now = Date.now();
  sweep(now);
  const file = fileFor(planId);
  if (!existsSync(file)) {
    if (!existsSync(fileFor(planId, ".used.json"))) return { status: "missing" };
    try {
      const used = JSON.parse(readFileSync(fileFor(planId, ".used.json"), "utf8")) as { run?: PlanRun };
      return { status: "used", ...(used.run ? { run: used.run } : {}) };
    } catch {
      return { status: "used" };
    }
  }
  try {
    const plan = JSON.parse(readFileSync(file, "utf8")) as StagedPlan;
    if (now > Math.max(plan.createdAt + PLAN_TTL_MS, plan.keepUntil ?? 0)) return { status: "missing" };
    return { status: "ok", plan };
  } catch {
    return { status: "missing" };
  }
}

// Claim a plan for execution. True for exactly one caller.
export function consumePlan(planId: string): boolean {
  if (!isValidPlanId(planId)) return false;
  try {
    renameSync(fileFor(planId), fileFor(planId, ".used.json"));
    return true;
  } catch {
    return false;
  }
}

// Keeps how a used plan's run ended (see PlanRun). Best effort: a plan whose
// run is not kept still says it ran.
export function recordPlanRun(planId: string, run: PlanRun): void {
  if (!isValidPlanId(planId)) return;
  try {
    const file = fileFor(planId, ".used.json");
    const used = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...used, run }, null, 2) + "\n");
  } catch {
    // Swept, or the folder went away: nothing to add to.
  }
}

export function planTtlMinutes(): number {
  return PLAN_TTL_MS / 60_000;
}
