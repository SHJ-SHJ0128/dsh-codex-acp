import type { BinaryProbeResult, BinarySource } from '../runtime/binary-probe.js';
import { redactForDiagnostics } from '../runtime/redact.js';
import type { CodexAcpDiagnostics } from '../session/adapter.js';

export interface ParsedQuotaMeter {
  meterId: string;
  label: string;
  window?: string;
  windowLabel?: string;
  usedPercent?: number;
  remainingPercent?: number;
  used?: number;
  limit?: number;
  remaining?: number;
  unit?: string;
  resetsAt?: string;
  status?: string;
}

export interface ParsedQuotaPool {
  poolId: string;
  label: string;
  state?: string;
  meters: ParsedQuotaMeter[];
}

export interface ParsedQuotaSummary {
  available: boolean;
  parsed: boolean;
  pools: ParsedQuotaPool[];
  reason?: string;
  rawSummary?: string;
  updatedAt?: number;
}

export interface SanitizedBinaryInfo {
  source: BinarySource | 'unknown';
  sourceLabel: string;
  realPath: string;
  version: string | null;
}

export interface CodexAcpStatusSnapshot {
  generatedAt: number;
  connected: boolean;
  acpPid?: number;
  agentInfo?: { name?: string; version?: string };
  promptCapabilities?: { image?: boolean; embeddedContext?: boolean };
  codex?: SanitizedBinaryInfo;
  codexAcp?: SanitizedBinaryInfo;
  quota: ParsedQuotaSummary;
  activeSessions: number;
  sessions: Array<{
    dshSessionId: string;
    acpSessionIdRedacted: string;
    model: string;
    syncedMessageCount: number;
    broken: boolean;
    brokenReason?: string;
    inFlight: boolean;
  }>;
  recentPermissionDecisions: Array<{
    timestamp: number;
    toolName: string;
    toolKind: string;
    target?: string;
    decision: string;
    reason: string;
  }>;
  lastError?: string;
  hint?: string;
  diagnosticText: string;
}

const MAX_RAW_QUOTA_SUMMARY_CHARS = 400;

export function classifyBinarySourceLabel(source?: BinarySource): string {
  if (source === 'bundled') return '内置回退';
  if (source === 'custom') return '自定义';
  if (source === 'default' || source === 'path') return '系统';
  return '未知';
}

function sanitizeBinaryProbe(probe?: BinaryProbeResult): SanitizedBinaryInfo | undefined {
  if (!probe) return undefined;
  return {
    source: probe.source ?? 'unknown',
    sourceLabel: classifyBinarySourceLabel(probe.source),
    realPath: redactForDiagnostics(probe.realPath),
    version: probe.version,
  };
}

function formatWindowLabel(window?: string): string | undefined {
  if (!window) return undefined;
  if (window === 'PT5H') return '5 小时窗口';
  if (window === 'P7D') return '每周窗口';
  if (window === 'P1D') return '每日窗口';
  if (window === 'P1M') return '每月窗口';
  const hourMatch = /^PT(\d+)H$/i.exec(window);
  if (hourMatch) return `${hourMatch[1]} 小时窗口`;
  const dayMatch = /^P(\d+)D$/i.exec(window);
  if (dayMatch) return `${dayMatch[1]} 天窗口`;
  return window;
}

function toFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function safeRawSummary(data: unknown): string | undefined {
  if (data === undefined || data === null) return undefined;
  try {
    const serialized = JSON.stringify(data);
    if (!serialized) return undefined;
    const redacted = redactForDiagnostics(serialized);
    return redacted.length > MAX_RAW_QUOTA_SUMMARY_CHARS
      ? `${redacted.slice(0, MAX_RAW_QUOTA_SUMMARY_CHARS)}...(truncated)`
      : redacted;
  } catch {
    return '[unserializable quota payload]';
  }
}

