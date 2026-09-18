/**
 * Workflow ACTION ENGINE — the runtime that turns one validated WorkflowAction
 * (the THEN of a workflow) into a recorded effect.
 *
 * This is the per-action half of the executor pass. `executeAction` takes a
 * single action plus the trigger context and produces an `ActionStepResult` the
 * executor persists as one WorkflowRunStep. It NEVER throws — every failure is
 * caught and returned as `{ status: 'failed', detail: { error } }` so one bad
 * action can't take down the run.
 *
 * SAFETY — drafts-only posture. This is unattended background work; there is no
 * human to tap "Send". So everything here either DRAFTS (draft_message,
 * run_chippi route through runAutonomousInstruction, whose draft tools only ever
 * write AgentDraft rows) or writes an INTERNAL row (create_task) or records an
 * INTENT (schedule_message). The lone exception that can mutate the outside
 * world is `call_integration`, and it is GATED behind `autonomy === 'auto'`:
 * under 'draft'/'notify' it is skipped, never executed.
 */

import crypto from 'crypto';
import { supabase } from '@/lib/supabase';
import { tenantTable } from '@/lib/tenant-db';
import { logger } from '@/lib/logger';
import { runAutonomousInstruction, buildHeadlessToolContext } from '@/lib/agent/run-instruction';
import { executeToolForEntity } from '@/lib/integrations/composio';
import { sendPushToSpace } from '@/lib/push';
import { createAppNotification } from '@/lib/notifications';
import { evaluateConditions, resolveField } from './conditions';
import { assertPublicHttpTarget, getSafeDispatcher } from '@/lib/net/ssrf-guard';
import type { WorkflowAction, WorkflowAutonomy } from './schema';
import { UPDATE_LEAD_FIELDS } from './schema';

/**
 * Retry a function up to maxAttempts times with exponential backoff.
 * Retries only when isTransient returns true; permanent failures (4xx) are
 * returned immediately. Matches Zapier's default error-retry behaviour.
 */
async function withRetry<T>(
  fn: () => Promise<T>,
  isTransient: (result: T) => boolean,
  maxAttempts = 3,
  baseDelayMs = 1000,
): Promise<T> {
  let last: T | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const result = await fn();
    if (!isTransient(result) || attempt === maxAttempts) return result;
    last = result;
    await new Promise((r) => setTimeout(r, baseDelayMs * 2 ** (attempt - 1)));
  }
  return last!;
}

/**
 * The trigger context an action runs against — the same object shape passed to
 * `evaluateConditions`. The trigger event plus whatever entity rows the
 * trigger-wiring pass resolved. All fields are optional; an action reads
 * defensively (a draft_message with no contact still drafts, addressed by id).
 */
