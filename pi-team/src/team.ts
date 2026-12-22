/**
 * team.ts — multi-agent collaboration team with turn-boundary auto-wake,
 * version-bound approval tracking, generation isolation, and convergence guardrails.
 */

import type { Model } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Agent, type BackgroundReason, type SessionFactory, type ToolTraceEntry } from "#src/agent";
import type { ThinkingLevel } from "#src/model";

export const TEAM_VERDICTS = ["propose", "comment", "request_changes", "approve", "consensus", "escalate"] as const;
export type TeamVerdict = (typeof TEAM_VERDICTS)[number];
const VERDICT_SET = new Set<string>(TEAM_VERDICTS);

export type TeamStatus = "running" | "consensus" | "max_rounds" | "escalated" | "completed" | "aborted" | "error";

export interface TeamParticipantConfig {
  name: string;
  role: string;
  mode?: string;
  model: Model<any> | undefined;
  thinking: ThinkingLevel | undefined;
  inheritContext: boolean;
  systemPromptOverride?: string;
  allowedTools?: readonly string[];
}

export interface TeamMessage {
  seq: number;
  round: number;
  from: string;
  to: string;
  verdict: TeamVerdict;
  summary: string;
  content: string;
  model?: string;
  timestamp: number;
  toolUses: number;
  durationMs: number;
}

export interface TeamMemberState {
  readonly config: TeamParticipantConfig;
  readonly agent: Agent;
  /** Highest board seq confirmed incorporated into this member's conversation. */
  confirmedSeq: number;
  /** Highest board seq currently reserved/in-flight for this member's active run. */
  reservedSeq: number;
  /** Monotonic per-member run token to isolate async steer callbacks to one run. */
  runToken: number;
  /** Pending mid-run steers awaiting consumption confirmation in this run. */
  inFlightSteers: Array<{
    runToken: number;
    fromSeq: number;
    targetSeq: number;
    envelopePrefix: string;
    confirmed: boolean;
    failed: boolean;
  }>;
  /** Number of substantive posts made by this member. */
  posts: number;
  /** Latest non-comment verdict from this member. */
  lastVerdict?: TeamVerdict;
  /** Proposal seq this member actually reviewed and approved (0 = none/invalidated). */
  approvedProposalSeq: number;
  /** Whether the member's session was created and accepted its initial team brief. */
  initialized: boolean;
  /** Whether the member already posted during its current run. */
  postedInCurrentRun: boolean;
  /** Explicit peer/steering wake request (distinct from steer-recovery wakes). */
  pendingWake: boolean;
  pendingWakeSeq: number;
  /** Highest board seq requiring recovery delivery if not yet confirmed (0 = none). */
  pendingRecoverySeq: number;
  /** True from wakeMember() until run + steerChain + onMemberRunEnded have all settled. */
  busy: boolean;
  /** Promise that resolves once the member's active run and steerChain have completely settled. */
  settled: Promise<void>;
  /** Serialized steer chain to preserve ordering for concurrent external guidance. */
  steerChain: Promise<void>;
  /** Start timestamp of the member's current turn for per-post duration tracking. */
  turnStartedAt: number;
  /** Cumulative tool uses at turn start for per-post delta tracking. */
  turnStartTools: number;
  /** Active team generation for this member's current run. */
  activeGeneration: number;
}

export interface TeamInit {
  id: string;
  topic: string;
  prompt: string;
  participants: TeamParticipantConfig[];
  maxRounds: number;
  background: boolean;
  createSession: SessionFactory;
}

export interface TeamArchiveSnapshot {
  teamId: string;
  topic: string;
  status: TeamStatus;
  rounds: number;
  maxRounds: number;
  participants: Array<{ name: string; role: string; mode?: string; model?: string; thinking?: string }>;
  messages: TeamMessage[];
  conclusion: string;
  startedAt: number;
  completedAt: number;
}