export function parseQuotaSummary(quota: {
  available: boolean;
  data?: unknown;
  reason?: string;
  updatedAt?: number;
}): ParsedQuotaSummary {
  const baseReason = quota.reason ? redactForDiagnostics(quota.reason) : undefined;
  if (!quota.available || quota.data === undefined || quota.data === null) {
    return {
      available: false,
      parsed: false,
      pools: [],
      ...(baseReason ? { reason: baseReason } : {}),
      ...(quota.updatedAt !== undefined ? { updatedAt: quota.updatedAt } : {}),
    };
  }

  const root = quota.data;
  if (typeof root !== 'object' || Array.isArray(root)) {
    return {
      available: true,
      parsed: false,
      pools: [],
      reason: 'Quota payload is not a recognized object schema',
      rawSummary: safeRawSummary(root),
      ...(quota.updatedAt !== undefined ? { updatedAt: quota.updatedAt } : {}),
    };
  }

  const rawPools = (root as Record<string, unknown>).pools;
  if (!Array.isArray(rawPools)) {
    return {
      available: true,
      parsed: false,
      pools: [],
      ...(baseReason ? { reason: baseReason } : {}),
      rawSummary: safeRawSummary(root),
      ...(quota.updatedAt !== undefined ? { updatedAt: quota.updatedAt } : {}),
    };
  }

  const pools: ParsedQuotaPool[] = [];
  for (const rawPool of rawPools) {
    if (!rawPool || typeof rawPool !== 'object' || Array.isArray(rawPool)) continue;
    const p = rawPool as Record<string, unknown>;
    const poolId = typeof p.poolId === 'string' && p.poolId.trim() ? p.poolId.trim() : 'unknown';
    const label = typeof p.label === 'string' && p.label.trim() ? redactForDiagnostics(p.label.trim()) : poolId;
    const state = typeof p.state === 'string' ? p.state : undefined;
    const rawMeters = Array.isArray(p.meters) ? p.meters : [];
    const meters: ParsedQuotaMeter[] = [];

    for (const rawMeter of rawMeters) {
      if (!rawMeter || typeof rawMeter !== 'object' || Array.isArray(rawMeter)) continue;
      const m = rawMeter as Record<string, unknown>;
      const meterId = typeof m.meterId === 'string' && m.meterId.trim() ? m.meterId.trim() : 'unknown';
      const meterLabel = typeof m.label === 'string' && m.label.trim() ? redactForDiagnostics(m.label.trim()) : meterId;
      const window = typeof m.window === 'string' ? m.window : undefined;
      const usedPercent = toFiniteNumber(m.usedPercent);
      const used = toFiniteNumber(m.used);
      const limit = toFiniteNumber(m.limit);
      const remaining = toFiniteNumber(m.remaining);
      const remainingPercent =
        usedPercent !== undefined
          ? clampPercent(100 - usedPercent)
          : used !== undefined && limit !== undefined && limit > 0
            ? clampPercent(((limit - used) / limit) * 100)
            : undefined;
      const unit = typeof m.unit === 'string' ? m.unit : undefined;
      const resetsAt = typeof m.resetsAt === 'string' ? m.resetsAt : undefined;
      const status = typeof m.status === 'string' ? m.status : undefined;
      meters.push({
        meterId,
        label: meterLabel,
        ...(window ? { window, windowLabel: formatWindowLabel(window) } : {}),
        ...(usedPercent !== undefined ? { usedPercent: clampPercent(usedPercent) } : {}),
        ...(remainingPercent !== undefined ? { remainingPercent } : {}),
        ...(used !== undefined ? { used } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(remaining !== undefined ? { remaining } : {}),
        ...(unit ? { unit } : {}),
        ...(resetsAt ? { resetsAt } : {}),
        ...(status ? { status } : {}),
      });
    }

    pools.push({
      poolId,
      label,
      ...(state ? { state } : {}),
      meters,
    });
  }

  if (pools.length === 0 && rawPools.length > 0) {
    return {
      available: true,
      parsed: false,
      pools: [],
      reason: 'Quota pools could not be parsed',
      rawSummary: safeRawSummary(root),
      ...(quota.updatedAt !== undefined ? { updatedAt: quota.updatedAt } : {}),
    };
  }

  return {
    available: true,
    parsed: true,
    pools,
    ...(quota.updatedAt !== undefined ? { updatedAt: quota.updatedAt } : {}),
  };
}

export function friendlyErrorHint(message?: string): string | undefined {
  if (!message) return undefined;
  const text = message.toLowerCase();
  if (text.includes('auth') || text.includes('login') || text.includes('unauthenticated') || /\b401\b/.test(text)) {
    return '尚未完成 Codex CLI 登录授权。请先在终端执行 `codex login`，然后点击「刷新配额」或运行 `/codex refresh`。';
  }
  if (text.includes('below minimum required') || text.includes('unable to parse codex cli version')) {
    return '当前 Codex CLI 版本过低。请先升级（例如 `npm install -g @openai/codex@latest`），再点击「重连」。';
  }
  if (text.includes('does not exist') || text.includes('not found in path') || text.includes('enoent')) {
    return '未找到可执行文件。请检查插件设置中的 `codexPath` / `codexAcpPath`，或先安装 `@openai/codex` 后重连。';
  }
  if (text.includes('timed out') || text.includes('timeout')) {
    return '探测或连接超时。请先在终端运行 `codex --version` 确认响应正常，再点击「重连」。';
  }
  if (text.includes('broken')) {
    return '当前 ACP 会话已处于异常中断状态（broken），插件拒绝静默自动恢复。请点击「重置会话」或运行 `/codex reset` 后重试。';
  }
  if (text.includes('in-flight') || text.includes('in flight') || text.includes('concurrent')) {
    return '当前有正在执行的回合。请先点击停止等待回合结束，再执行重置或重连。';
  }
  return undefined;
}

export function buildStatusSnapshot(diag: CodexAcpDiagnostics): CodexAcpStatusSnapshot {
  const quota = parseQuotaSummary(diag.quota);
  const lastError = diag.lastError ? redactForDiagnostics(diag.lastError) : undefined;
  const brokenSession = diag.sessions.find((s) => s.broken);
  const hint =
    friendlyErrorHint(lastError) ??
    friendlyErrorHint(quota.reason) ??
    (brokenSession ? friendlyErrorHint(brokenSession.brokenReason ?? 'broken') : undefined);

  const sessions = diag.sessions.map((s) => ({
    dshSessionId: s.dshSessionId,
    acpSessionIdRedacted: s.acpSessionIdRedacted,
    model: s.model,
    syncedMessageCount: s.syncedMessageCount,
    broken: s.broken,
    ...(s.brokenReason ? { brokenReason: redactForDiagnostics(s.brokenReason) } : {}),
    inFlight: s.inFlight,
  }));

  const recentPermissionDecisions = diag.recentPermissionDecisions.map((d) => ({
    timestamp: d.timestamp,
    toolName: d.toolName,
    toolKind: d.toolKind,
    ...(d.target ? { target: redactForDiagnostics(d.target) } : {}),
    decision: d.decision,
    reason: redactForDiagnostics(d.reason),
  }));

  const codex = sanitizeBinaryProbe(diag.codexProbe);
  const codexAcp = sanitizeBinaryProbe(diag.codexAcpProbe);

  const reportPayload = {
    generatedAt: new Date().toISOString(),
    connected: diag.connected,
    agentInfo: diag.agentInfo,
    promptCapabilities: diag.promptCapabilities,
    codex,
    codexAcp,
    quota: {
      available: quota.available,
      parsed: quota.parsed,
      pools: quota.pools,
      ...(quota.reason ? { reason: quota.reason } : {}),
      ...(quota.rawSummary ? { rawSummary: quota.rawSummary } : {}),
    },
    activeSessions: diag.activeSessions,
    sessions: sessions.map((s) => ({
      acpSessionIdRedacted: s.acpSessionIdRedacted,
      model: s.model,
      syncedMessageCount: s.syncedMessageCount,
      broken: s.broken,
      ...(s.brokenReason ? { brokenReason: s.brokenReason } : {}),
      inFlight: s.inFlight,
    })),
    recentPermissionDecisions,
    ...(lastError ? { lastError } : {}),
  };

  return {
    generatedAt: Date.now(),
    connected: diag.connected,
    ...(diag.acpPid !== undefined ? { acpPid: diag.acpPid } : {}),
    ...(diag.agentInfo ? { agentInfo: diag.agentInfo } : {}),
    ...(diag.promptCapabilities ? { promptCapabilities: diag.promptCapabilities } : {}),
    ...(codex ? { codex } : {}),
    ...(codexAcp ? { codexAcp } : {}),
    quota,
    activeSessions: diag.activeSessions,
    sessions,
    recentPermissionDecisions,
    ...(lastError ? { lastError } : {}),
    ...(hint ? { hint } : {}),
    diagnosticText: JSON.stringify(reportPayload, null, 2),
  };
}

export function formatResetTime(iso?: string): string | undefined {
  if (!iso) return undefined;
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  try {
    return date.toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return date.toISOString();
  }
}

export function formatStatusMarkdown(snapshot: CodexAcpStatusSnapshot): string {
  const lines: string[] = [];
  lines.push(`### Codex ACP 状态：${snapshot.connected ? '已连接' : '未连接'}`);

  if (snapshot.lastError) {
    lines.push(`- **最近错误**：${snapshot.lastError}`);
  }
  if (snapshot.hint) {
    lines.push(`- **建议操作**：${snapshot.hint}`);
  }

  if (snapshot.codex) {
    lines.push(`- **codex**（${snapshot.codex.sourceLabel}）：v${snapshot.codex.version ?? '未知'} \`${snapshot.codex.realPath}\``);
  }
  if (snapshot.codexAcp) {
    lines.push(`- **codex-acp**（${snapshot.codexAcp.sourceLabel}）：v${snapshot.codexAcp.version ?? '未知'} \`${snapshot.codexAcp.realPath}\``);
  }
  if (snapshot.promptCapabilities) {
    lines.push(`- **多模态能力**：image=${snapshot.promptCapabilities.image === true ? '开启' : '关闭'}`);
  }

  lines.push('');
  lines.push('#### 配额余量');
  if (!snapshot.quota.available) {
    lines.push(`- 暂不可用：${snapshot.quota.reason ?? '尚未查询'}`);
  } else if (snapshot.quota.parsed && snapshot.quota.pools.length > 0) {
    for (const pool of snapshot.quota.pools) {
      const stateText = pool.state ? `（${pool.state}）` : '';
      lines.push(`- **${pool.label}**${stateText}`);
      for (const meter of pool.meters) {
        const parts: string[] = [];
        if (meter.remainingPercent !== undefined) parts.push(`剩余 **${meter.remainingPercent}%**`);
        if (meter.usedPercent !== undefined) parts.push(`已用 ${meter.usedPercent}%`);
        if (meter.remaining !== undefined) parts.push(`剩余 ${meter.remaining}${meter.unit ? ` ${meter.unit}` : ''}`);
        else if (meter.used !== undefined && meter.limit !== undefined) {
          parts.push(`${meter.used}/${meter.limit}${meter.unit ? ` ${meter.unit}` : ''}`);
        }
        if (meter.resetsAt) parts.push(`重置：${formatResetTime(meter.resetsAt)}`);
        if (meter.status) parts.push(`状态：${meter.status}`);
        lines.push(`  - ${meter.label}${meter.windowLabel ? ` (${meter.windowLabel})` : ''}：${parts.join(' · ') || '无数据'}`);
      }
    }
  } else {
    lines.push(`- 结构未识别，脱敏摘要：\`${snapshot.quota.rawSummary ?? '无'}\``);
  }

  if (snapshot.sessions.length > 0) {
    lines.push('');
    lines.push(`#### 活跃会话（${snapshot.sessions.length}）`);
    for (const s of snapshot.sessions) {
      const state = s.broken ? '异常(broken)' : s.inFlight ? '执行中' : '空闲';
      lines.push(`- \`${s.acpSessionIdRedacted}\` · ${s.model} · ${state}${s.brokenReason ? ` (${s.brokenReason})` : ''}`);
    }
  }

  if (snapshot.recentPermissionDecisions.length > 0) {
    lines.push('');
    lines.push('#### 最近审批记录（已脱敏）');
    for (const d of snapshot.recentPermissionDecisions.slice(-5)) {
      lines.push(`- ${d.toolName} (${d.decision})${d.target ? ` · \`${d.target}\`` : ''}`);
    }
  }

  lines.push('');
  lines.push('> 可用子命令：`/codex status` · `/codex quota` · `/codex refresh` · `/codex reconnect` · `/codex reset` · `/codex diag`');
  return lines.join('\n');
}