export interface WorkflowContext {
  event?: Record<string, unknown>;
  lead?: Record<string, unknown>;
  contact?: Record<string, unknown>;
  deal?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * TokenPicker offers {{lead.firstName}} / {{lead.lastName}}, but Contact rows
 * only store a single `name`. Derive those fields from `name` when the entity
 * does not already have them, so interpolation matches what the builder inserts.
 */
function enrichLeadFields(entity: Record<string, unknown>): Record<string, unknown> {
  const existingFirst = typeof entity.firstName === 'string' ? entity.firstName.trim() : '';
  const existingLast = typeof entity.lastName === 'string' ? entity.lastName.trim() : '';
  if (existingFirst && existingLast) return entity;

  const name = typeof entity.name === 'string' ? entity.name.trim() : '';
  if (!name) return entity;

  const parts = name.split(/\s+/).filter(Boolean);
  const firstName = existingFirst || parts[0] || '';
  const lastName = existingLast || (parts.length > 1 ? parts.slice(1).join(' ') : '');
  return {
    ...entity,
    ...(firstName ? { firstName } : {}),
    ...(lastName ? { lastName } : {}),
  };
}

/**
 * The outcome of one action, persisted verbatim into a WorkflowRunStep.
 *   - ok      — the effect ran (or was recorded) successfully.
 *   - failed  — the effect was attempted and errored.
 *   - skipped — the effect was deliberately NOT run (e.g. autonomy gate).
 * `detail` is a free-form record surfaced in the run ledger / UI.
 */
export interface ActionStepResult {
  status: 'ok' | 'failed' | 'skipped';
  detail: Record<string, unknown>;
  /**
   * When true the executor stops running remaining actions (used by the
   * 'filter' action type when its condition is not met).
   */
  stop?: boolean;
}

/** Per-action options threaded from the executor. */
export interface ExecuteActionOptions {
  spaceId: string;
  autonomy: WorkflowAutonomy;
  /** The WorkflowRun id, threaded for audit correlation on scheduled rows. */
  runId?: string;
}

/**
 * Sanitize entity-derived display text before it's interpolated into the agent
 * instruction. The recipient name comes from attacker-controlled input (the
 * public apply form / inbound payloads), so we strip newlines + control chars
 * (which could smuggle a second "instruction"), collapse whitespace, and cap the
 * length — defusing prompt injection while leaving clean names untouched.
 */
function sanitizeRecipientText(name: string): string {
  return sanitizeInterpolatedValue(name).slice(0, 80);
}

/**
 * Sanitize a value substituted into a `{{token}}` slot. Like
 * `sanitizeRecipientText` it strips control chars (so untrusted lead data can't
 * smuggle a second "instruction" via newlines) and collapses runs of
 * whitespace — the prompt-injection defense — but it does NOT cap the length.
 *
 * The 80-char cap belongs to a recipient *display name* only. Applying it to
 * every interpolated value silently truncated real data: a lead's notes in a
 * draft instruction, an auth token in a webhook URL, a formatter/variable value
 * over 80 chars in a webhook JSON body — all corrupted mid-string. Length is
 * not a security control (injection strings are short), so the cap is dropped
 * here and kept only where a short bounded name is genuinely wanted.
 */
function sanitizeInterpolatedValue(value: string): string {
  return value
    // eslint-disable-next-line no-control-regex -- intentionally stripping control chars (incl. newlines)
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Resolve `{{token}}` placeholders in an instruction string against the
 * workflow context. Supports lead.*, trigger.*, and step#.* tokens written
 * by the builder's TokenPicker. Unknown tokens are left as-is so the LLM
 * sees them (rather than a blank) and can handle them gracefully.
 *
 * All resolved values are sanitized through sanitizeInterpolatedValue to
 * prevent prompt injection via untrusted lead data (control chars stripped,
 * whitespace collapsed) — without truncating, so full-length data (webhook
 * payloads, formatter/variable values, long notes) survives interpolation.
 */
export function resolveTokens(template: string, context: WorkflowContext): string {
  return template.replace(/\{\{([^}]+)\}\}/g, (_match, path: string) => {
    const parts = path.trim().split('.');
    if (parts.length < 2) return _match;

    const ns = parts[0];
    const rest = parts.slice(1).join('.');

    let value: unknown = undefined;

    if (ns === 'lead') {
      value = resolveField(enrichLeadFields(context.lead ?? context.contact ?? {}), rest);
    } else if (ns === 'trigger') {
      value = resolveField(context.event ?? {}, rest);
    } else if (/^step\d+$/.test(ns)) {
      const stepData = context[ns];
      if (stepData && typeof stepData === 'object') {
        value = resolveField(stepData as Record<string, unknown>, rest);
      }
    } else if (ns === 'formatter') {
      const fmtData = context.formatter;
      if (fmtData && typeof fmtData === 'object') {
        value = resolveField(fmtData as Record<string, unknown>, rest);
      }
    } else if (ns === 'item') {
      // Inside iterate loops the context carries `item`, `item.index`, `item.count`.
      const itemData = (context as Record<string, unknown>).item;
      if (rest === 'index' || rest === 'count') {
        value = (context as Record<string, unknown>)[`item.${rest}`];
      } else if (itemData !== undefined && itemData !== null) {
        value = typeof itemData === 'object' ? resolveField(itemData as Record<string, unknown>, rest) : itemData;
      }
    } else if (ns === 'lookup') {
      const lookupData = (context as Record<string, unknown>).lookup;
      if (lookupData && typeof lookupData === 'object') {
        value = resolveField(lookupData as Record<string, unknown>, rest);
      }
    } else if (ns === 'vars') {
      const varsData = (context as Record<string, unknown>).vars;
      if (varsData && typeof varsData === 'object') {
        value = resolveField(varsData as Record<string, unknown>, rest);
      }
    }

    if (value === undefined || value === null) return _match;
    const str = typeof value === 'object' ? JSON.stringify(value) : String(value);
    return sanitizeInterpolatedValue(str);
  });
}

/**
 * Best-effort display name for the contact/lead an action addresses, for
 * building the model instruction. Prefers a human name, falls back to an id, so
 * the agent always has SOMETHING to resolve the recipient from.
 */
function describeRecipient(context: WorkflowContext): string {
  const entity = context.contact ?? context.lead ?? context.deal;
  if (entity && typeof entity === 'object') {
    const name = (entity as Record<string, unknown>).name;
    if (typeof name === 'string' && name.trim()) {
      // Untrusted text → sanitize before it reaches the composed instruction.
      const safe = sanitizeRecipientText(name);
      if (safe) return safe;
    }
    const id = (entity as Record<string, unknown>).id;
    if (typeof id === 'string' && id.trim()) return `contact ${id.trim()}`;
  }
  return 'the relevant contact';
}

/** The Contact.id an internal action (create_task) should attach to, if any. */
function resolveContactId(context: WorkflowContext): string | null {
  for (const entity of [context.contact, context.lead]) {
    if (entity && typeof entity === 'object') {
      const id = (entity as Record<string, unknown>).id;
      if (typeof id === 'string' && id.trim()) return id.trim();
    }
  }
  return null;
}

/**
 * draft_message — hand the channel + instruction to the headless agent, which
 * drafts (never sends). ALWAYS allowed regardless of autonomy: a draft leaves
 * nothing unattended. status ok iff the run reports ok.
 */
async function runDraftMessage(
  action: Extract<WorkflowAction, { type: 'draft_message' }>,
  context: WorkflowContext,
  spaceId: string,
): Promise<ActionStepResult> {
  const { channel, instruction } = action.config;
  const recipient = describeRecipient(context);
  const resolved = resolveTokens(instruction, context);
  const composed = `Draft a ${channel} to ${recipient}: ${resolved}`;
  const result = await runAutonomousInstruction({ spaceId, instruction: composed });
  return {
    status: result.ok ? 'ok' : 'failed',
    detail: {
      channel,
      recipient,
      ran: result.ran,
      summary: result.summary,
      ...(result.error ? { error: result.error } : {}),
    },
  };
}

/**
 * run_chippi — run the instruction through the headless agent verbatim. Same
 * drafts-only guarantee as draft_message; always allowed.
 */
async function runChippi(
  action: Extract<WorkflowAction, { type: 'run_chippi' }>,
  context: WorkflowContext,
  spaceId: string,
): Promise<ActionStepResult> {
  const result = await runAutonomousInstruction({
    spaceId,
    instruction: resolveTokens(action.config.instruction, context),
  });
  return {
    status: result.ok ? 'ok' : 'failed',
    detail: {
      ran: result.ran,
      summary: result.summary,
      ...(result.error ? { error: result.error } : {}),
    },
  };
}

/**
 * create_task — record an internal follow-up on the relevant contact. There is
 * no standalone "Task" table in this CRM: a task IS a follow-up date on a
 * Contact (Contact.followUpAt) plus a ContactActivity row of type 'follow_up'
 * (the same shape the set_followup tool writes). We set followUpAt from
 * `dueInDays` (default today) and log the title as the activity line. Internal
 * only — never a send, so always allowed.
 *
 * When the context carries no resolvable Contact.id we can't attach the task;
 * we return 'skipped' with a reason rather than inventing a row.
 */
async function runCreateTask(
  action: Extract<WorkflowAction, { type: 'create_task' }>,
  context: WorkflowContext,
  spaceId: string,
): Promise<ActionStepResult> {
  const contactId = resolveContactId(context);
  if (!contactId) {
    return {
      status: 'skipped',
      detail: { reason: 'create_task: no contact resolved in context', title: action.config.title },
    };
  }

  // Compute the follow-up date: midnight UTC, `dueInDays` days out (default 0).
  const due = new Date();
  due.setUTCHours(0, 0, 0, 0);
  due.setUTCDate(due.getUTCDate() + (action.config.dueInDays ?? 0));
  const followUpAt = due.toISOString();

  const nowIso = new Date().toISOString();
  const { error: updateErr } = await tenantTable(supabase, 'Contact', { spaceId })
    .update({ followUpAt, updatedAt: nowIso })
    .eq('id', contactId);
  if (updateErr) {
    return { status: 'failed', detail: { error: updateErr.message, contactId } };
  }

  // The activity line mirrors set_followup's write so the task shows up in the
  // contact's timeline. Best-effort: the followUpAt above is the real task.
  const { error: activityErr } = await tenantTable(supabase, 'ContactActivity', { spaceId }).insert({
    id: crypto.randomUUID(),
    contactId,
    spaceId,
    type: 'follow_up',
    content: action.config.title,
    metadata: { followUpAt, via: 'workflow' },
  });
  if (activityErr) {
    logger.warn('[workflows.actions] create_task activity insert failed', { contactId }, activityErr);
  }

  return { status: 'ok', detail: { contactId, followUpAt, title: action.config.title } };
}

/**
 * schedule_message — persist a deferred outbound INTENT into "ScheduledMessage".
 * Still no send at action time: we only write the row with a future `sendAt`
 * (now + delayMinutes) and the workflow's autonomy. The scheduled-message cron
 * (lib/workflows/scheduled-dispatch.ts) consumes due rows later and enforces the
 * autonomy posture there — draft/notify never send; only 'auto' may send.
 *
 * The recipient is the contact (preferred) or lead id from context, captured as
 * a plain text pointer the dispatcher resolves at send time. A row with no
 * recipient is still scheduled — the dispatcher will draft/skip rather than
 * mis-send.
 *
 * Tokens ({{lead.name}}, {{trigger.*}}, …) MUST be resolved here: processAuto
 * sends `instruction` as the outbound body, and send-time context has no
 * trigger/step/formatter data. Sibling actions (draft_message, run_chippi)
 * already call resolveTokens; skipping it here shipped literal "{{lead.name}}"
 * to clients on autonomy=auto.
 */
async function runScheduleMessage(
  action: Extract<WorkflowAction, { type: 'schedule_message' }>,
  context: WorkflowContext,
  opts: ExecuteActionOptions,
): Promise<ActionStepResult> {
  const { channel, instruction, delayMinutes } = action.config;
  const resolvedInstruction = resolveTokens(instruction, context);
  const sendAt = new Date(Date.now() + delayMinutes * 60_000).toISOString();
  const recipientContactId = resolveContactId(context);
  const scheduledMessageId = crypto.randomUUID();
  const nowIso = new Date().toISOString();

  const { error } = await tenantTable(supabase, 'ScheduledMessage', { spaceId: opts.spaceId }).insert({
    id: scheduledMessageId,
    spaceId: opts.spaceId,
    workflowId: null,
    runId: opts.runId ?? null,
    channel,
    recipientContactId,
    instruction: resolvedInstruction,
    sendAt,
    autonomy: opts.autonomy,
    status: 'pending',
    detail: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  if (error) {
    return { status: 'failed', detail: { error: error.message, channel, sendAt } };
  }

  return {
    status: 'ok',
    detail: { scheduledMessageId, sendAt, channel, autonomy: opts.autonomy, recipientContactId },
  };
}

/**
 * call_integration — the ONLY action that can SEND/mutate an external system.
 * GATED: executes only under autonomy === 'auto'. Under 'draft'/'notify' it is
 * skipped with a reason. When auto, we resolve the space owner's Composio entity
 * (via the headless context) and dispatch best-effort; an error returns failed.
 */
async function runCallIntegration(
  action: Extract<WorkflowAction, { type: 'call_integration' }>,
  spaceId: string,
  autonomy: WorkflowAutonomy,
): Promise<ActionStepResult> {
  if (autonomy !== 'auto') {
    return {
      status: 'skipped',
      detail: { reason: 'call_integration requires autonomy=auto' },
    };
  }

  const { toolkit, action: integrationAction, params } = action.config;

  // FOLLOW-UP: gate toolkit/integrationAction against an allowlist so an 'auto'
  // workflow can only dispatch vetted (toolkit, action) pairs, not any Composio slug.

  // The Composio entity is the space owner's identity — resolve it the same way
  // the headless agent runner does. No owner → can't dispatch.
  const ctx = await buildHeadlessToolContext(spaceId, new AbortController().signal);
  if (!ctx) {
    return {
      status: 'failed',
      detail: { error: 'could not resolve space owner for integration call', toolkit, action: integrationAction },
    };
  }

  try {
    const result = await executeToolForEntity({
      entityId: ctx.userId,
      slug: integrationAction,
      arguments: params ?? {},
    });
    const successful = (result as { successful?: boolean })?.successful ?? true;
    if (!successful) {
      return {
        status: 'failed',
        detail: {
          toolkit,
          action: integrationAction,
          error: (result as { error?: string })?.error ?? 'integration call failed',
        },
      };
    }
    return { status: 'ok', detail: { toolkit, action: integrationAction } };
  } catch (err) {
    return {
      status: 'failed',
      detail: {
        toolkit,
        action: integrationAction,
        error: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

/**
 * delay — records the intended pause in the run ledger. In serverless execution
 * the delay cannot actually block; the run note makes the intent observable in
 * the audit trail. A future scheduler (DelayedResume table + cron) can honour
 * long delays by replaying remaining actions after the specified interval.
 *
 * until_weekday mode: the intended delay is computed at execution time so that
 * "wait until Monday 9am" always means the NEXT Monday when the step runs,
 * not the Monday computed when the workflow was saved.
 */
function minutesUntilWeekdayHour(weekday: number, hour: number): number {
  const now = new Date();
  const target = new Date(now);
  const daysUntil = (weekday - now.getDay() + 7) % 7;
  // If today is the target weekday but we've already passed the hour, go 7 days out.
  const adjustedDays = daysUntil === 0 && now.getHours() >= hour ? 7 : daysUntil;
  target.setDate(now.getDate() + adjustedDays);
  target.setHours(hour, 0, 0, 0);
  return Math.max(1, Math.round((target.getTime() - now.getTime()) / 60_000));
}

function runDelay(
  action: Extract<WorkflowAction, { type: 'delay' }>,
): ActionStepResult {
  const { delayMode, delayMinutes, untilWeekday, untilHour, untilDate } = action.config;
  const mode = delayMode ?? 'relative';
  const computedMinutes =
    mode === 'until_weekday' && untilWeekday !== undefined && untilHour !== undefined
      ? minutesUntilWeekdayHour(untilWeekday, untilHour)
      : mode === 'until_date' && untilDate
        ? Math.max(1, Math.round((new Date(untilDate).getTime() - Date.now()) / 60_000))
        : (delayMinutes ?? 1);

  return {
    status: 'skipped',
    stop: true,
    detail: {
      delayMode: mode,
      delayMinutes: computedMinutes,
      note:
        'Wait is not scheduled yet. Later steps were not run — we do not skip the wait and send immediately. Remove this step or wait until async delays ship (docs/FEATURE-FREEZE.md).',
    },
  };
}

/**
 * filter — evaluates a single field condition. When the condition is not met
 * the run is halted (stop = true) with status 'skipped'; subsequent actions are
 * not executed. This mirrors Zapier's "Filter by Zapier" step.
 */
function runFilter(
  action: Extract<WorkflowAction, { type: 'filter' }>,
  context: WorkflowContext,
): ActionStepResult {
  const { field, operator, value } = action.config;
  const passed = evaluateConditions(
    { op: 'and', rules: [{ field, operator, value }] },
    context as Record<string, unknown>,
  );
  if (!passed) {
    return {
      status: 'skipped',
      stop: true,
      detail: { filtered: true, field, operator, value, reason: 'filter condition not met' },
    };
  }
  return { status: 'ok', detail: { filtered: false, field, operator, passed: true } };
}

/**
 * Simple date formatter. Supports common patterns used in real estate: US date,
 * ISO date, long-form, and relative. Falls back to locale default for unknowns.
 */
function formatDateValue(date: Date, format: string): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const y = date.getFullYear();
  const m = pad(date.getMonth() + 1);
  const d = pad(date.getDate());
  const monthNames = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  switch (format) {
    case 'MM/DD/YYYY': return `${m}/${d}/${y}`;
    case 'DD/MM/YYYY': return `${d}/${m}/${y}`;
    case 'YYYY-MM-DD': return `${y}-${m}-${d}`;
    case 'Month D, YYYY': return `${monthNames[date.getMonth()]} ${date.getDate()}, ${y}`;
    case 'Mon D, YYYY': return `${monthNames[date.getMonth()].slice(0, 3)} ${date.getDate()}, ${y}`;
    case 'relative': {
      const diffMs = Date.now() - date.getTime();
      const diffDays = Math.round(diffMs / 86400000);
      if (Math.abs(diffDays) === 0) return 'today';
      if (diffDays === 1) return 'yesterday';
      if (diffDays === -1) return 'tomorrow';
      if (diffDays > 0) return `${diffDays} days ago`;
      return `in ${Math.abs(diffDays)} days`;
    }
    default: return date.toLocaleDateString();
  }
}

/**
 * formatter — transform a context value (text/number/date) and store the result
 * in context.formatter.output so subsequent steps can reference it. Always
 * returns 'ok' — a failed parse returns the original value rather than halting.
 */
function runFormatter(
  action: Extract<WorkflowAction, { type: 'formatter' }>,
  context: WorkflowContext,
): ActionStepResult {
  const { input, operation, find, replacement, regexPattern, regexFlags, format, toFixed, fallback, truncateLength, truncateSuffix, splitSeparator, splitIndex } = action.config;
  const resolved = resolveField(context as Record<string, unknown>, input);
  const strValue = String(resolved !== undefined && resolved !== null ? resolved : input);

  let output: unknown = strValue;
  switch (operation) {
    case 'uppercase': output = strValue.toUpperCase(); break;
    case 'lowercase': output = strValue.toLowerCase(); break;
    case 'capitalize': output = strValue.charAt(0).toUpperCase() + strValue.slice(1).toLowerCase(); break;
    case 'title_case': {
      output = strValue.replace(/\w\S*/g, (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
      break;
    }
    case 'trim': output = strValue.trim(); break;
    case 'replace': {
      const needle = find ?? '';
      if (!needle) { output = strValue; break; }
      const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      output = strValue.replace(new RegExp(escaped, 'g'), replacement ?? '');
      break;
    }
    case 'regex_extract': {
      if (!regexPattern) { output = ''; break; }
      // ReDoS mitigation: the pattern AND the input are both user/tenant
      // controlled, and JS RegExp has no execution timeout. Catastrophic
      // backtracking cost scales with input length, so cap the pattern length
      // and run the match against a bounded slice of the input — this turns any
      // pathological pattern into a small constant-time worst case instead of a
      // function-hanging DoS.
      if (regexPattern.length > 200) { output = ''; break; }
      try {
        const flags = (regexFlags ?? '').replace(/[^gimsuy]/g, '');
        const re = new RegExp(regexPattern, flags);
        const m = strValue.slice(0, 1000).match(re);
        output = m ? (m[1] ?? m[0]) : '';
      } catch { output = ''; }
      break;
    }
    case 'number_format': {
      const num = parseFloat(strValue);
      if (Number.isNaN(num)) { output = strValue; break; }
      output = toFixed !== undefined ? num.toFixed(toFixed) : num.toLocaleString();
      break;
    }
    case 'date_format': {
      const date = new Date(strValue);
      if (Number.isNaN(date.getTime())) { output = strValue; break; }
      output = format ? formatDateValue(date, format) : date.toLocaleDateString();
      break;
    }
    case 'extract_number': {
      const m = strValue.match(/-?\d+(?:\.\d+)?/);
      output = m ? m[0] : '';
      break;
    }
    case 'extract_email': {
      const m = strValue.match(/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/);
      output = m ? m[0] : '';
      break;
    }
    case 'extract_phone': {
      const m = strValue.match(/[+]?[(]?\d{3}[)]?[-\s.]?\d{3}[-\s.]\d{4,6}/);
      output = m ? m[0] : '';
      break;
    }
    case 'extract_url': {
      const m = strValue.match(/https?:\/\/[^\s"'<>]+/);
      output = m ? m[0] : '';
      break;
    }
    case 'default_value': {
      output = strValue.trim() !== '' ? strValue : (fallback ?? '');
      break;
    }
    case 'truncate': {
      const maxLen = truncateLength ?? 100;
      if (strValue.length <= maxLen) { output = strValue; break; }
      const suffix = truncateSuffix ?? '…';
      output = strValue.slice(0, Math.max(0, maxLen - suffix.length)) + suffix;
      break;
    }
    case 'length': {
      output = String(strValue.length);
      break;
    }
    case 'count_words': {
      output = String(strValue.trim() === '' ? 0 : strValue.trim().split(/\s+/).length);
      break;
    }
    case 'split': {
      const sep = splitSeparator ?? ',';
      const idx = (splitIndex ?? 1) - 1; // 1-based in config, 0-based internally
      const parts = strValue.split(sep);
      output = parts[idx]?.trim() ?? '';
      break;
    }
    case 'url_encode': {
      output = encodeURIComponent(strValue);
      break;
    }
    case 'url_decode': {
      try { output = decodeURIComponent(strValue); } catch { output = strValue; }
      break;
    }
    case 'remove_html': {
      output = strValue.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').trim();
      break;
    }
    case 'reverse': {
      output = strValue.split('').reverse().join('');
      break;
    }
    default: output = strValue;
  }

  // Stash result in context so later steps can read 'formatter.output'.
  (context as Record<string, unknown>).formatter = { output, input, operation };

  return { status: 'ok', detail: { input, operation, output, inputResolved: resolved } };
}

/**
 * update_lead — write a whitelisted field back to the Contact row referenced in
 * context.lead.id. The allowed field names come from UPDATE_LEAD_FIELDS; the
 * executor rejects anything not in that list so a tampered definition can't touch
 * arbitrary columns.
 *
 * - score_label: sets scoreLabel (must be hot/warm/cold) + scoringStatus='scored'.
 * - follow_up_in_days: sets followUpAt to now + N days (value is a positive integer).
 * - tag_add: appends value to the tags array (idempotent — no-op if already there).
 * - tag_remove: removes value from the tags array.
 */
async function runUpdateLead(
  action: Extract<WorkflowAction, { type: 'update_lead' }>,
  context: WorkflowContext,
  spaceId: string,
): Promise<ActionStepResult> {
  const { field, value: rawValue } = action.config;
  const resolvedValue = resolveTokens(rawValue, context);

  const contactId = context.lead?.id as string | undefined;
  if (!contactId) {
    return { status: 'failed', detail: { error: 'No contact id in workflow context — cannot update lead.', field } };
  }

  if (!(UPDATE_LEAD_FIELDS as readonly string[]).includes(field)) {
    return { status: 'failed', detail: { error: `Unknown update_lead field: ${field}` } };
  }

  const now = new Date().toISOString();

  if (field === 'score_label') {
    const allowed = ['hot', 'warm', 'cold'];
    if (!allowed.includes(resolvedValue)) {
      return { status: 'failed', detail: { error: `score_label must be hot/warm/cold, got: ${resolvedValue}`, field } };
    }
    const { error } = await tenantTable(supabase, 'Contact', { spaceId })
      .update({ scoreLabel: resolvedValue, scoringStatus: 'scored', updatedAt: now })
      .eq('id', contactId);
    if (error) return { status: 'failed', detail: { error: error.message, field } };
    return { status: 'ok', detail: { field, value: resolvedValue, contactId } };
  }

  if (field === 'follow_up_in_days') {
    const days = parseInt(resolvedValue, 10);
    if (!Number.isFinite(days) || days < 0) {
      return { status: 'failed', detail: { error: `follow_up_in_days must be a non-negative integer, got: ${resolvedValue}` } };
    }
    const followUpAt = new Date(Date.now() + days * 86_400_000).toISOString();
    const { error } = await tenantTable(supabase, 'Contact', { spaceId })
      .update({ followUpAt, updatedAt: now })
      .eq('id', contactId);
    if (error) return { status: 'failed', detail: { error: error.message, field } };
    return { status: 'ok', detail: { field, days, followUpAt, contactId } };
  }

  if (field === 'tag_add' || field === 'tag_remove') {
    const tag = resolvedValue.trim();
    if (!tag) return { status: 'failed', detail: { error: 'Tag value must not be empty', field } };

    const { data: row, error: fetchErr } = await tenantTable(supabase, 'Contact', { spaceId })
      .select('tags')
      .eq('id', contactId)
      .single();
    if (fetchErr) return { status: 'failed', detail: { error: fetchErr.message, field } };

    const currentTags: string[] = Array.isArray((row as { tags?: string[] } | null)?.tags)
      ? ((row as { tags: string[] }).tags)
      : [];

    const nextTags =
      field === 'tag_add'
        ? currentTags.includes(tag) ? currentTags : [...currentTags, tag]
        : currentTags.filter((t) => t !== tag);

    const { error: updateErr } = await tenantTable(supabase, 'Contact', { spaceId })
      .update({ tags: nextTags, updatedAt: now })
      .eq('id', contactId);
    if (updateErr) return { status: 'failed', detail: { error: updateErr.message, field } };
    return { status: 'ok', detail: { field, tag, contactId, tags: nextTags } };
  }

  return { status: 'failed', detail: { error: `Unhandled field: ${field}` } };
}

/**
 * notify_agent — send a push notification to the realtor's subscribed device(s).
 * Always allowed regardless of autonomy (it notifies the human, never the lead).
 * Non-blocking: if push isn't configured or there are no subscriptions, returns
 * 'ok' with a note rather than failing the workflow run.
 */
async function runNotifyAgent(
  action: Extract<WorkflowAction, { type: 'notify_agent' }>,
  context: WorkflowContext,
  spaceId: string,
): Promise<ActionStepResult> {
  const title = resolveTokens(action.config.title, context);
  const body = action.config.body ? resolveTokens(action.config.body, context) : '';
  // Durable in-app record beside the ephemeral push, so the workflow's
  // "notify me" lands in the dashboard bell even if no device is subscribed.
  const [recorded, sent] = await Promise.all([
    createAppNotification({ spaceId, type: 'automation', title, body, spacePath: '/automations' }),
    sendPushToSpace(spaceId, { title, body }),
  ]);
  return {
    status: 'ok',
    detail: {
      title,
      body,
      sent,
      recorded,
      note: sent === 0 ? 'No subscribed devices or push not configured.' : undefined,
    },
  };
}

/**
 * webhook_post — POST JSON to an external HTTPS URL. The body and URL are
 * interpolated ({{token}} replaced). SSRF is guarded by assertPublicHttpTarget
 * (normalizes every IP encoding, resolves DNS names, blocks private/loopback/
 * link-local/ULA/reserved ranges) PLUS redirect: 'manual' so a 3xx can't hop
 * into an internal host. Response body is read up to 10 KB for audit.
 */
async function runWebhookPost(
  action: Extract<WorkflowAction, { type: 'webhook_post' }>,
  context: WorkflowContext,
): Promise<ActionStepResult> {
  const { url: rawUrl, bodyJson, headersJson } = action.config;
  const url = resolveTokens(rawUrl, context);
  const targetCheck = await assertPublicHttpTarget(url);
  if (!targetCheck.ok) {
    return { status: 'failed', detail: { error: `Webhook target rejected: ${targetCheck.reason}`, url } };
  }

  let body: string | undefined;
  if (bodyJson) {
    body = resolveTokens(bodyJson, context);
    try { JSON.parse(body); } catch {
      return { status: 'failed', detail: { error: 'Webhook body is not valid JSON.', body } };
    }
  }

  let headers: Record<string, string> = { 'Content-Type': 'application/json', 'User-Agent': 'chippi-workflows/1.0' };
  if (headersJson) {
    try {
      const parsed = JSON.parse(headersJson) as Record<string, unknown>;
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string') headers[k] = v;
      }
    } catch {
      return { status: 'failed', detail: { error: 'Headers JSON is invalid.', headersJson } };
    }
  }

  type FetchOutcome = { ok: boolean; status: number; text: string } | { networkError: string };
  const isFetchTransient = (r: FetchOutcome) =>
    'networkError' in r || (!('networkError' in r) && r.status >= 500);

  const outcome = await withRetry<FetchOutcome>(
    async () => {
      try {
        // `dispatcher` is an undici RequestInit extension not present in
        // lib.dom's RequestInit — carry it through a widened type.
        const fetchInit: RequestInit & { dispatcher?: unknown } = {
          method: 'POST',
          headers,
          body: body ?? '{}',
          signal: AbortSignal.timeout(10_000),
          // Do NOT follow redirects: assertPublicHttpTarget only vetted the
          // initial host, so a 3xx into 169.254.169.254 / an internal service
          // would bypass the SSRF guard. A redirect is surfaced as a non-2xx.
          redirect: 'manual',
          // Re-validate the resolved IP at connect time to close the DNS-
          // rebinding TOCTOU the pre-flight check can't. Strictly additive —
          // undefined when undici is unavailable, leaving pre-flight in force.
          dispatcher: getSafeDispatcher(),
        };
        const res = await fetch(url, fetchInit);
        const text = await res.text().then((t) => t.slice(0, 10_000));
        return { ok: res.ok, status: res.status, text };
      } catch (err) {
        return { networkError: err instanceof Error ? err.message : String(err) };
      }
    },
    isFetchTransient,
    3,
    1000,
  );

  if ('networkError' in outcome) {
    return { status: 'failed', detail: { url, error: outcome.networkError } };
  }
  return {
    status: outcome.ok ? 'ok' : 'failed',
    detail: {
      url,
      statusCode: outcome.status,
      ok: outcome.ok,
      responseSnippet: outcome.text.slice(0, 500),
      ...(outcome.ok ? {} : { error: `HTTP ${outcome.status}` }),
    },
  };
}

/**
 * iterate: loop over an array and run an AI instruction for each item.
 * Equivalent to Zapier's "Looping by Zapier". Resolves the source to an array
 * (via dot-path in context or JSON parse), calls runAutonomousInstruction for
 * each element up to `limit`, and stashes results in context[outputField].
 */
async function runIterate(
  action: Extract<WorkflowAction, { type: 'iterate' }>,
  context: WorkflowContext,
  spaceId: string,
): Promise<ActionStepResult> {
  const { source, instruction, limit = 10, outputField = 'iterate' } = action.config;

  // Resolve source: try dot-path first, then JSON parse of a resolved token.
  const resolvedSource = resolveTokens(source, context);
  let items: unknown[] = [];
  const fieldVal = resolveField(context, resolvedSource);
  if (Array.isArray(fieldVal)) {
    items = fieldVal;
  } else {
    try {
      const parsed = JSON.parse(resolvedSource);
      if (Array.isArray(parsed)) items = parsed;
      else if (parsed != null) items = [parsed];
    } catch {
      if (fieldVal != null) items = [fieldVal];
    }
  }

  if (items.length === 0) {
    return { status: 'ok', detail: { source: resolvedSource, processed: 0, total: 0, results: [] } };
  }

  const capped = items.slice(0, limit);
  const summaries: string[] = [];
  let failedCount = 0;

  for (let itemIdx = 0; itemIdx < capped.length; itemIdx++) {
    const item = capped[itemIdx];
    const itemStr = typeof item === 'object' ? JSON.stringify(item) : String(item ?? '');
    // Expose {{item}}, {{item.index}} (1-based), {{item.count}} (total items).
    const itemCtx = { ...context, item, 'item.index': itemIdx + 1, 'item.count': capped.length };
    const itemInstruction = resolveTokens(instruction, itemCtx).replace(/\{\{item\}\}/g, itemStr);
    try {
      const result = await runAutonomousInstruction({ spaceId, instruction: itemInstruction });
      summaries.push(result.summary ?? '');
      if (!result.ok) failedCount++;
    } catch (err) {
      summaries.push('');
      failedCount++;
      logger.error('[workflows.iterate] item failed', { spaceId }, err);
    }
  }

  // Stash results into context so subsequent steps can reference them.
  (context as Record<string, unknown>)[outputField] = summaries;

  const allFailed = failedCount === capped.length && capped.length > 0;
  return {
    status: allFailed ? 'failed' : 'ok',
    detail: {
      source: resolvedSource,
      processed: capped.length,
      total: items.length,
      capped: items.length > limit,
      failed: failedCount,
      results: summaries.slice(0, 5).map((s) => ({ responseSnippet: s.slice(0, 200) })),
    },
  };
}

/**
 * branch — evaluate up to 4 conditional paths in order and run the first
 * matching path's sub-actions. Each path is a single AND condition against
 * the workflow context. If no path matches and defaultActions are configured,
 * those run instead. Never throws.
 */
async function runBranch(
  action: Extract<WorkflowAction, { type: 'branch' }>,
  context: WorkflowContext,
  opts: ExecuteActionOptions,
): Promise<ActionStepResult> {
  const { paths, defaultActions } = action.config;

  for (const path of paths) {
    const matched = evaluateConditions(
      { op: 'and', rules: [{ field: path.field, operator: path.operator, value: path.value }] },
      context as Record<string, unknown>,
    );
    if (matched) {
      const results: ActionStepResult[] = [];
      for (const subAction of path.actions as WorkflowAction[]) {
        const r = await executeAction(subAction, context, opts);
        results.push(r);
        if (r.stop) break;
      }
      const anyFailed = results.some((r) => r.status === 'failed');
      return {
        status: anyFailed ? 'failed' : 'ok',
        detail: {
          pathTaken: path.label ?? path.field,
          stepsRun: results.length,
          results: results.map((r) => ({ status: r.status })),
        },
      };
    }
  }

  // No path matched — run default actions if present.
  if (defaultActions && defaultActions.length > 0) {
    const results: ActionStepResult[] = [];
    for (const subAction of defaultActions as WorkflowAction[]) {
      const r = await executeAction(subAction, context, opts);
      results.push(r);
      if (r.stop) break;
    }
    return {
      status: results.some((r) => r.status === 'failed') ? 'failed' : 'ok',
      detail: { pathTaken: 'default', stepsRun: results.length },
    };
  }

  return { status: 'ok', detail: { pathTaken: null, reason: 'No path conditions matched' } };
}

/**
 * run_workflow — invoke another workflow by ID as a sub-step (Zapier-style "Sub-Zap").
 * Scoped to the same spaceId for security. Max nesting depth = 3 to prevent
 * infinite loops (A calls B calls A). Uses a dynamic import to avoid a circular
 * dependency with executor.ts (which imports this file).
 */
async function runSubWorkflow(
  action: Extract<WorkflowAction, { type: 'run_workflow' }>,
  context: WorkflowContext,
  opts: ExecuteActionOptions,
): Promise<ActionStepResult> {
  const { workflowId } = action.config;

  // Depth guard — stored as a private key on context to thread through nested calls.
  const depth = ((context as Record<string, unknown>)._subWorkflowDepth as number) ?? 0;
  if (depth >= 3) {
    return { status: 'failed', detail: { error: 'Max sub-workflow nesting depth (3) exceeded', workflowId } };
  }

  // Load the target workflow — must belong to the same space.
  const { data: targetWf, error: wfErr } = await supabase
    .from('Workflow')
    .select('id, spaceId, trigger, conditions, actions, autonomy')
    .eq('id', workflowId)
    .eq('spaceId', opts.spaceId)
    .eq('enabled', true)
    .single();

  if (wfErr || !targetWf) {
    return {
      status: 'failed',
      detail: { error: wfErr?.message ?? 'Target workflow not found or disabled', workflowId },
    };
  }

  // Dynamic import breaks the circular dependency at module-load time while
  // still allowing the call at runtime (after all modules are fully loaded).
  const { runWorkflow } = await import('./executor');
  const subContext: WorkflowContext = { ...context, _subWorkflowDepth: depth + 1 };

  const result = await runWorkflow({
    workflow: targetWf as Parameters<typeof runWorkflow>[0]['workflow'],
    context: subContext,
    triggerEvent: { type: 'sub_workflow', callerRunId: opts.runId, workflowId },
  });

  return {
    status: result.status === 'failed' ? 'failed' : 'ok',
    detail: { workflowId, runId: result.runId, status: result.status },
  };
}

/**
 * lookup_table — map an input value to an output via a hardcoded key→value table.
 * Equivalent to Zapier's "Lookup Table" built-in app. Pure, no external calls.
 * The result is stored in context.lookup.output for subsequent steps to reference.
 */
function runLookupTable(
  action: Extract<WorkflowAction, { type: 'lookup_table' }>,
  context: WorkflowContext,
): ActionStepResult {
  const { input, entries, fallback } = action.config;
  const resolvedInput = resolveTokens(input, context);

  // Case-insensitive key match.
  const match = entries.find((e) => e.key.trim().toLowerCase() === resolvedInput.trim().toLowerCase());
  const output = match ? match.value : (fallback ?? resolvedInput);

  // Stash in context so later steps can read '{{lookup.output}}'.
  (context as Record<string, unknown>).lookup = { output, input: resolvedInput, matched: !!match };

  return {
    status: 'ok',
    detail: { input: resolvedInput, matched: !!match, output, matchedKey: match?.key ?? null },
  };
}

/**
 * set_variable — write a named variable into the run context under {{vars.name}}.
 * Equivalent to Zapier's Storage set action. Tokens in `value` are resolved first.
 */
function runSetVariable(
  action: Extract<WorkflowAction, { type: 'set_variable' }>,
  context: WorkflowContext,
): ActionStepResult {
  const { name, value } = action.config;
  const resolvedValue = resolveTokens(value, context);
  const ctx = context as Record<string, unknown>;
  if (!ctx.vars || typeof ctx.vars !== 'object') ctx.vars = {};
  (ctx.vars as Record<string, string>)[name] = resolvedValue;
  return { status: 'ok', detail: { name, value: resolvedValue } };
}

/**
 * get_variable — read a named variable from context; falls back to defaultValue.
 * The retrieved value is available as {{vars.name}} in subsequent steps.
 */
function runGetVariable(
  action: Extract<WorkflowAction, { type: 'get_variable' }>,
  context: WorkflowContext,
): ActionStepResult {
  const { name, defaultValue } = action.config;
  const ctx = context as Record<string, unknown>;
  const vars = ctx.vars && typeof ctx.vars === 'object' ? (ctx.vars as Record<string, string>) : {};
  const found = Object.prototype.hasOwnProperty.call(vars, name);
  const value = found ? vars[name] : (defaultValue ?? '');
  if (!ctx.vars || typeof ctx.vars !== 'object') ctx.vars = {};
  (ctx.vars as Record<string, string>)[name] = String(value);
  return { status: 'ok', detail: { name, value, found } };
}

/**
 * Execute one workflow action and return its step result. Never throws — any
 * unexpected error is caught and surfaced as `{ status: 'failed' }`.
 */
export async function executeAction(
  action: WorkflowAction,
  context: WorkflowContext,
  opts: ExecuteActionOptions,
): Promise<ActionStepResult> {
  if (action.enabled === false) {
    return { status: 'skipped', detail: { reason: 'step disabled', type: action.type } };
  }
  try {
    switch (action.type) {
      case 'draft_message':
        return await runDraftMessage(action, context, opts.spaceId);
      case 'run_chippi':
        return await runChippi(action, context, opts.spaceId);
      case 'create_task':
        return await runCreateTask(action, context, opts.spaceId);
      case 'schedule_message':
        return await runScheduleMessage(action, context, opts);
      case 'call_integration':
        return await runCallIntegration(action, opts.spaceId, opts.autonomy);
      case 'delay':
        return runDelay(action);
      case 'filter':
        return runFilter(action, context);
      case 'formatter':
        return runFormatter(action, context);
      case 'webhook_post':
        return await runWebhookPost(action, context);
      case 'update_lead':
        return await runUpdateLead(action, context, opts.spaceId);
      case 'notify_agent':
        return await runNotifyAgent(action, context, opts.spaceId);
      case 'iterate':
        return await runIterate(action, context, opts.spaceId);
      case 'branch':
        return await runBranch(action, context, opts);
      case 'run_workflow':
        return await runSubWorkflow(action, context, opts);
      case 'lookup_table':
        return runLookupTable(action, context);
      case 'set_variable':
        return runSetVariable(action, context);
      case 'get_variable':
        return runGetVariable(action, context);
      default: {
        // Exhaustiveness guard — an unknown action type fails closed.
        const _never: never = action;
        return { status: 'failed', detail: { error: 'unknown action type', action: _never } };
      }
    }
  } catch (err) {
    logger.error(
      '[workflows.actions] action threw',
      { spaceId: opts.spaceId, actionType: (action as WorkflowAction).type },
      err,
    );
    return {
      status: 'failed',
      detail: { error: err instanceof Error ? err.message : String(err) },
    };
  }
}