function summarizeOneLine(text: string, max = 120): string {
  const firstMeaningful = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/^#+\s*/, "").replace(/^[-*]\s*/, "").trim())
    .find(Boolean);
  const clean = (firstMeaningful ?? text).replace(/\s+/g, " ").trim();
  if (!clean) return "(empty)";
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function normalizeVerdict(raw: unknown): TeamVerdict {
  if (typeof raw === "string" && VERDICT_SET.has(raw)) return raw as TeamVerdict;
  return "comment";
}

function buildParticipantRoster(participants: readonly TeamParticipantConfig[]): string {
  return participants
    .map((p) => {
      const meta = [p.mode ? `mode:${p.mode}` : "", p.model?.id ?? "", p.thinking ?? ""].filter(Boolean).join(" · ");
      return `- ${p.name}${meta ? ` (${meta})` : ""}: ${p.role}`;
    })
    .join("\n");
}

function formatBoardEntry(msg: TeamMessage): string {
  const meta = [msg.model, msg.verdict].filter(Boolean).join(" · ");
  return `[#${msg.seq} R${msg.round}] ${msg.from} → ${msg.to} (${meta}):\n${msg.content}`;
}

export class AgentTeam {
  readonly id: string;
  readonly topic: string;
  readonly prompt: string;
  maxRounds: number;
  background: boolean;
  backgroundReason: BackgroundReason | undefined;
  status: TeamStatus = "running";
  error: string | undefined;
  startedAt = Date.now();
  completedAt: number | undefined;
  delivered = false;
  done: Promise<void> = Promise.resolve();

  readonly messages: TeamMessage[] = [];
  readonly members = new Map<string, TeamMemberState>();
  readonly memberOrder: string[] = [];

  private nextSeq = 1;
  private round = 0;
  private generation = 0;
  private epochStartSeq = 1;
  private latestProposalSeq = 0;
  private latestProposalAuthor: string | undefined;
  private latestInvalidationSeq = 0;
  private resolveDone: (() => void) | undefined;
  private abortRequested = false;
  private settling = false;
  private pendingOutcome: Exclude<TeamStatus, "running"> | undefined;
  private listeners = new Set<() => void>();
  private memberUnsubs: Array<() => void> = [];
  private ticker: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly init: TeamInit) {
    this.id = init.id;
    this.topic = init.topic;
    this.prompt = init.prompt;
    this.maxRounds = Math.max(1, Math.min(20, Math.floor(init.maxRounds)));
    this.background = init.background;
    this.backgroundReason = init.background ? "explicit" : undefined;

    for (const participant of init.participants) {
      this.memberOrder.push(participant.name);
    }

    for (const participant of init.participants) {
      const postTool = this.createPostTeamTool(participant.name);
      const agent = new Agent({
        id: `${this.id}:${participant.name}`,
        name: participant.name,
        description: `${participant.name} (${this.topic})`,
        model: participant.model,
        thinking: participant.thinking,
        inheritContext: participant.inheritContext,
        systemPromptOverride: participant.systemPromptOverride,
        allowedTools: participant.allowedTools,
        customTools: [postTool],
        promptNote:
          `You are "${participant.name}", a participant in a multi-agent collaboration team. ` +
          "Work autonomously, inspect files and use available tools as needed (including editing, testing, auditing, or debugging), and coordinate with other participants using the `post_team` tool.",
        skipInheritedWrap: true,
        background: false,
        createSession: init.createSession,
      });
      agent.status = "completed";
      const member: TeamMemberState = {
        config: participant,
        agent,
        confirmedSeq: 0,
        reservedSeq: 0,
        runToken: 0,
        inFlightSteers: [],
        posts: 0,
        approvedProposalSeq: 0,
        initialized: false,
        postedInCurrentRun: false,
        pendingWake: false,
        pendingWakeSeq: 0,
        pendingRecoverySeq: 0,
        busy: false,
        settled: Promise.resolve(),
        steerChain: Promise.resolve(),
        turnStartedAt: this.startedAt,
        turnStartTools: 0,
        activeGeneration: 0,
      };
      this.members.set(participant.name, member);
      this.memberUnsubs.push(agent.onChange(() => this.changed()));
      this.memberUnsubs.push(
        agent.onUserMessage((msgText) => {
          // Match ONLY the opening `<team-update ...>` envelope tag with the unique per-delivery ID,
          // so user message prose can never forge confirmation.
          const trimmed = msgText.trimStart();
          for (const item of member.inFlightSteers) {
            if (!item.confirmed && !item.failed && trimmed.startsWith(item.envelopePrefix)) {
              item.confirmed = true;
            }
          }
          // Advance confirmedSeq strictly across contiguous confirmed ranges (never skip a failed earlier range).
          this.advanceContiguousConfirmed(member);
          if (member.pendingRecoverySeq > 0 && member.confirmedSeq >= member.pendingRecoverySeq) {
            member.pendingRecoverySeq = 0;
          }
        }),
      );
    }
  }

  get isRunning(): boolean {
    return this.status === "running";
  }

  /** Whether the room is actively running and still accepting mid-run steering. */
  get isAcceptingSteer(): boolean {
    return this.isRunning && !this.pendingOutcome && !this.abortRequested;
  }

  get currentRound(): number {
    return this.round;
  }

  get currentEpochStartSeq(): number {
    return this.epochStartSeq;
  }

  get totalToolUses(): number {
    let total = 0;
    for (const m of this.members.values()) total += m.agent.totalToolUses;
    return total;
  }

  get activeMembers(): TeamMemberState[] {
    return [...this.members.values()].filter((m) => m.busy && m.activeGeneration === this.generation);
  }

  /** Latest active tool trace across running members for live UI rendering. */
  get activeActivity(): { member: string; tool?: string; target?: string; recentTools: ToolTraceEntry[] } | undefined {
    const active = this.activeMembers[0];
    if (!active) return undefined;
    return {
      member: active.config.name,
      tool: active.agent.activity,
      target: active.agent.activityTarget,
      recentTools: active.agent.recentTools,
    };
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed(): void {
    for (const fn of this.listeners) fn();
  }

  moveToBackground(reason: BackgroundReason = "user_message"): boolean {
    if (!this.isRunning) return false;
    this.background = true;
    this.backgroundReason = reason;
    this.changed();
    return true;
  }

  markDelivered(): void {
    if (this.delivered) return;
    this.delivered = true;
    if (this.background) this.changed();
  }

  /** Start the initial discussion by waking the first participant (lead proposer). */
  start(): Promise<void> {
    this.generation += 1;
    this.epochStartSeq = this.nextSeq;
    this.status = "running";
    this.error = undefined;
    this.startedAt = Date.now();
    this.completedAt = undefined;
    this.abortRequested = false;
    this.settling = false;
    this.pendingOutcome = undefined;
    this.delivered = false;
    this.done = new Promise<void>((resolve) => {
      this.resolveDone = resolve;
    });
    this.startTicker();

    const firstName = this.memberOrder[0];
    if (!firstName) {
      this.finish("error", "No participants configured.");
      return this.done;
    }

    const first = this.members.get(firstName)!;
    this.wakeMember(first, this.generation);
    this.changed();
    return this.done;
  }

  /** Continue an already finished room with new guidance and extra round budget. */
  continueWith(message: string, opts?: { target?: string; extraRounds?: number; background?: boolean }): boolean {
    if (this.isRunning) return false;
    const target = opts?.target?.trim() || "all";
    if (target !== "all" && !this.members.has(target)) return false;

    const extra = Math.max(1, Math.min(10, Math.floor(opts?.extraRounds ?? 3)));
    this.generation += 1;
    const gen = this.generation;
    this.epochStartSeq = this.nextSeq;
    this.maxRounds = Math.max(this.maxRounds, this.round + extra);
    this.status = "running";
    this.error = undefined;
    this.completedAt = undefined;
    this.abortRequested = false;
    this.settling = false;
    this.pendingOutcome = undefined;
    this.delivered = false;
    if (opts?.background !== undefined) {
      this.background = opts.background;
      this.backgroundReason = opts.background ? "explicit" : undefined;
    }
    this.done = new Promise<void>((resolve) => {
      this.resolveDone = resolve;
    });
    this.startTicker();

    this.recordExternalMessage("lead", target, message);

    const wakeTarget = target === "all" ? this.members.get(this.memberOrder[0]!)! : this.members.get(target)!;
    const stillBusy = [...this.members.values()].filter((m) => m.busy || m.agent.isRunning);
    if (stillBusy.length > 0) {
      // Wait for ALL prior-generation child runs AND their steerChains to settle before starting
      // the new generation, preventing session reuse races or dropped wakes.
      wakeTarget.pendingWake = true;
      void Promise.allSettled(stillBusy.map((m) => m.settled)).then(() => {
        if (this.generation !== gen || !this.isRunning || this.pendingOutcome) return;
        this.flushPendingWakes(gen);
      });
    } else {
      this.wakeMember(wakeTarget, gen);
    }
    this.changed();
    return true;
  }

  /**
   * Inject a message from `"user"` or `"lead"` into an actively running room.
   * Returns `false` if the room is not running, already settling, or target is unknown.
   */
  steer(from: "user" | "lead", message: string, target = "all"): boolean {
    if (!this.isAcceptingSteer) return false;
    const cleanTarget = target.trim() || "all";
    if (cleanTarget !== "all" && !this.members.has(cleanTarget)) return false;

    const gen = this.generation;
    const msg = this.recordExternalMessage(from, cleanTarget, message);

    const recipients = cleanTarget === "all" ? [...this.members.values()] : [this.members.get(cleanTarget)!];
    const runningRecipients = recipients.filter((m) => m.busy && m.activeGeneration === gen);

    if (cleanTarget === "all" && runningRecipients.length === 0) {
      const leadProposer = this.members.get(this.memberOrder[0]!)!;
      this.wakeMember(leadProposer, gen);
    } else {
      for (const recipient of recipients) {
        if (recipient.busy && recipient.activeGeneration === gen) {
          // If the member already posted in its current run or its agent has already exited
          // (awaiting steerChain settlement), defer to a fresh turn at the next safe boundary.
          if (recipient.postedInCurrentRun || !recipient.agent.isRunning) {
            recipient.pendingWakeSeq = msg.seq;
            continue;
          }
          this.enqueueSteer(recipient, msg.seq, gen);
        } else if (cleanTarget !== "all") {
          this.wakeMember(recipient, gen);
        }
      }
    }
    this.changed();
    return true;
  }

  private nextDeliveryId = 1;

  /**
   * Advance `confirmedSeq` only across contiguous confirmed steer ranges so a failed earlier
   * steer followed by a later successful steer can never skip the failed message.
   */
  private advanceContiguousConfirmed(member: TeamMemberState): void {
    for (const item of member.inFlightSteers) {
      if (item.runToken !== member.runToken) continue;
      if (item.failed || !item.confirmed) break;
      if (item.fromSeq <= member.confirmedSeq) {
        member.confirmedSeq = Math.max(member.confirmedSeq, item.targetSeq);
      } else {
        break;
      }
    }
  }

  /**
   * Serialize mid-run steers per member, bound to both room generation and member runToken.
   * Each steer computes its unread range right before dispatch (after any prior steer in the
   * chain settles) from the first uncovered failed range (never duplicating earlier still-queued
   * successful steers and never skipping a failed earlier range).
   */
  private enqueueSteer(recipient: TeamMemberState, targetSeq: number, gen: number): void {
    const runToken = recipient.runToken;
    recipient.steerChain = recipient.steerChain.then(async () => {
      if (
        this.generation !== gen ||
        !this.isAcceptingSteer ||
        recipient.runToken !== runToken ||
        !recipient.busy ||
        !recipient.agent.isRunning ||
        recipient.activeGeneration !== gen ||
        recipient.postedInCurrentRun
      ) {
        if (this.generation === gen && this.isAcceptingSteer && recipient.confirmedSeq < targetSeq) {
          recipient.pendingRecoverySeq = Math.max(recipient.pendingRecoverySeq, targetSeq);
          this.flushPendingWakes(gen);
        }
        return;
      }

      // Compute the exact uncovered startSeq:
      // - If an earlier steer failed, start from the first failed range's `fromSeq` so any earlier
      //   successfully queued (but not yet consumed) steers are NOT duplicated, while the failed
      //   range is cleanly covered.
      // - Otherwise start from max(confirmedSeq, reservedSeq).
      const runSteers = recipient.inFlightSteers.filter((s) => s.runToken === runToken);
      const firstFailed = runSteers.find((s) => s.failed);
      const startSeq = firstFailed
        ? Math.max(recipient.confirmedSeq, firstFailed.fromSeq)
        : Math.max(recipient.confirmedSeq, recipient.reservedSeq);
      if (targetSeq <= startSeq) return;

      const deliveryId = `${this.id}-${runToken}-${this.nextDeliveryId++}`;
      const envelopePrefix = `<team-update delivery="${deliveryId}"`;
      const update = this.buildRangeUpdate(recipient, startSeq, targetSeq, deliveryId);
      const tracking = {
        runToken,
        fromSeq: startSeq,
        targetSeq,
        envelopePrefix,
        confirmed: false,
        failed: false,
      };
      if (firstFailed) {
        // Drop obsolete failed markers covered by this fresh rebuild while preserving
        // any earlier successfully queued/confirmed steers.
        recipient.inFlightSteers = recipient.inFlightSteers.filter((s) => !s.failed);
      }
      recipient.inFlightSteers.push(tracking);
      recipient.reservedSeq = Math.max(recipient.reservedSeq, targetSeq);

      const ok = await recipient.agent.steer(update).catch(() => false);
      if (this.generation !== gen || !this.isAcceptingSteer || recipient.runToken !== runToken || !recipient.busy) return;
      if (!ok) {
        tracking.failed = true;
        this.recomputeReservedSeq(recipient);
        recipient.pendingRecoverySeq = Math.max(recipient.pendingRecoverySeq, targetSeq);
        this.flushPendingWakes(gen);
      }
    });
  }

  private recomputeReservedSeq(member: TeamMemberState): void {
    let maxSeq = member.confirmedSeq;
    for (const item of member.inFlightSteers) {
      if (item.runToken === member.runToken && !item.failed) {
        maxSeq = Math.max(maxSeq, item.targetSeq);
      }
    }
    member.reservedSeq = maxSeq;
  }

  private recordExternalMessage(from: "user" | "lead", target: string, content: string): TeamMessage {
    const msg: TeamMessage = {
      seq: this.nextSeq++,
      round: Math.max(1, this.round),
      from,
      to: target,
      verdict: "comment",
      summary: summarizeOneLine(content),
      content: content.trim(),
      timestamp: Date.now(),
      toolUses: 0,
      durationMs: 0,
    };
    this.messages.push(msg);
    this.invalidateAllApprovals(msg.seq);
    return msg;
  }

  private invalidateAllApprovals(seq: number): void {
    this.latestInvalidationSeq = Math.max(this.latestInvalidationSeq, seq);
    for (const member of this.members.values()) {
      member.approvedProposalSeq = 0;
    }
  }

  private createPostTeamTool(senderName: string) {
    const others = this.memberOrder.filter((n) => n !== senderName);
    return defineTool({
      name: "post_team",
      label: "Post Team",
      description:
        `Post an update to the shared team board as "${senderName}". ` +
        `Address a specific peer (${others.join(", ") || "peer"}), "all" to address every peer, or "lead" to escalate a blocking decision to the main agent. ` +
        'Set verdict to signal state: "propose" (initial or revised work/proposal), "request_changes" (needs fixes), ' +
        '"approve" (verified and agree with the current state), "consensus" (final consolidated outcome after peers approve), ' +
        '"escalate" (needs user/lead decision), or "comment". Post once per turn, then end your turn.',
      parameters: Type.Object({
        to: Type.String({
          description: `Recipient name (${others.join(", ")}), "all", or "lead".`,
        }),
        message: Type.String({
          description: "Your implementation update, proposal, audit/review feedback, revision, or final consolidated outcome.",
        }),
        verdict: Type.Optional(
          Type.String({
            description: `Optional verdict: ${TEAM_VERDICTS.join(" | ")}.`,
          }),
        ),
        summary: Type.Optional(
          Type.String({
            description: "Optional one-line summary shown in the team timeline.",
          }),
        ),
      }),
      execute: async (_toolCallId, params) => {
        return this.handlePost(senderName, params, false);
      },
    });
  }

  private handlePost(
    senderName: string,
    params: { to: string; message: string; verdict?: string; summary?: string },
    isFallback: boolean,
  ) {
    const sender = this.members.get(senderName);
    if (!sender) {
      return {
        content: [{ type: "text" as const, text: `Unknown participant "${senderName}".` }],
        details: {},
      };
    }

    if (!this.isRunning || this.pendingOutcome || (!isFallback && sender.activeGeneration !== this.generation)) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Team ${this.id} has already concluded (${this.pendingOutcome ?? this.status}). Wrap up without posting further.`,
          },
        ],
        details: {},
      };
    }

    if (!isFallback && sender.postedInCurrentRun) {
      return {
        content: [
          {
            type: "text" as const,
            text: "You already posted in this turn. End your turn now so your peer(s) can respond before posting again.",
          },
        ],
        details: {},
      };
    }

    const rawTo = params.to.trim();
    let verdict = normalizeVerdict(params.verdict);
    if (rawTo !== "all" && rawTo !== "lead" && !this.members.has(rawTo)) {
      const valid = [...this.memberOrder.filter((n) => n !== senderName), "all", "lead"].join(", ");
      return {
        content: [{ type: "text" as const, text: `Unknown recipient "${rawTo}". Use one of: ${valid}.` }],
        details: {},
      };
    }
    if (rawTo === senderName) {
      return {
        content: [{ type: "text" as const, text: 'Cannot address a post to yourself. Choose a peer, "all", or "lead".' }],
        details: {},
      };
    }

    const body = params.message.trim();
    if (!body) {
      return {
        content: [{ type: "text" as const, text: "Message cannot be empty." }],
        details: {},
      };
    }

    // Validate explicit `consensus`: a participant cannot unilaterally declare consensus
    // without peer participation/approval in the current epoch (prevents first-post or
    // post-rejection unilateral termination).
    let downgradedConsensus = false;
    if (verdict === "consensus" && !this.canDeclareConsensus(senderName, sender)) {
      verdict = "propose";
      downgradedConsensus = true;
    }

    this.round += 1;
    const now = Date.now();
    const msg: TeamMessage = {
      seq: this.nextSeq++,
      round: this.round,
      from: senderName,
      to: rawTo,
      verdict,
      summary: params.summary?.trim() || summarizeOneLine(body),
      content: body,
      model: sender.agent.model?.id ?? sender.config.model?.id,
      timestamp: now,
      toolUses: Math.max(0, sender.agent.totalToolUses - sender.turnStartTools),
      durationMs: Math.max(0, now - sender.turnStartedAt),
    };
    this.messages.push(msg);
    sender.posts += 1;
    if (sender.confirmedSeq >= sender.pendingWakeSeq) sender.pendingWakeSeq = 0;
    sender.postedInCurrentRun = true;
    sender.turnStartedAt = now;
    sender.turnStartTools = sender.agent.totalToolUses;

    if (verdict !== "comment") {
      sender.lastVerdict = verdict;
    }

    // If the sender had unconfirmed queued steers while running, leave confirmedSeq unchanged
    // until the turn completes; for approval verification we use confirmedSeq (delivered before turn start).
    if (verdict === "propose") {
      this.latestProposalSeq = msg.seq;
      this.latestProposalAuthor = senderName;
      this.invalidateAllApprovals(msg.seq);
    } else if (verdict === "request_changes") {
      this.invalidateAllApprovals(msg.seq);
    } else if (verdict === "approve") {
      if (
        this.latestProposalSeq > 0 &&
        sender.confirmedSeq >= this.latestProposalSeq &&
        sender.confirmedSeq >= this.latestInvalidationSeq
      ) {
        sender.approvedProposalSeq = this.latestProposalSeq;
      } else if (this.latestProposalSeq === 0 && sender.confirmedSeq >= this.latestInvalidationSeq) {
        const firstOther = this.messages.find((m) => m.from !== senderName && m.from !== "user" && m.from !== "lead");
        if (firstOther && sender.confirmedSeq >= firstOther.seq) {
          this.latestProposalSeq = firstOther.seq;
          this.latestProposalAuthor = firstOther.from;
          sender.approvedProposalSeq = firstOther.seq;
        }
      }
    }

    this.changed();

    // 1. Escalation to lead concludes the room once the sender finishes its turn.
    if (verdict === "escalate" || rawTo === "lead") {
      this.pendingOutcome = "escalated";
      this.abortOtherRunningMembers(senderName);
      return {
        content: [{ type: "text" as const, text: `Escalated to lead (round ${this.round}). End your turn now.` }],
        details: {},
      };
    }

    // 2. Validated explicit consensus concludes the room once the sender finishes its turn.
    if (verdict === "consensus") {
      this.pendingOutcome = "consensus";
      this.abortOtherRunningMembers(senderName);
      return {
        content: [{ type: "text" as const, text: `Consensus recorded (round ${this.round}). End your turn now.` }],
        details: {},
      };
    }

    // 3. Implicit consensus: every non-proposer peer has approved the latest proposal.
    if (verdict === "approve" && this.hasFullPeerApproval()) {
      this.pendingOutcome = "consensus";
      this.abortOtherRunningMembers(senderName);
      return {
        content: [{ type: "text" as const, text: `All reviewers approved (round ${this.round}). End your turn now.` }],
        details: {},
      };
    }

    // 4. Hard round limit guardrail.
    if (this.round >= this.maxRounds) {
      this.pendingOutcome = "max_rounds";
      this.abortOtherRunningMembers(senderName);
      return {
        content: [{ type: "text" as const, text: `Reached round limit (${this.maxRounds}). End your turn now.` }],
        details: {},
      };
    }

    // 5. Queue addressed peer(s) to wake cleanly at turn boundary.
    const proposerName = this.latestProposalAuthor ?? this.memberOrder[0];
    const recipients =
      rawTo === "all"
        ? [...this.members.values()].filter((m) => m.config.name !== senderName)
        : [this.members.get(rawTo)!];

    if (verdict === "approve") {
      const isStaleApproval = this.latestProposalSeq > 0 && sender.confirmedSeq < this.latestProposalSeq;
      if (isStaleApproval) {
        sender.pendingWake = true;
      }

      const otherReviewers = [...this.members.values()].filter(
        (m) => m.config.name !== proposerName && m.config.name !== senderName,
      );
      const pendingReviewers = otherReviewers.filter((r) => r.approvedProposalSeq !== this.latestProposalSeq);

      // Schedule outstanding idle reviewers FIRST so we know whether any reviewer still needs to run
      // before deciding whether waking the proposer is redundant.
      for (const reviewer of pendingReviewers) {
        if (!reviewer.busy && !reviewer.pendingWake && !reviewer.pendingWakeSeq && reviewer.confirmedSeq < this.latestProposalSeq) {
          reviewer.pendingWake = true;
        }
      }

      const anyReviewerPending = pendingReviewers.some(
        (r) => (r.busy && r.activeGeneration === this.generation) || r.pendingWake || r.pendingWakeSeq > 0,
      );

      for (const recipient of recipients) {
        if (recipient.config.name === proposerName && (anyReviewerPending || isStaleApproval)) continue;
        recipient.pendingWakeSeq = msg.seq;
      }
    } else {
      for (const recipient of recipients) {
        recipient.pendingWakeSeq = msg.seq;
      }
    }

    const remaining = this.maxRounds - this.round;
    const note = downgradedConsensus
      ? "Note: peers have not yet reviewed/approved the latest revision, so this was recorded as a `propose` for peer sign-off. "
      : "";
    return {
      content: [
        {
          type: "text" as const,
          text:
            `${note}Posted #${msg.seq} to ${rawTo} (round ${this.round}/${this.maxRounds}, ${remaining} remaining). ` +
            "End your turn now and wait for their reply.",
        },
      ],
      details: {},
    };
  }

  /**
   * Explicit `consensus` is allowed only when:
   * - All other reviewers have already approved the latest proposal (and no invalidation followed), OR
   * - Every non-sender peer has already approved the latest proposal and the sender is the final reviewer signing off.
   */
  private canDeclareConsensus(senderName: string, sender: TeamMemberState): boolean {
    if (this.latestProposalSeq <= 0 || this.latestProposalSeq < this.latestInvalidationSeq) return false;
    if (sender.confirmedSeq < this.latestInvalidationSeq) return false;

    const proposerName = this.latestProposalAuthor ?? this.memberOrder[0];
    const reviewers = [...this.members.values()].filter((m) => m.config.name !== proposerName);
    if (reviewers.length === 0) return false;

    if (senderName === proposerName) {
      return reviewers.every((r) => r.approvedProposalSeq === this.latestProposalSeq);
    }
    if (sender.confirmedSeq < this.latestProposalSeq) return false;
    return reviewers
      .filter((r) => r.config.name !== senderName)
      .every((r) => r.approvedProposalSeq === this.latestProposalSeq);
  }

  private abortOtherRunningMembers(exceptName: string): void {
    for (const member of this.members.values()) {
      member.pendingWake = false;
      member.pendingWakeSeq = 0;
      member.pendingRecoverySeq = 0;
      if (member.config.name !== exceptName && member.agent.isRunning) {
        member.agent.abort();
      }
    }
  }

  private hasFullPeerApproval(): boolean {
    if (this.latestProposalSeq <= 0 || this.latestProposalSeq < this.latestInvalidationSeq) return false;
    const proposerName = this.latestProposalAuthor ?? this.memberOrder[0];
    const reviewers = [...this.members.values()].filter((m) => m.config.name !== proposerName);
    if (reviewers.length === 0) return false;
    return reviewers.every((r) => r.approvedProposalSeq === this.latestProposalSeq);
  }

  private messagesInRange(member: TeamMemberState, afterSeq: number, upToSeq: number): TeamMessage[] {
    return this.messages.filter(
      (m) => m.seq > afterSeq && m.seq <= upToSeq && m.from !== member.config.name,
    );
  }

  private buildInitialPrompt(member: TeamMemberState, upToSeq: number): string {
    const others = this.memberOrder.filter((n) => n !== member.config.name);
    const defaultPeer = others[0] ?? "all";
    const isStarter = this.messages.length === 0;
    const unread = this.messagesInRange(member, member.confirmedSeq, upToSeq);

    const lines = [
      "<team_instructions>",
      `Team ID: ${this.id}`,
      `Topic: ${this.topic}`,
      `You are: ${member.config.name}`,
      `Your role: ${member.config.role}`,
      `Round budget: ${this.maxRounds} total posts across all participants.`,
      "",
      "Participants:",
      buildParticipantRoster(this.init.participants),
      "",
      "Protocol:",
      `- Inspect files or run available tools as needed to verify facts, edit code, or run checks before posting.`,
      `- Use \`post_team\` once per turn to post your contribution to the shared board (e.g. to: "${defaultPeer}" or "all").`,
      `- When proposing or revising work/solutions, use verdict: "propose".`,
      `- When reviewing/auditing: if you find concrete flaws, bugs, gaps, or better alternatives, use verdict: "request_changes" with specific actionable points; if the work is solid and verified, use verdict: "approve".`,
      `- If all concerns are resolved and peers have approved, you may post the final agreed outcome with verdict: "consensus".`,
      `- If a blocking product/requirement ambiguity requires the user or main agent to decide, post to: "lead" with verdict: "escalate".`,
      `- After calling \`post_team\`, end your turn promptly so your peer can respond without delay.`,
      "</team_instructions>",
      "",
      "## Task Brief",
      this.prompt,
    ];

    if (unread.length > 0) {
      lines.push("", "## Board So Far", unread.map(formatBoardEntry).join("\n\n"));
      lines.push(
        "",
        `Review the latest post(s) above and respond via \`post_team\` (${Math.max(0, this.maxRounds - this.round)} posts remaining).`,
      );
    } else if (isStarter) {
      lines.push(
        "",
        `You are starting the team session. Investigate/work as needed and post your initial update via \`post_team\` to "${defaultPeer}" with verdict: "propose".`,
      );
    }

    return lines.join("\n");
  }

  private buildRangeUpdate(member: TeamMemberState, afterSeq: number, upToSeq: number, deliveryId?: string): string {
    const unread = this.messagesInRange(member, afterSeq, upToSeq);
    const remaining = Math.max(0, this.maxRounds - this.round);
    const body = unread.length > 0 ? unread.map(formatBoardEntry).join("\n\n") : "(no new posts)";
    const deliveryAttr = deliveryId ? ` delivery="${deliveryId}"` : "";
    return [
      `<team-update${deliveryAttr} round="${this.round}/${this.maxRounds}" remaining="${remaining}" upto="${upToSeq}">`,
      body,
      "</team-update>",
      "",
      `Respond via \`post_team\` (use verdict: "approve" or "consensus" once aligned, "request_changes" if issues remain, or to: "lead" with verdict: "escalate" if blocked).`,
    ].join("\n");
  }

  private wakeMember(member: TeamMemberState, gen: number): void {
    if (!this.isRunning || this.pendingOutcome || gen !== this.generation) return;
    if (member.busy || member.agent.isRunning) {
      member.pendingWake = true;
      return;
    }

    member.pendingWake = false;
    member.pendingWakeSeq = 0;
    member.pendingRecoverySeq = 0;
    member.postedInCurrentRun = false;
    member.busy = true;
    member.activeGeneration = gen;
    member.runToken += 1;
    const runToken = member.runToken;
    member.inFlightSteers = [];
    member.turnStartedAt = Date.now();
    member.turnStartTools = member.agent.totalToolUses;

    const latestSeq = this.messages.at(-1)?.seq ?? 0;
    const prevConfirmed = member.confirmedSeq;
    const prompt = member.initialized
      ? this.buildRangeUpdate(member, member.confirmedSeq, latestSeq)
      : this.buildInitialPrompt(member, latestSeq);

    const runTargetSeq = latestSeq;
    member.reservedSeq = Math.max(member.confirmedSeq, runTargetSeq);
    member.confirmedSeq = Math.max(member.confirmedSeq, runTargetSeq);

    const run = member.agent.run(prompt);
    member.settled = run.then(async () => {
      // Wait for any in-flight SDK steer call from this run to settle before releasing the
      // session for reuse, preventing a delayed steer from mutating a subsequent run's queue.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const drained = await Promise.race([
        member.steerChain.then(() => true, () => false),
        new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 2000); }),
      ]);
      if (timer) clearTimeout(timer);
      if (!drained) {
        member.agent.retireSession();
        member.steerChain = Promise.resolve();
      }
      this.onMemberRunEnded(member, run, gen, runToken, prevConfirmed, runTargetSeq);
    });
    this.changed();
  }

  private onMemberRunEnded(
    member: TeamMemberState,
    run: Promise<void>,
    gen: number,
    runToken: number,
    prevConfirmed: number,
    runTargetSeq: number,
  ): void {
    // Reject superseded member runs BEFORE mutating any shared delivery state.
    if (member.runToken !== runToken || member.agent.done !== run) return;

    // Drain any unconsumed SDK steering/follow-up messages queued during this run (for example,
    // a delayed steer that resolved just as the prompt exited) so the next recovery wake will
    // deliver the exact unread range cleanly once instead of duplicating it.
    const hadLeftoverQueued = member.agent.removeTeamSteers(member.inFlightSteers.map((s) => s.envelopePrefix));

    this.advanceContiguousConfirmed(member);
    const confirmedFromSteers = member.confirmedSeq;
    const hadUnconfirmedSteer =
      hadLeftoverQueued ||
      member.inFlightSteers.some((s) => s.runToken === runToken && (!s.confirmed || s.failed));
    member.inFlightSteers = [];

    if (member.agent.acceptedLastRun && member.agent.status !== "error") {
      member.initialized = true;
      member.confirmedSeq = Math.max(prevConfirmed, runTargetSeq, confirmedFromSteers);
      member.reservedSeq = member.confirmedSeq;
    } else {
      member.confirmedSeq = prevConfirmed;
      member.reservedSeq = prevConfirmed;
    }

    if (!member.agent.hasSession && member.agent.acceptedLastRun) {
      member.initialized = false;
      member.confirmedSeq = member.reservedSeq = 0;
    }

    // Clear recovery marker if confirmedSeq already covers it.
    if (member.pendingRecoverySeq > 0 && member.confirmedSeq >= member.pendingRecoverySeq) {
      member.pendingRecoverySeq = 0;
    }

    // Mark member settled AFTER its delivery state and fallback processing are ready.
    // Release `busy` here so activeMembers accurately reflects remaining unsettled members.
    member.busy = false;

    // Ignore state-machine transitions for stale room generations.
    if (gen !== this.generation) return;

    if (!this.isRunning) {
      this.changed();
      return;
    }

    if (this.abortRequested) {
      this.finish("aborted");
      return;
    }

    if (this.pendingOutcome) {
      if (this.activeMembers.length === 0) {
        this.finish(this.pendingOutcome);
      }
      return;
    }

    if (member.agent.status === "error") {
      this.finish("error", `${member.config.name} failed: ${member.agent.error ?? "provider error"}`);
      return;
    }

    if (member.agent.status === "aborted") {
      this.finish("aborted");
      return;
    }

    // If an external steer arrived mid-run and was NOT confirmed consumed by the model,
    // schedule a recovery wake for the unread range.
    const latestSeq = this.messages.at(-1)?.seq ?? 0;
    if (hadUnconfirmedSteer && member.confirmedSeq < latestSeq) {
      member.pendingRecoverySeq = Math.max(member.pendingRecoverySeq, latestSeq);
    }

    // Deadlock monitor: if a participant finished without calling `post_room`
    // and produced a text answer, record it as a plain comment (NEVER fabricate consensus).
    if (!member.postedInCurrentRun && member.agent.result.trim()) {
      const others = this.memberOrder.filter((n) => n !== member.config.name);
      const fallbackTo = others[0] ?? "lead";
      this.handlePost(
        member.config.name,
        {
          to: fallbackTo,
          message: member.agent.result.trim(),
          verdict: "comment",
        },
        true,
      );
      if (this.pendingOutcome) {
        if (this.activeMembers.length === 0) this.finish(this.pendingOutcome);
        return;
      }
    }

    this.flushPendingWakes(gen);

    // If every current-generation member has settled and no wakeups remain, settle the room cleanly.
    if (this.isRunning && this.activeMembers.length === 0) {
      const anyPending = [...this.members.values()].some(
        (m) => m.pendingWake || m.pendingWakeSeq > 0 || (m.pendingRecoverySeq > 0 && m.confirmedSeq < m.pendingRecoverySeq),
      );
      if (!anyPending) {
        const epochPosts = this.messages.filter(
          (m) => m.seq >= this.epochStartSeq && m.from !== "user" && m.from !== "lead",
        );
        this.finish(
          epochPosts.length > 0 ? "completed" : "error",
          epochPosts.length === 0 ? "Participants finished without posting a response." : undefined,
        );
      }
    }
    this.changed();
  }

  private flushPendingWakes(gen: number): void {
    if (!this.isRunning || this.pendingOutcome || gen !== this.generation) return;
    for (const member of this.members.values()) {
      const needsRecovery = member.pendingRecoverySeq > 0 && member.confirmedSeq < member.pendingRecoverySeq;
      if ((member.pendingWake || member.pendingWakeSeq > 0 || needsRecovery) && !member.busy && !member.agent.isRunning) {
        this.wakeMember(member, gen);
      }
    }
  }

  private startTicker(): void {
    this.stopTicker();
    this.ticker = setInterval(() => this.changed(), 1000);
    this.ticker.unref?.();
  }

  private stopTicker(): void {
    if (!this.ticker) return;
    clearInterval(this.ticker);
    this.ticker = undefined;
  }

  private finish(status: Exclude<TeamStatus, "running">, error?: string): void {
    if (this.settling || !this.isRunning) return;
    this.settling = true;
    this.status = status;
    this.error = error;
    this.completedAt = Date.now();
    this.stopTicker();

    for (const member of this.members.values()) {
      member.pendingWake = false;
      member.pendingWakeSeq = 0;
      member.pendingRecoverySeq = 0;
      if (member.agent.isRunning) {
        member.agent.abort();
      }
    }

    this.changed();
    const resolve = this.resolveDone;
    this.resolveDone = undefined;
    resolve?.();
  }

  /** Abort the room without disposing member sessions (so it can still be inspected or continued). */
  abort(): boolean {
    if (!this.isRunning || this.abortRequested) return false;
    this.abortRequested = true;
    this.finish("aborted");
    return true;
  }

  /** Dispose all member sessions and clear listeners. */
  async dispose(): Promise<void> {
    this.abort();
    this.stopTicker();
    for (const unsub of this.memberUnsubs) unsub();
    this.memberUnsubs = [];
    await Promise.allSettled([...this.members.values()].map((m) => m.agent.dispose()));
  }

  /** Pick the authoritative conclusion message for the current team outcome and continuation epoch. */
  getConclusionMessage(): TeamMessage | undefined {
    const peerMessages = this.messages.filter((m) => m.from !== "user" && m.from !== "lead");
    const epochMessages = peerMessages.filter((m) => m.seq >= this.epochStartSeq);
    // Never fall back to external user/lead guidance or an earlier epoch's conclusion when
    // the current epoch has no participant posts.
    if (epochMessages.length === 0) {
      return undefined;
    }
    const pool = epochMessages;

    const findLast = (pred: (m: TeamMessage) => boolean) => [...pool].reverse().find(pred);

    if (this.status === "escalated") {
      return findLast((m) => m.verdict === "escalate" || m.to === "lead") ?? pool.at(-1);
    }

    if (this.status === "consensus") {
      const explicit = findLast((m) => m.verdict === "consensus");
      if (explicit) return explicit;
      if (this.latestProposalSeq >= this.epochStartSeq) {
        const proposal = this.messages.find((m) => m.seq === this.latestProposalSeq);
        if (proposal) return proposal;
      }
      return findLast((m) => m.verdict !== "approve") ?? pool.at(-1);
    }

    return findLast((m) => m.verdict === "propose") ?? pool.at(-1);
  }

  toArchiveSnapshot(): TeamArchiveSnapshot {
    const conclusion = this.getConclusionMessage()?.content ?? "";
    return {
      teamId: this.id,
      topic: this.topic,
      status: this.status,
      rounds: this.round,
      maxRounds: this.maxRounds,
      participants: this.init.participants.map((p) => ({
        name: p.name,
        role: p.role,
        ...(p.mode ? { mode: p.mode } : {}),
        ...(p.model?.id ? { model: p.model.id } : {}),
        ...(p.thinking ? { thinking: p.thinking } : {}),
      })),
      messages: this.messages.map((m) => ({ ...m })),
      conclusion,
      startedAt: this.startedAt,
      completedAt: this.completedAt ?? Date.now(),
    };
  }
}
