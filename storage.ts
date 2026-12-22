/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { InventoryItem, Transaction, StageId, STAGES, INITIAL_PARTS, Part, BOMDefinition, BOMDefinitionV2, ProductionOrder, ModelBOMDefinition, ProductivityNorm, LaserNesting, ShiftConfig, MachineStatusConfig, PartTransformation, UserAccount, View, DeletedPOBackup, POSnapshot, HiddenInventoryItem, Chart35DaySummaryItem } from './types';
import { format, addMilliseconds, setHours, setMinutes, setSeconds, getHours, getMinutes, isBefore, isAfter, startOfDay, addDays } from 'date-fns';
import { supabase, isSupabaseConfigured } from './supabaseClient';

const STORAGE_KEYS = {
  INVENTORY: 'wip_inventory',
  TRANSACTIONS: 'wip_transactions',
  CHART_35D_SUMMARY: 'wip_chart_35d_summary',
  PARTS: 'wip_parts',
  BOM: 'wip_bom',
  BOM_V2: 'wip_bom_v2',
  LABEL_SETTINGS: 'wip_label_settings',
  PRODUCTION_ORDERS: 'wip_production_orders',
  MODEL_BOM: 'wip_model_bom',
  NORMS: 'wip_productivity_norms',
  LASER_NESTING: 'wip_laser_nesting',
  SHIFT_CONFIGS: 'wip_shift_configs',
  TRANSFORMATIONS: 'wip_transformations',
  GLAZING_CONFIGS: 'wip_glazing_configs',
  GLAZING_OUT_CONFIGS: 'wip_glazing_out_configs',
  QUICK_PRINT_PARTS: 'wip_quick_print_parts',
  GLAZING_PLAN_NORMS: 'wip_glazing_plan_norms',
  GLAZING_PLANS: 'wip_glazing_plans',
  PEOPLE_PER_DAY: 'wip_people_per_day',
  MANDAYS_PER_DAY: 'wip_mandays_per_day',
  EXPORT_WEEK_NAME: 'wip_export_week_name',
  HOURLY_PEOPLE_LASER: 'wip_hourly_people_laser',
  HOURLY_PEOPLE_PAINTING: 'wip_hourly_people_painting',
  HOURLY_PEOPLE_GLAZING: 'wip_hourly_people_glazing',
  HOURLY_PEOPLE_BENDING: 'wip_hourly_people_bending',
  HOURLY_PEOPLE_WELDING: 'wip_hourly_people_welding',
  BENDING_WELDING_HSQD: 'wip_bending_welding_hsqd',
  LASER_HSQD: 'wip_laser_hsqd',
  GLAZING_STAGE_HSQD: 'wip_glazing_stage_hsqd',
  PAINTING_HSQD: 'wip_painting_hsqd',
  STAGE_PLANNED_WORKERS: 'wip_stage_planned_workers',
  USERS: 'wip_users',
  ADMIN_ACTION_PASSWORD: 'wip_admin_action_password',
  DELETED_PO_BACKUPS: 'wip_deleted_po_backups',
  PO_SNAPSHOTS: 'wip_po_snapshots',
  DATA_RESET_VERSION: 'data_reset_version',
  HIDDEN_INVENTORY_PARTS: 'wip_hidden_inventory_parts',
  MACHINE_STATUSES: 'wip_machine_statuses',
  PO_TARGET_DEADLINES: 'wip_po_target_deadlines',
  PO_OVERFLOW_MODES: 'wip_po_overflow_modes',
};

// In-memory cache to eliminate redundant reads & preserve Free tier egress
const cache: Record<string, any> = {};
const effectivePartIdCache = new Map<string, string>();
const inFlightManualInboundKeys = new Set<string>();
const inFlightStageInKeys = new Set<string>();
const DUPLICATE_STAGE_IN_COOLDOWN_MS = 90 * 1000;

// Supabase sync state & listeners
let isSyncing = false;
let lastSyncTime: number | null = null;
let syncError: string | null = null;
let isRemoteHydrated = false; // CHẶN ĐẨY DỮ LIỆU CŨ: Tuyệt đối chỉ cho phép write-through sau khi đã PULL thành công từ Cloud
let lastIncrementalTxSyncMs: number | null = null;
let lastIncrementalConfigIso: string | null = null;
let lastIncrementalQrMs: number | null = null;
let todayTransactionsSynced = false;

export function setRemoteHydrated(val: boolean = true) {
  isRemoteHydrated = val;
}

export function normalizeMachineDisplay(name?: string): string {
  if (!name) return '';
  return String(name).replace(/\u00A0/g, ' ').trim().replace(/\s+/g, ' ');
}

export function normalizeMachineKey(name?: string): string {
  return normalizeMachineDisplay(name).normalize('NFC').toLowerCase();
}

export function formatHoursMinutes(totalSeconds: number): string {
  const sec = Math.max(0, Math.round(Number(totalSeconds) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return `${h}g ${String(m).padStart(2, '0')}p`;
}

export interface ResolvedMachineResult {
  effectiveKey: string;
  effectiveDisplay: string;
  originalDisplay: string;
  isBroken: boolean;
  isRedirected: boolean;
  isUnresolvedBroken: boolean;
  brokenReason?: string;
}

export function resolveEffectiveMachine(
  stageId: StageId,
  machineNameOrKey: string | undefined,
  machineStatuses: MachineStatusConfig[] = []
): ResolvedMachineResult {
  const originalDisplay = normalizeMachineDisplay(machineNameOrKey);
  const originalKey = normalizeMachineKey(machineNameOrKey);
  if (!originalKey) {
    return {
      effectiveKey: '',
      effectiveDisplay: '',
      originalDisplay: '',
      isBroken: false,
      isRedirected: false,
      isUnresolvedBroken: false
    };
  }

  const findStatus = (keyToFind: string): MachineStatusConfig | undefined => {
    const clean = normalizeMachineKey(keyToFind);
    return machineStatuses.find(
      ms => ms.stageId === stageId && (ms.machineKey === clean || normalizeMachineKey(ms.machineName) === clean)
    );
  };

  let curKey = originalKey;
  let curDisplay = originalDisplay;
  let firstBrokenReason: string | undefined;
  const visited = new Set<string>();

  for (let hop = 0; hop < 6; hop++) {
    if (visited.has(curKey)) {
      return {
        effectiveKey: originalKey,
        effectiveDisplay: originalDisplay,
        originalDisplay,
        isBroken: true,
        isRedirected: false,
        isUnresolvedBroken: true,
        brokenReason: firstBrokenReason || 'Vòng lặp máy thay thế'
      };
    }
    visited.add(curKey);

    const statusObj = findStatus(curKey);
    if (!statusObj || statusObj.status !== 'BROKEN') {
      return {
        effectiveKey: curKey,
        effectiveDisplay: normalizeMachineDisplay(statusObj?.machineName || curDisplay) || curKey,
        originalDisplay,
        isBroken: curKey !== originalKey,
        isRedirected: curKey !== originalKey,
        isUnresolvedBroken: false,
        brokenReason: firstBrokenReason
      };
    }

    if (!firstBrokenReason && statusObj.brokenReason) {
      firstBrokenReason = statusObj.brokenReason;
    }

    const repKey = normalizeMachineKey(statusObj.replacementMachineKey || statusObj.replacementMachineName);
    if (!repKey || repKey === curKey || visited.has(repKey)) {
      return {
        effectiveKey: curKey,
        effectiveDisplay: normalizeMachineDisplay(statusObj.machineName || curDisplay) || originalDisplay,
        originalDisplay,
        isBroken: true,
        isRedirected: false,
        isUnresolvedBroken: true,
        brokenReason: statusObj.brokenReason || firstBrokenReason
      };
    }

    const repObj = findStatus(repKey);
    curKey = repKey;
    curDisplay = normalizeMachineDisplay(repObj?.machineName || statusObj.replacementMachineName || statusObj.replacementMachineKey || repKey);
  }

  return {
    effectiveKey: originalKey,
    effectiveDisplay: originalDisplay,
    originalDisplay,
    isBroken: true,
    isRedirected: false,
    isUnresolvedBroken: true,
    brokenReason: firstBrokenReason
  };
}

export function expandParallelMachineNames(machineName?: string): string[] {
  const clean = normalizeMachineDisplay(machineName);
  if (!clean) return [];

  // Pattern 1: Common prefix + trailing parallel numbers, e.g. "Máy hàn Mig 1 và 2", "Máy hàn Mig 1, 2", "Máy hàn Mig 1 & 2"
  const trailingMatch = clean.match(/^(.*?\S)\s+(\d+(?:\s*(?:,|và|&|\+|\/)\s*(?:số\s*)?\d+)+)$/i);
  if (trailingMatch) {
    const prefix = trailingMatch[1].trim();
    const nums = trailingMatch[2]
      .split(/\s*(?:,|và|&|\+|\/)\s*/i)
      .map(s => s.replace(/^số\s*/i, '').trim())
      .filter(Boolean);
    if (prefix.length >= 2 && nums.length > 1) {
      const out: string[] = [];
      const seen = new Set<string>();
      nums.forEach(num => {
        const item = normalizeMachineDisplay(`${prefix} ${num}`);
        const k = normalizeMachineKey(item);
        if (k && !seen.has(k)) {
          seen.add(k);
          out.push(item);
        }
      });
      if (out.length > 0) return out;
    }
  }

  // Pattern 2: Multiple full machine names separated by ",", "và", "&", "+"
  const rawParts = clean
    .split(/\s*(?:,|\bvà\b|&|\+)\s*/i)
    .map(p => normalizeMachineDisplay(p))
    .filter(Boolean);
  if (rawParts.length > 1) {
    const out: string[] = [];
    const seen = new Set<string>();
    rawParts.forEach(part => {
      const k = normalizeMachineKey(part);
      if (k && !seen.has(k)) {
        seen.add(k);
        out.push(part);
      }
    });
    if (out.length > 1) return out;
  }

  // Pattern 3: Slash-separated distinct machine names like "Máy hàn 1 / Máy hàn 2"
  if (clean.includes('/')) {
    const slashParts = clean.split(/\s*\/\s*/).map(p => normalizeMachineDisplay(p)).filter(Boolean);
    if (
      slashParts.length > 1 &&
      slashParts.every(p => /\d/.test(p) || /^(máy|may|súng|sung|bàn|ban|lò|lo|chuyền|chuyen)/i.test(p))
    ) {
      const out: string[] = [];
      const seen = new Set<string>();
      slashParts.forEach(part => {
        const k = normalizeMachineKey(part);
        if (k && !seen.has(k)) {
          seen.add(k);
          out.push(part);
        }
      });
      if (out.length > 1) return out;
    }
  }

  return [clean];
}

export function calculateStageStepDuration(
  steps: ProductivityNorm[],
  quantityNeeded: number,
  stageId?: StageId,
  machineStatuses?: MachineStatusConfig[]
): {
  durationSec: number;
  machineKeys: string[];
  assignedMachines: string[];
  blocks: { machineKey: string; machineDisplay: string; timeSec: number }[];
  machineWorkloads: { machineKey: string; machineDisplay: string; timeSecPerUnit: number; isParallel?: boolean }[];
  hasOnlyParallelStations?: boolean;
  redirectedMachines: { from: string; to: string; reason?: string }[];
  unresolvedBrokenMachines: { name: string; reason?: string }[];
} {
  const qty = Math.max(0, Number(quantityNeeded) || 0);
  if (!steps || steps.length === 0) {
    return {
      durationSec: 0,
      machineKeys: [],
      assignedMachines: [],
      blocks: [],
      machineWorkloads: [],
      hasOnlyParallelStations: false,
      redirectedMachines: [],
      unresolvedBrokenMachines: []
    };
  }

  const ordered = [...steps].sort((a, b) => (a.stepOrder ?? 0) - (b.stepOrder ?? 0));
  const blocks: { machineKey: string; machineDisplay: string; timeSec: number }[] = [];
  const stations: { sig: string; rawSec: number; effectiveSec: number }[] = [];
  const machineWorkloadMap = new Map<string, { machineKey: string; machineDisplay: string; timeSecPerUnit: number; isParallel?: boolean }>();
  const redirectedMap = new Map<string, { from: string; to: string; reason?: string }>();
  const unresolvedMap = new Map<string, { name: string; reason?: string }>();

  const findExactStatus = (keyToFind: string): MachineStatusConfig | undefined => {
    if (!stageId || !machineStatuses || machineStatuses.length === 0 || !keyToFind) return undefined;
    return machineStatuses.find(
      ms => ms.stageId === stageId && (ms.machineKey === keyToFind || normalizeMachineKey(ms.machineName) === keyToFind)
    );
  };

  for (const step of ordered) {
    const sec = Math.max(0, Number(step.secondsPerUnit) || 0);
    if (sec <= 0) continue;

    const rawExpanded = expandParallelMachineNames(step.machineName);
    const rawNames = rawExpanded.length > 0 ? rawExpanded : [''];

    // Check if an explicit BROKEN status with replacement was configured on the combined raw name
    let resolvedList: ResolvedMachineResult[] = [];
    const combinedRawKey = normalizeMachineKey(step.machineName);
    const combinedStatus = rawNames.length > 1 ? findExactStatus(combinedRawKey) : undefined;
    if (combinedStatus && combinedStatus.status === 'BROKEN') {
      const combinedResolved = resolveEffectiveMachine(stageId!, step.machineName, machineStatuses);
      if (combinedResolved.isRedirected) {
        const repNames = expandParallelMachineNames(combinedResolved.effectiveDisplay);
        resolvedList = (repNames.length > 0 ? repNames : [combinedResolved.effectiveDisplay]).map(rn => ({
          effectiveKey: normalizeMachineKey(rn),
          effectiveDisplay: normalizeMachineDisplay(rn) || normalizeMachineKey(rn),
          originalDisplay: combinedResolved.originalDisplay,
          isBroken: true,
          isRedirected: true,
          isUnresolvedBroken: false,
          brokenReason: combinedResolved.brokenReason
        }));
      } else {
        resolvedList = [combinedResolved];
      }
    } else if (stageId && machineStatuses && machineStatuses.length > 0) {
      resolvedList = rawNames.map(rn => resolveEffectiveMachine(stageId, rn, machineStatuses));
    } else {
      resolvedList = rawNames.map(rn => {
        const disp = normalizeMachineDisplay(rn);
        const k = normalizeMachineKey(rn);
        return {
          effectiveKey: k,
          effectiveDisplay: disp || k,
          originalDisplay: disp,
          isBroken: false,
          isRedirected: false,
          isUnresolvedBroken: false
        };
      });
    }

    resolvedList.forEach(resolved => {
      if (resolved.isRedirected) {
        const rk = `${normalizeMachineKey(resolved.originalDisplay)}->${resolved.effectiveKey}`;
        if (!redirectedMap.has(rk)) {
          redirectedMap.set(rk, {
            from: resolved.originalDisplay,
            to: resolved.effectiveDisplay,
            reason: resolved.brokenReason
          });
        }
      }
      if (resolved.isUnresolvedBroken) {
        const uk = normalizeMachineKey(resolved.originalDisplay || resolved.effectiveDisplay);
        if (!unresolvedMap.has(uk)) {
          unresolvedMap.set(uk, {
            name: resolved.originalDisplay || resolved.effectiveDisplay,
            reason: resolved.brokenReason
          });
        }
      }
    });

    // Deduplicate machines within this step
    const uniqueResolved: ResolvedMachineResult[] = [];
    const seenKeys = new Set<string>();
    resolvedList.forEach(r => {
      if (!seenKeys.has(r.effectiveKey)) {
        seenKeys.add(r.effectiveKey);
        uniqueResolved.push(r);
      }
    });

    const workingUnique = uniqueResolved.filter(r => !r.isUnresolvedBroken);
    const activeMachines = workingUnique.length > 0 ? workingUnique : uniqueResolved;
    const machineCount = Math.max(1, activeMachines.length);
    const effectivePerMachineSec = sec / machineCount;

    const stationSig = activeMachines.map(r => r.effectiveKey).sort().join('|');
    const prevStation = stations[stations.length - 1];
    if (prevStation && prevStation.sig === stationSig) {
      prevStation.rawSec += sec;
      prevStation.effectiveSec += effectivePerMachineSec;
    } else {
      stations.push({ sig: stationSig, rawSec: sec, effectiveSec: effectivePerMachineSec });
    }

    activeMachines.forEach(m => {
      const mKey = m.effectiveKey;
      const mDisplay = m.effectiveDisplay || mKey;
      const prevBlock = blocks[blocks.length - 1];
      if (activeMachines.length === 1 && prevBlock && prevBlock.machineKey === mKey) {
        prevBlock.timeSec += effectivePerMachineSec;
      } else {
        blocks.push({ machineKey: mKey, machineDisplay: mDisplay, timeSec: effectivePerMachineSec });
      }
      if (mKey) {
        const prevW = machineWorkloadMap.get(mKey);
        if (prevW) {
          prevW.timeSecPerUnit += effectivePerMachineSec;
          if (activeMachines.length > 1) prevW.isParallel = true;
        } else {
          machineWorkloadMap.set(mKey, {
            machineKey: mKey,
            machineDisplay: mDisplay,
            timeSecPerUnit: effectivePerMachineSec,
            isParallel: activeMachines.length > 1
          });
        }
      }
    });
  }

  const machineWorkloads = Array.from(machineWorkloadMap.values());
  const machineKeys = machineWorkloads.map(w => w.machineKey);
  const assignedMachines = machineWorkloads.map(w => w.machineDisplay || w.machineKey);
  const hasOnlyParallelStations = stations.length === 1 && machineWorkloads.length > 1;

  if (stations.length === 0 || qty <= 0) {
    return {
      durationSec: 0,
      machineKeys,
      assignedMachines,
      blocks: qty <= 0 ? blocks : [],
      machineWorkloads: qty <= 0 ? machineWorkloads : [],
      hasOnlyParallelStations,
      redirectedMachines: Array.from(redirectedMap.values()),
      unresolvedBrokenMachines: Array.from(unresolvedMap.values())
    };
  }

  let durationSec = 0;
  const sumStepSec = stations.reduce((acc, st) => acc + st.rawSec, 0);
  if (qty <= 1) {
    durationSec = sumStepSec;
  } else {
    const maxStationEffective = Math.max(...stations.map(st => st.effectiveSec));
    const maxMachineEffective = machineWorkloads.length > 0
      ? Math.max(...machineWorkloads.map(w => w.timeSecPerUnit))
      : maxStationEffective;
    const bottleneckSec = Math.max(maxStationEffective, maxMachineEffective);
    durationSec = sumStepSec + (qty - 1) * bottleneckSec;
  }

  return {
    durationSec,
    machineKeys,
    assignedMachines,
    blocks,
    machineWorkloads,
    hasOnlyParallelStations,
    redirectedMachines: Array.from(redirectedMap.values()),
    unresolvedBrokenMachines: Array.from(unresolvedMap.values())
  };
}

const syncListeners = new Set<(status: { connected: boolean; syncing: boolean; lastSynced: number | null; error: string | null }) => void>();

function notifySyncChange() {
  const status = {
    connected: isSupabaseConfigured && !syncError,
    syncing: isSyncing,
    lastSynced: lastSyncTime,
    error: syncError
  };
  syncListeners.forEach(listener => {
    try { listener(status); } catch {}
  });
}

// Throttled quiet logger to eliminate spamming console and log queries
const lastLogMap = new Map<string, number>();
function quietWarn(key: string, message: string, err?: any) {
  const now = Date.now();
  const last = lastLogMap.get(key) || 0;
  if (now - last > 60000) {
    lastLogMap.set(key, now);
    if ((import.meta as any).env?.DEV) {
      console.warn(`[Supabase] ${message}`, err?.message || err || '');
    }
  }
}

// ---------------------------------------------------------
// Background Async Persistence Queues (Batch & Debounce)
// ---------------------------------------------------------
const pendingConfigSaves = new Map<string, any>();
let configSaveTimer: any = null;

function queueConfigPersist(key: string, value: any) {
  if (!isSupabaseConfigured) return;
  isRemoteHydrated = true;
  pendingConfigSaves.set(key, value);
  if (!configSaveTimer) {
    configSaveTimer = setTimeout(flushPendingConfigSaves, 700);
  }
}

async function flushPendingConfigSaves() {
  configSaveTimer = null;
  if (!isSupabaseConfigured || pendingConfigSaves.size === 0) return;
  const entries = Array.from(pendingConfigSaves.entries());
  pendingConfigSaves.clear();
  try {
    const rows = entries.map(([key, value]) => ({ key, value }));
    const { error } = await supabase.from('system_configs').upsert(rows, { onConflict: 'key' });
    if (error) throw error;
  } catch (err: any) {
    quietWarn('system_configs', 'Failed to persist system_configs:', err);
  }
}

function toBigIntOrNull(val: any): number | null {
  if (val === null || val === undefined || isNaN(Number(val))) return null;
  return Math.round(Number(val));
}

function toBigIntOrDefault(val: any, defaultVal: number = 0): number {
  if (val === null || val === undefined || isNaN(Number(val))) return Math.round(defaultVal);
  return Math.round(Number(val));
}

// ---------------------------------------------------------
// Realtime Disabled by User Request
// (Dữ liệu giữa các trạm chỉ đồng bộ khi bấm nút "Đồng bộ dữ liệu máy chủ")
// ---------------------------------------------------------
export function broadcastPOChanges(_orders: ProductionOrder[]) {
  // Realtime đã tắt theo yêu cầu: không tự động broadcast giữa các trạm
}

export function broadcastPODelete(_poId: string) {
  // Realtime đã tắt theo yêu cầu: không tự động broadcast giữa các trạm
}

// WRITE-THROUGH: Chỉ upsert các PO được chỉ định (tạo mới / cập nhật)
async function persistProductionOrdersToSupabase(orders: ProductionOrder[]) {
  if (!isSupabaseConfigured || !orders || orders.length === 0) return;
  isRemoteHydrated = true;
  try {
    const dbOrders = orders.map(po => ({
      id: po.id,
      master_po_id: po.masterPoId || null,
      part_id: po.partId,
      stage_id: po.stageId || null,
      target_quantity: toBigIntOrDefault(po.targetQuantity, 0),
      produced_quantity: toBigIntOrDefault(po.producedQuantity, 0),
      exported_quantity: toBigIntOrDefault(po.exportedQuantity, 0),
      status: po.status || 'PENDING',
      created_at: toBigIntOrDefault(po.createdAt, Date.now()),
      completed_at: toBigIntOrNull(po.completedAt),
      planned_start_time: toBigIntOrNull(po.plannedStartTime),
      lead_time: toBigIntOrNull(po.leadTime),
      expected_completion_time: toBigIntOrNull(po.expectedCompletionTime),
      note: po.note || null,
      is_odd_po: Boolean(po.isOddPO),
      excel_required_date: toBigIntOrNull(po.excelRequiredDate)
    }));

    // Broadcast immediately so all other open tabs / devices receive in < 50ms
    broadcastPOChanges(orders);

    // Parallel upsert in chunks of 150 to maximize network speed
    const chunks = [];
    for (let i = 0; i < dbOrders.length; i += 150) {
      chunks.push(dbOrders.slice(i, i + 150));
    }
    await Promise.all(
      chunks.map(chunk =>
        supabase.from('production_orders').upsert(chunk, { onConflict: 'id' }).then(({ error }) => {
          if (error) {
            console.error('[Supabase] persistProductionOrders chunk error:', error);
            throw error;
          }
        })
      )
    );
  } catch (err: any) {
    quietWarn('persistProductionOrders', 'persistProductionOrders error:', err);
  }
}

async function deletePOFromSupabase(id: string) {
  if (!isSupabaseConfigured) return;
  try {
    broadcastPODelete(id);
    await supabase.from('production_orders').delete().or(`id.eq.${id},master_po_id.eq.${id}`);
  } catch (err: any) {
    quietWarn('deletePO', 'deletePO error:', err);
  }
}

// WRITE-THROUGH: Gom nhóm và gom lô (Batch & Debounce) cập nhật tồn kho thay vì gọi từng request riêng rẽ
let pendingInventorySaves = new Map<string, InventoryItem>();
let inventorySaveTimer: any = null;

function queueSingleInventoryPersist(item: InventoryItem) {
  if (!isSupabaseConfigured || !item) return;
  isRemoteHydrated = true;
  const key = `${item.partId}_${item.stageId}_${item.location}_${item.originalPartId || ''}`;
  pendingInventorySaves.set(key, item);
  if (!inventorySaveTimer) {
    inventorySaveTimer = setTimeout(flushPendingInventorySaves, 400);
  }
}

async function flushPendingInventorySaves() {
  inventorySaveTimer = null;
  if (!isSupabaseConfigured || pendingInventorySaves.size === 0) return;
  const items = Array.from(pendingInventorySaves.values());
  pendingInventorySaves.clear();
  try {
    const dbRows = items.map(item => ({
      id: `${item.partId}_${item.stageId}_${item.location}_${item.originalPartId || ''}`,
      part_id: item.partId,
      original_part_id: item.originalPartId || '',
      stage_id: item.stageId,
      location: item.location,
      quantity: Math.round(Number(item.quantity || 0) * 10000) / 10000,
      updated_at: new Date(item.lastUpdated || Date.now()).toISOString()
    }));
    for (let i = 0; i < dbRows.length; i += 150) {
      const chunk = dbRows.slice(i, i + 150);
      const { error } = await supabase.from('wip_inventory').upsert(chunk, { onConflict: 'id' });
      if (error) throw error;
    }
  } catch (err: any) {
    quietWarn('flushPendingInventorySaves', 'flushPendingInventorySaves error:', err);
  }
}

async function persistSingleInventoryItemToSupabase(item: InventoryItem) {
  queueSingleInventoryPersist(item);
}

// Dùng cho trường hợp người dùng bấm nút thủ công "Đẩy dữ liệu lên Supabase"
async function persistInventoryToSupabase(inventory: InventoryItem[]) {
  if (!isSupabaseConfigured || !inventory) return;
  isRemoteHydrated = true;
  try {
    const dbRows = inventory.map(item => ({
      id: `${item.partId}_${item.stageId}_${item.location}_${item.originalPartId || ''}`,
      part_id: item.partId,
      original_part_id: item.originalPartId || '',
      stage_id: item.stageId,
      location: item.location,
      quantity: Math.round(Number(item.quantity || 0) * 10000) / 10000,
      updated_at: new Date(item.lastUpdated || Date.now()).toISOString()
    }));
    for (let i = 0; i < dbRows.length; i += 150) {
      const chunk = dbRows.slice(i, i + 150);
      const { error } = await supabase.from('wip_inventory').upsert(chunk, { onConflict: 'id' });
      if (error) throw error;
    }
  } catch (err: any) {
    quietWarn('persistInventory', 'persistInventory error:', err);
  }
}

const normKeyCache = new Map<string, string>();
const partMatchCache = new Map<string, boolean>();

export function normalizePartKey(s?: string): string {
  if (!s) return '';
  const cached = normKeyCache.get(s);
  if (cached !== undefined) return cached;
  const res = s
    .normalize('NFC')
    .toLowerCase()
    .replace(/\s*-\s*(cd|h|s|c|p|g|w|b|l|ct|bd|glz|out|in|dán kính|dập\/chấn|hàn|sơn|cắt laser)$/gi, '')
    .replace(/\s*[\(\[]\s*(bd|ct|cd|h|s|c)\s*[\)\]]$/gi, '')
    .replace(/\s*,\s*/g, ',')
    .replace(/\s+/g, ' ')
    .trim();
  if (normKeyCache.size > 2000) normKeyCache.clear();
  normKeyCache.set(s, res);
  return res;
}

let catalogCachePartsRef: any[] | null = null;
let catalogLookupMap: Map<string, any> = new Map();

function getCatalogMap(partsList: any[]): Map<string, any> {
  if (catalogCachePartsRef === partsList && catalogLookupMap.size > 0) return catalogLookupMap;
  catalogLookupMap = new Map();
  if (Array.isArray(partsList)) {
    for (const p of partsList) {
      if (!p) continue;
      const rawId = (p.id || '').toUpperCase().trim();
      const rawName = (p.name || '').toUpperCase().trim();
      const normId = normalizePartKey(p.id);
      const normName = normalizePartKey(p.name);
      if (rawId) catalogLookupMap.set(rawId, p);
      if (rawName) catalogLookupMap.set(rawName, p);
      if (normId) catalogLookupMap.set(normId, p);
      if (normName) catalogLookupMap.set(normName, p);
    }
  }
  catalogCachePartsRef = partsList;
  return catalogLookupMap;
}

export function isPartMatchingPO(partA?: string, partB?: string, partsList: any[] = []): boolean {
  if (!partA || !partB) return false;
  const rawA = partA.trim();
  const rawB = partB.trim();
  if (rawA.toUpperCase() === rawB.toUpperCase()) return true;

  const cacheKey = `${rawA}|${rawB}`;
  const cached = partMatchCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const normA = normalizePartKey(rawA);
  const normB = normalizePartKey(rawB);
  if (normA && normB && normA === normB) {
    partMatchCache.set(cacheKey, true);
    return true;
  }

  const catMap = getCatalogMap(partsList);
  const catA = catMap.get(rawA.toUpperCase()) || catMap.get(normA);
  const catB = catMap.get(rawB.toUpperCase()) || catMap.get(normB);

  if (catA && catB && catA.id && catB.id && catA.id.toUpperCase() === catB.id.toUpperCase()) {
    partMatchCache.set(cacheKey, true);
    return true;
  }
  if (catA && (normalizePartKey(catA.id) === normB || normalizePartKey(catA.name) === normB)) {
    partMatchCache.set(cacheKey, true);
    return true;
  }
  if (catB && (normalizePartKey(catB.id) === normA || normalizePartKey(catB.name) === normA)) {
    partMatchCache.set(cacheKey, true);
    return true;
  }

  if (catA && catB) {
    if (normalizePartKey(catA.name) === normalizePartKey(catB.name)) {
      partMatchCache.set(cacheKey, true);
      return true;
    }
  }

  // Substring inclusion for long descriptive part names (>= 10 chars)
  if (normA.length >= 10 && normB.length >= 10) {
    if (normA.includes(normB) || normB.includes(normA)) {
      partMatchCache.set(cacheKey, true);
      return true;
    }
  }

  if (partMatchCache.size > 5000) partMatchCache.clear();
  partMatchCache.set(cacheKey, false);
  return false;
}

// Helper function to extract canonical part ID, catalog name, and all possible suffix variants
export function getPartVariants(partId: string, partsList: any[]): { baseId: string; catalogId?: string; catalogName?: string; allVariants: string[] } {
  if (!partId) return { baseId: '', allVariants: [] };
  const raw = partId.trim();
  const stripped = raw
    .replace(/\s*-\s*(CD|H|S|C|P|G|W|B|L|CT|BD|GLZ|OUT|IN|Dán kính|Dập\/Chấn|Hàn|Sơn|Cắt Laser)$/gi, '')
    .trim();

  const rawUpper = raw.toUpperCase();
  const strippedUpper = stripped.toUpperCase();

  const found = Array.isArray(partsList) ? partsList.find((p: any) => {
    if (!p) return false;
    const pIdUpper = (p.id || '').toUpperCase().trim();
    const pNameUpper = (p.name || '').toUpperCase().trim();
    if (pIdUpper === rawUpper || pIdUpper === strippedUpper) return true;
    if (pNameUpper === rawUpper || pNameUpper === strippedUpper) return true;
    return false;
  }) : null;

  const variants = new Set<string>();
  variants.add(raw);
  variants.add(stripped);
  variants.add(rawUpper);
  variants.add(strippedUpper);

  const suffixes = ['', ' - CD', ' - H', ' - S', ' - C', ' - P', ' - G', ' - W', ' - B', ' - L', ' - CT', ' - BD', ' - OUT', ' - IN'];

  if (found) {
    if (found.id) {
      suffixes.forEach(s => {
        variants.add(found.id + s);
        variants.add((found.id + s).toUpperCase());
      });
    }
    if (found.name) {
      suffixes.forEach(s => {
        variants.add(found.name + s);
        variants.add((found.name + s).toUpperCase());
      });
    }
  }

  suffixes.forEach(s => {
    variants.add(stripped + s);
    variants.add((stripped + s).toUpperCase());
  });

  return {
    baseId: found?.id || stripped,
    catalogId: found?.id,
    catalogName: found?.name,
    allVariants: Array.from(variants).filter(Boolean)
  };
}

// Helper function to extract all possible search tokens (IDs, catalog names, model codes) for a part
export function getPartSearchTokens(partId: string, partsList: any[]): string[] {
  const tokens = new Set<string>();
  if (!partId) return [];

  const raw = partId.trim();
  const stripped = raw.replace(/\s*-\s*(CD|H|S|C|P|G|W|B|L|CT|BD|GLZ|OUT|IN|Dán kính|Dập\/Chấn|Hàn|Sơn|Cắt Laser)$/gi, '').trim();

  if (raw) tokens.add(raw);
  if (stripped) tokens.add(stripped);

  const catalogPart = Array.isArray(partsList) ? partsList.find((p: any) => {
    if (!p) return false;
    const pIdUpper = (p.id || '').toUpperCase().trim();
    const pNameUpper = (p.name || '').toUpperCase().trim();
    return pIdUpper === raw.toUpperCase() || pIdUpper === stripped.toUpperCase() ||
           pNameUpper === raw.toUpperCase() || pNameUpper === stripped.toUpperCase();
  }) : null;

  if (catalogPart) {
    if (catalogPart.id) tokens.add(catalogPart.id);
    if (catalogPart.name) tokens.add(catalogPart.name);
  }

  // Extract model/part code tokens like SHA76623KL, SHA76623KL-0032, SHA76623KL-CT, SHA76623
  const allStrings = [raw, stripped, catalogPart?.id, catalogPart?.name].filter(Boolean) as string[];
  allStrings.forEach(str => {
    const matches = str.match(/([A-Z0-9]{4,}[A-Z0-9-]*)/gi);
    if (matches) {
      matches.forEach(m => {
        const cleanM = m.replace(/^L-/i, '').trim();
        if (cleanM.length >= 4) {
          tokens.add(cleanM);
          // Also extract base model prefix (e.g., SHA76623 from SHA76623KL or SHA76623KL-0032)
          const baseModelMatch = cleanM.match(/([A-Z]{2,3}\d{4,5})/i);
          if (baseModelMatch && baseModelMatch[1]) {
            tokens.add(baseModelMatch[1].toUpperCase());
          }
        }
      });
    }
  });

  return Array.from(tokens).filter(t => t && t.length >= 4);
}

export function isSamePartOrVariant(partA: string, partB: string, partsList: any[] = []): boolean {
  if (!partA || !partB) return false;
  const rawA = partA.trim().toUpperCase();
  const rawB = partB.trim().toUpperCase();
  if (rawA === rawB) return true;

  const strip = (s: string) => s
    .replace(/\s*-\s*(CD|H|S|C|P|G|W|B|L|CT|BD|GLZ|OUT|IN|Dán kính|Dập\/Chấn|Hàn|Sơn|Cắt Laser)$/gi, '')
    .trim()
    .toUpperCase();

  const cleanA = strip(rawA);
  const cleanB = strip(rawB);

  if (cleanA === cleanB) return true;

  // Check if both resolve to the same catalog item
  if (Array.isArray(partsList) && partsList.length > 0) {
    const catA = partsList.find((p: any) => p && (p.id.toUpperCase() === rawA || p.id.toUpperCase() === cleanA || p.name.toUpperCase().trim() === rawA || p.name.toUpperCase().trim() === cleanA));
    const catB = partsList.find((p: any) => p && (p.id.toUpperCase() === rawB || p.id.toUpperCase() === cleanB || p.name.toUpperCase().trim() === rawB || p.name.toUpperCase().trim() === cleanB));
    if (catA && catB && catA.id === catB.id) {
      return true;
    }
  }

  return false;
}


async function deleteInventoryFromSupabase(partId: string, stageId: StageId, location: string, originalPartId?: string) {
  if (!isSupabaseConfigured || !partId) return;
  try {
    const rowId = `${partId}_${stageId}_${location}_${originalPartId || ''}`;
    // Single targeted DELETE query instead of dozens of permutated queries
    await supabase
      .from('wip_inventory')
      .delete()
      .or(`id.eq.${rowId},and(part_id.eq.${partId},stage_id.eq.${stageId},location.eq.${location})`);
  } catch (err: any) {
    quietWarn('deleteInventory', 'deleteInventory error:', err);
  }
}

async function clearStageInventoryFromSupabase(stageId: StageId, location: string) {
  if (!isSupabaseConfigured) return;
  try {
    await supabase.from('wip_inventory').delete().eq('stage_id', stageId).eq('location', location);
  } catch (err: any) {
    quietWarn('clearStageInventory', 'clearStageInventory error:', err);
  }
}

let pendingTxs: Transaction[] = [];
let txSaveTimer: any = null;

function queueTransactionInsert(tx: Transaction) {
  if (!isSupabaseConfigured || !tx || !tx.id) return;
  isRemoteHydrated = true;
  clearReportCache(undefined, false);
  pendingTxs.push(tx);
  if (!txSaveTimer) {
    txSaveTimer = setTimeout(flushPendingTransactions, 600);
  }
}

async function flushPendingTransactions() {
  txSaveTimer = null;
  if (!isSupabaseConfigured || pendingTxs.length === 0) return;
  const toSave = [...pendingTxs];
  pendingTxs = [];
  await persistTransactionsToSupabase(toSave);
}

async function persistTransactionsToSupabase(transactions: Transaction[]) {
  if (!isSupabaseConfigured || !transactions || transactions.length === 0) return;
  isRemoteHydrated = true;
  try {
    const cutoff = Math.round(Date.now() - 35 * 24 * 60 * 60 * 1000);
    const recent = transactions.filter(t => t && t.timestamp && Math.round(Number(t.timestamp)) >= cutoff);
    const dbRows = recent.map(t => ({
      id: t.id,
      type: t.type,
      part_id: t.partId,
      part_name: t.partName || null,
      original_part_id: t.originalPartId || null,
      quantity: toBigIntOrDefault(t.quantity, 0),
      stage_id: t.stageId,
      location: t.location || null,
      timestamp: toBigIntOrDefault(t.timestamp, Date.now()),
      qr_data: t.qrData || null,
      source_stage_id: t.sourceStageId || null,
      target_stage_id: t.targetStageId || null,
      po_id: t.poId || null,
      plan_id: t.planId || null,
      printed: Boolean(t.printed),
      defect_reason: t.defectReason || null,
      defect_category: t.defectCategory || null,
      kpi_recorded: Boolean(t.kpiRecorded)
    }));
    for (let i = 0; i < dbRows.length; i += 150) {
      const chunk = dbRows.slice(i, i + 150);
      const { error } = await supabase.from('wip_transactions').upsert(chunk, { onConflict: 'id' });
      if (error) throw error;
    }
  } catch (err: any) {
    quietWarn('persistTransactions', 'persistTransactions error:', err);
  }
}

// WRITE-THROUGH: Chỉ upsert các kế hoạch dán kính được tạo mới / sửa đổi
async function persistGlazingPlansToSupabase(plans: import('./types').GlazingPlan[]) {
  if (!isSupabaseConfigured || !plans || plans.length === 0) return;
  isRemoteHydrated = true;
  try {
    const dbRows = plans.map(p => {
      const producedPayload: Record<string, any> = { ...(p.producedQuantities || {}) };
      if (p.printedQuantities && Object.keys(p.printedQuantities).length > 0) {
        producedPayload.__printed = p.printedQuantities;
      }
      return {
        id: p.id,
        model_id: p.modelId,
        target_quantity: toBigIntOrDefault(p.targetQuantity, 0),
        target_completion_time: toBigIntOrNull(p.targetCompletionTime),
        planned_start_time: toBigIntOrNull(p.plannedStartTime),
        expected_completion_time: toBigIntOrNull(p.expectedCompletionTime),
        created_at: toBigIntOrDefault(p.createdAt, Date.now()),
        status: p.status || 'PENDING',
        produced_quantities: producedPayload,
        note: p.note || null,
        excel_required_date: toBigIntOrNull(p.excelRequiredDate)
      };
    });
    for (let i = 0; i < dbRows.length; i += 150) {
      const chunk = dbRows.slice(i, i + 150);
      const { error } = await supabase.from('glazing_plans').upsert(chunk, { onConflict: 'id' });
      if (error) throw error;
    }
  } catch (err: any) {
    quietWarn('persistGlazingPlans', 'persistGlazingPlans error:', err);
  }
}

async function deleteGlazingPlanFromSupabase(id: string) {
  if (!isSupabaseConfigured) return;
  try {
    await supabase.from('glazing_plans').delete().eq('id', id);
  } catch (err: any) {
    quietWarn('deleteGlazingPlan', 'deleteGlazingPlan error:', err);
  }
}

let pendingLabels: Transaction[] = [];
let labelSaveTimer: any = null;

function queueLabelInsert(label: Transaction) {
  if (!isSupabaseConfigured || !label || !label.id) return;
  isRemoteHydrated = true;
  pendingLabels.push(label);
  if (!labelSaveTimer) {
    labelSaveTimer = setTimeout(flushPendingLabels, 600);
  }
}

async function flushPendingLabels() {
  labelSaveTimer = null;
  if (!isSupabaseConfigured || pendingLabels.length === 0) return;
  const toSave = [...pendingLabels];
  pendingLabels = [];
  await persistLabelsToSupabase(toSave);
}

async function persistLabelsToSupabase(labels: Transaction[]) {
  if (!isSupabaseConfigured || !isRemoteHydrated || !labels || labels.length === 0) return;
  try {
    const cutoff = Math.round(Date.now() - LABEL_RETENTION_MS);
    const recent = labels.filter(l => l && l.timestamp && Math.round(Number(l.timestamp)) >= cutoff);
    const dbRows = recent.map(l => ({
      id: l.id,
      part_id: l.partId || null,
      stage_id: l.stageId || null,
      quantity: toBigIntOrDefault(l.quantity, 0),
      timestamp: toBigIntOrDefault(l.timestamp, Date.now()),
      qr_data: l.qrData || null,
      metadata: l
    }));
    for (let i = 0; i < dbRows.length; i += 150) {
      const chunk = dbRows.slice(i, i + 150);
      const { error } = await supabase.from('qr_labels').upsert(chunk, { onConflict: 'id' });
      if (error) throw error;
    }
  } catch (err: any) {
    quietWarn('persistLabels', 'persistLabels error:', err);
  }
}

async function deleteLabelFromSupabase(id: string) {
  if (!isSupabaseConfigured) return;
  try {
    const p1 = supabase.from('qr_labels').delete().eq('id', id);
    const p2 = supabase.from('wip_transactions').delete().eq('id', id);
    await Promise.allSettled([p1, p2]);
  } catch (err: any) {
    quietWarn('deleteLabel', 'deleteLabel error:', err);
  }
}

function getCached<T>(key: string, fetchFn: () => T): T {
  if (cache[key] !== undefined) return cache[key];
  const data = fetchFn();
  cache[key] = data;
  return data;
}

export function getLocalTodayDateStr(): string {
  const vnMs = Date.now() + 7 * 60 * 60 * 1000;
  const d = new Date(vnMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function getPastDateStrVN(days: number): string {
  const vnMs = Date.now() + 7 * 60 * 60 * 1000 - days * 24 * 60 * 60 * 1000;
  const d = new Date(vnMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function getVNDateRangeBounds(startDateStr: string, endDateStr: string): {
  startDate: string;
  endDate: string;
  startMs: number;
  endMs: number;
  startIso: string;
  endIso: string;
} {
  const fallbackToday = getLocalTodayDateStr();
  const isValid = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test((s || '').trim());
  let f = isValid(startDateStr) ? startDateStr.trim() : fallbackToday;
  let t = isValid(endDateStr) ? endDateStr.trim() : fallbackToday;
  if (f > t) {
    const tmp = f;
    f = t;
    t = tmp;
  }
  const startDateObj = new Date(`${f}T00:00:00.000+07:00`);
  const endDateObj = new Date(`${t}T23:59:59.999+07:00`);
  return {
    startDate: f,
    endDate: t,
    startMs: startDateObj.getTime(),
    endMs: endDateObj.getTime(),
    startIso: startDateObj.toISOString(),
    endIso: endDateObj.toISOString(),
  };
}

export function clearCache(key?: string) {
  if (key) {
    delete cache[key];
    if (key === STORAGE_KEYS.TRANSFORMATIONS || key === STORAGE_KEYS.PARTS) {
      effectivePartIdCache.clear();
    }
  } else {
    Object.keys(cache).forEach(k => delete cache[k]);
    effectivePartIdCache.clear();
    lastIncrementalTxSyncMs = null;
    lastIncrementalConfigIso = null;
    lastIncrementalQrMs = null;
    todayTransactionsSynced = false;
    stageXntSessionCache.clear();
    stageAgeTxSessionCache.clear();
  }
}

let lastRemoteInitTime = 0;
let hasInitialRemoteSync = false;
const REMOTE_INIT_COOLDOWN_MS = 60000; // 60s cooldown between background table queries
const LABEL_RETENTION_MS = 3 * 24 * 60 * 60 * 1000; // Keep QR labels for 3 days

export const HOURLY_DAY_SLOTS = ['6h-8h', '8h-10h', '10h-12h', '13h-15h', '15h-17h', '17h-19h'];
export const HOURLY_NIGHT_SLOTS = ['19h-21h', '21h-23h', '23h-0h', '1h-3h', '3h-5h', '5h-6h'];
export const ALL_HOURLY_TIME_SLOTS = [...HOURLY_DAY_SLOTS, ...HOURLY_NIGHT_SLOTS];

export function isGlazingPlanFullyCompleted(
  plan: import('./types').GlazingPlan,
  allNorms?: import('./types').GlazingPlanNorm[]
): boolean {
  if (!plan || !plan.targetQuantity || plan.targetQuantity <= 0) return false;

  const target = plan.targetQuantity;
  const normsList = allNorms || storageService.getGlazingPlanNorms();
  const modelIdUpper = (plan.modelId || '').trim().toUpperCase();
  const components = normsList.filter(n => 
    (n.appliedModel || '').trim().toUpperCase() === modelIdUpper || 
    (n.modelName || '').trim().toUpperCase() === modelIdUpper
  );

  const producedMap = plan.producedQuantities || {};
  const printedMap = plan.printedQuantities || {};

  if (components.length > 0) {
    return components.every(c => {
      const prod = Number(producedMap[c.id]) || 0;
      const print = Number(printedMap[c.id]) || 0;
      return prod >= target && print >= target;
    });
  } else {
    const producedKeys = Object.keys(producedMap);
    const printedKeys = Object.keys(printedMap);
    if (producedKeys.length === 0 || printedKeys.length === 0) return false;

    const trackedPartIds = Array.from(new Set([...producedKeys, ...printedKeys]));
    return trackedPartIds.length > 0 && trackedPartIds.every(pId => {
      const prod = Number(producedMap[pId]) || 0;
      const print = Number(printedMap[pId]) || 0;
      return prod >= target && print >= target;
    });
  }
}

// IN-MEMORY TTL CACHE: Giảm tải Log Ingestion cho Supabase Free Tier bằng cách lưu đệm kết quả query báo cáo
const singleDayTxCache = new Map<string, { data: { transactions: Transaction[]; glazingLabels: Transaction[] }; expiry: number }>();
const rangeTxCache = new Map<string, { data: { transactions: Transaction[]; glazingLabels: Transaction[] }; expiry: number }>();
const stageXntSessionCache = new Map<string, { transactions: Transaction[]; startDate: string; endDate: string; fetchedAt: number }>();
const stageAgeTxSessionCache = new Map<StageId, Transaction[]>();

export function clearReportCache(dateStr?: string, clearAllXnt: boolean = true) {
  if (dateStr) {
    singleDayTxCache.delete(dateStr);
  } else {
    singleDayTxCache.clear();
  }
  rangeTxCache.clear();
  if (clearAllXnt) {
    stageXntSessionCache.clear();
    stageAgeTxSessionCache.clear();
  } else {
    const todayStr = getLocalTodayDateStr();
    Array.from(stageXntSessionCache.entries()).forEach(([k, v]) => {
      if (v.endDate >= todayStr) {
        stageXntSessionCache.delete(k);
      }
    });
  }
}

export const DEFAULT_SYSTEM_USERS: UserAccount[] = [
  {
    id: 'usr_admin',
    username: 'admin',
    password: 'admin123',
    fullName: 'Quản trị viên Hệ thống',
    role: 'ADMIN',
    allowedViews: [
      'dashboard', 'produce', 'inbound', 'laser_inbound', 'welding_inbound',
      'glazing', 'labels', 'po', 'defects', 'working_hours', 'norms', 'odd_po', 'settings'
    ],
    canApproveOddPO: true,
    canViewOwnStageExportedLabels: true,
    canViewAllStageLabels: true,
    canAddInventory: true,
    canEditPOTime: true,
    canInstantInboundQR: true,
    isActive: true,
    createdAt: 1700000000000
  },
  {
    id: 'usr_chan',
    username: 'chan',
    password: '123456',
    fullName: 'chan',
    role: 'USER',
    defaultStage: 'BENDING',
    allowedViews: ['dashboard', 'produce', 'inbound', 'labels', 'po'],
    canApproveOddPO: false,
    canViewOwnStageExportedLabels: true,
    canViewAllStageLabels: false,
    canAddInventory: false,
    canEditPOTime: false,
    canInstantInboundQR: false,
    isActive: true,
    createdAt: 1700000000001
  },
  {
    id: 'usr_laser',
    username: 'laser',
    password: '123456',
    fullName: 'laser',
    role: 'USER',
    defaultStage: 'LASER',
    allowedViews: ['dashboard', 'laser_inbound', 'produce', 'labels', 'odd_po', 'po'],
    canApproveOddPO: false,
    canViewOwnStageExportedLabels: true,
    canViewAllStageLabels: false,
    canAddInventory: false,
    canEditPOTime: false,
    canInstantInboundQR: false,
    isActive: true,
    createdAt: 1700000000002
  },
  {
    id: 'usr_son',
    username: 'son',
    password: '123456',
    fullName: 'son',
    role: 'USER',
    defaultStage: 'PAINTING',
    allowedViews: ['dashboard', 'produce', 'inbound', 'labels', 'po'],
    canApproveOddPO: false,
    canViewOwnStageExportedLabels: true,
    canViewAllStageLabels: false,
    canAddInventory: false,
    canEditPOTime: false,
    canInstantInboundQR: false,
    isActive: true,
    createdAt: 1700000000003
  },
  {
    id: 'usr_han',
    username: 'han',
    password: '123456',
    fullName: 'han',
    role: 'USER',
    defaultStage: 'WELDING',
    allowedViews: ['dashboard', 'produce', 'inbound', 'welding_inbound', 'labels', 'po'],
    canApproveOddPO: false,
    canViewOwnStageExportedLabels: true,
    canViewAllStageLabels: false,
    canAddInventory: false,
    canEditPOTime: false,
    canInstantInboundQR: false,
    isActive: true,
    createdAt: 1700000000004
  },
  {
    id: 'usr_dankinh',
    username: 'dankinh',
    password: '123456',
    fullName: 'dankinh',
    role: 'USER',
    defaultStage: 'GLAZING',
    allowedViews: ['dashboard', 'produce', 'inbound', 'glazing', 'labels', 'po'],
    canApproveOddPO: false,
    canViewOwnStageExportedLabels: true,
    canViewAllStageLabels: false,
    canAddInventory: false,
    canEditPOTime: false,
    canInstantInboundQR: false,
    isActive: true,
    createdAt: 1700000000005
  },
  {
    id: 'usr_totruong',
    username: 'totruong',
    password: '123456',
    fullName: 'totruong',
    role: 'USER',
    allowedViews: [
      'dashboard', 'produce', 'inbound', 'laser_inbound', 'welding_inbound',
      'glazing', 'labels', 'po', 'defects', 'working_hours', 'odd_po'
    ],
    canApproveOddPO: false,
    canViewOwnStageExportedLabels: true,
    canViewAllStageLabels: true,
    canAddInventory: false,
    canEditPOTime: true,
    canInstantInboundQR: false,
    isActive: true,
    createdAt: 1700000000006
  },
  {
    id: 'usr_laprap',
    username: 'laprap',
    password: '123456',
    fullName: 'laprap',
    role: 'USER',
    defaultStage: 'DCLR',
    allowedViews: ['dashboard', 'produce', 'inbound', 'po'],
    canApproveOddPO: false,
    canViewOwnStageExportedLabels: true,
    canViewAllStageLabels: false,
    canAddInventory: false,
    canEditPOTime: false,
    canInstantInboundQR: false,
    isActive: true,
    createdAt: 1700000000007
  }
];

export function persistUsersToSupabaseNow(users: UserAccount[]) {
  if (!isSupabaseConfigured || !users || users.length === 0) return;
  supabase
    .from('system_configs')
    .upsert({ key: STORAGE_KEYS.USERS, value: users }, { onConflict: 'key' })
    .then(({ error }) => {
      if (error) quietWarn('saveUsers', 'Failed to persist wip_users immediately:', error);
    });
}

export function ensureDefaultSystemUsers(existing?: UserAccount[] | null): { users: UserAccount[]; changed: boolean } {
  const list = Array.isArray(existing) ? existing.map(u => ({ ...u })) : [];
  let changed = false;

  if (list.length === 0) {
    return {
      users: DEFAULT_SYSTEM_USERS.map(u => ({ ...u, allowedViews: [...u.allowedViews] })),
      changed: true
    };
  }

  let needsOneTimeSync = false;
  let needsPoDefaultSync = false;
  try {
    needsOneTimeSync = !localStorage.getItem('wip_default_users_v2_applied');
    needsPoDefaultSync = !localStorage.getItem('wip_default_users_v3_po_applied');
  } catch {}

  for (const def of DEFAULT_SYSTEM_USERS) {
    const defKey = def.username.trim().toLowerCase();
    const idx = list.findIndex(u => (u.username || '').trim().toLowerCase() === defKey);
    if (idx === -1) {
      list.push({ ...def, allowedViews: [...def.allowedViews] });
      changed = true;
    } else if (needsOneTimeSync) {
      const cur = list[idx];
      if (defKey === 'laser') {
        const mergedViews = Array.from(new Set([...(cur.allowedViews || []), ...def.allowedViews])) as View[];
        if (
          mergedViews.length !== (cur.allowedViews || []).length ||
          cur.defaultStage !== 'LASER'
        ) {
          list[idx] = { ...cur, defaultStage: 'LASER', allowedViews: mergedViews };
          changed = true;
        }
      } else if (defKey === 'totruong') {
        const expectedViews = [...def.allowedViews];
        const curViews = cur.allowedViews || [];
        const sameViews = expectedViews.length === curViews.length && expectedViews.every(v => curViews.includes(v));
        if (!sameViews || cur.canViewAllStageLabels !== true || cur.role !== 'USER') {
          list[idx] = {
            ...cur,
            role: 'USER',
            allowedViews: expectedViews,
            canViewAllStageLabels: true,
            canViewOwnStageExportedLabels: true
          };
          changed = true;
        }
      } else if (defKey === 'chan' || defKey === 'son' || defKey === 'han' || defKey === 'dankinh' || defKey === 'laprap') {
        const mergedViews = Array.from(new Set([...(cur.allowedViews || []), ...def.allowedViews])) as View[];
        if (
          mergedViews.length !== (cur.allowedViews || []).length ||
          cur.defaultStage !== def.defaultStage
        ) {
          list[idx] = { ...cur, defaultStage: def.defaultStage, allowedViews: mergedViews };
          changed = true;
        }
      }
    }
  }

  // Đảm bảo tất cả tài khoản hiện có (kể cả tài khoản tự tạo thêm) đều được cấp mặc định quyền xem tab Lệnh sản xuất (po)
  if (needsPoDefaultSync) {
    for (let i = 0; i < list.length; i++) {
      const curViews: View[] = Array.isArray(list[i].allowedViews) ? [...list[i].allowedViews] : [];
      if (!curViews.includes('po')) {
        list[i] = { ...list[i], allowedViews: [...curViews, 'po' as View] };
        changed = true;
      }
    }
  }

  if (needsOneTimeSync) {
    try { localStorage.setItem('wip_default_users_v2_applied', '1'); } catch {}
  }
  if (needsPoDefaultSync) {
    try { localStorage.setItem('wip_default_users_v3_po_applied', '1'); } catch {}
  }

  const defaultUsernamesWithPo = new Set(['chan', 'laser', 'son', 'han', 'dankinh', 'laprap', 'totruong']);
  const normalized: UserAccount[] = list.map((u): UserAccount => {
    const uname = (u.username || '').trim().toLowerCase();
    const views: View[] = Array.isArray(u.allowedViews) ? [...u.allowedViews] : [];
    const viewsWithPo: View[] = views.includes('po') ? views : [...views, 'po' as View];
    if (u.role === 'ADMIN') {
      if (!u.canApproveOddPO || !u.canViewOwnStageExportedLabels || !u.canViewAllStageLabels || !u.canEditPOTime || !views.includes('po')) {
        changed = true;
        return {
          ...u,
          allowedViews: viewsWithPo,
          canApproveOddPO: true,
          canViewOwnStageExportedLabels: true,
          canViewAllStageLabels: true,
          canEditPOTime: true
        };
      }
    } else if (uname === 'totruong') {
      if (!u.canEditPOTime || !u.canViewAllStageLabels || !u.canViewOwnStageExportedLabels || !views.includes('po')) {
        changed = true;
        return {
          ...u,
          allowedViews: viewsWithPo,
          canEditPOTime: true,
          canViewAllStageLabels: true,
          canViewOwnStageExportedLabels: true
        };
      }
    } else if (defaultUsernamesWithPo.has(uname) && !views.includes('po')) {
      changed = true;
      return {
        ...u,
        allowedViews: viewsWithPo
      };
    }
    return u;
  });

  return { users: normalized, changed };
}

export const storageService = {
  normalize(s: string): string {
    if (!s) return '';
    let res = s.toUpperCase().normalize('NFC');
    // Strip common prefixes
    res = res.replace(/^(TẤM|CHI TIẾT|PHỤ TÙNG|BẢN|KHO|THÀNH PHẨM|L-)\s+/g, '');
    // Strip common suffixes
    res = res.replace(/\s*-\s*(CD|H|C|P|G|W|B|L|CT|BD)$/g, ''); 
    return res.split('(')[0].trim();
  },

  getLabelSettings() {
    return getCached(STORAGE_KEYS.LABEL_SETTINGS, () => {
      const data = localStorage.getItem(STORAGE_KEYS.LABEL_SETTINGS);
      // Ensure settings align with standard A7 (75x100mm portrait)
      if (data) {
        try {
          let parsed = JSON.parse(data);
          if (
            !parsed.width || !parsed.height ||
            parsed.width > 150 || parsed.height > 180 ||
            parsed.width < 50 || parsed.height < 50 ||
            parsed.qrSize > 150 || parsed.qrSize < 50 ||
            parsed.fontSize > 16 || parsed.fontSize < 6
          ) {
            parsed = { width: 75, height: 100, fontSize: 10, qrSize: 110 };
            localStorage.setItem(STORAGE_KEYS.LABEL_SETTINGS, JSON.stringify(parsed));
          }
          return parsed;
        } catch {
          // invalid json fallback
        }
      }
      const defaultSettings = { width: 75, height: 100, fontSize: 10, qrSize: 110 };
      localStorage.setItem(STORAGE_KEYS.LABEL_SETTINGS, JSON.stringify(defaultSettings));
      return defaultSettings;
    });
  },

  saveLabelSettings(settings: any) {
    localStorage.setItem(STORAGE_KEYS.LABEL_SETTINGS, JSON.stringify(settings));
    cache[STORAGE_KEYS.LABEL_SETTINGS] = settings;
    queueConfigPersist(STORAGE_KEYS.LABEL_SETTINGS, settings);
  },

  getParts(): Part[] {
    const data = getCached(STORAGE_KEYS.PARTS, () => {
      const data = localStorage.getItem(STORAGE_KEYS.PARTS);
      return data ? JSON.parse(data) : INITIAL_PARTS;
    });
    return [...data];
  },

  saveParts(parts: Part[]) {
    localStorage.setItem(STORAGE_KEYS.PARTS, JSON.stringify(parts));
    cache[STORAGE_KEYS.PARTS] = parts;
    effectivePartIdCache.clear();
    queueConfigPersist(STORAGE_KEYS.PARTS, parts);
  },

  getBOM(): BOMDefinition[] {
    return getCached(STORAGE_KEYS.BOM, () => {
      const data = localStorage.getItem(STORAGE_KEYS.BOM);
      return data ? JSON.parse(data) : [];
    });
  },

  saveBOM(bom: BOMDefinition[]) {
    localStorage.setItem(STORAGE_KEYS.BOM, JSON.stringify(bom));
    cache[STORAGE_KEYS.BOM] = bom;
    queueConfigPersist(STORAGE_KEYS.BOM, bom);
  },

  getBOMV2(): BOMDefinitionV2[] {
    return getCached(STORAGE_KEYS.BOM_V2, () => {
      const data = localStorage.getItem(STORAGE_KEYS.BOM_V2);
      return data ? JSON.parse(data) : [];
    });
  },

  saveBOMV2(bom: BOMDefinitionV2[]) {
    localStorage.setItem(STORAGE_KEYS.BOM_V2, JSON.stringify(bom));
    cache[STORAGE_KEYS.BOM_V2] = bom;
    queueConfigPersist(STORAGE_KEYS.BOM_V2, bom);
  },

  getModelBOM(): ModelBOMDefinition[] {
    return getCached(STORAGE_KEYS.MODEL_BOM, () => {
      const data = localStorage.getItem(STORAGE_KEYS.MODEL_BOM);
      return data ? JSON.parse(data) : [];
    });
  },

  saveModelBOM(bom: ModelBOMDefinition[]) {
    localStorage.setItem(STORAGE_KEYS.MODEL_BOM, JSON.stringify(bom));
    cache[STORAGE_KEYS.MODEL_BOM] = bom;
    queueConfigPersist(STORAGE_KEYS.MODEL_BOM, bom);
  },
  
  getNorms(): ProductivityNorm[] {
    return getCached(STORAGE_KEYS.NORMS, () => {
      const data = localStorage.getItem(STORAGE_KEYS.NORMS);
      return data ? JSON.parse(data) : [];
    });
  },

  saveNorms(norms: ProductivityNorm[]) {
    localStorage.setItem(STORAGE_KEYS.NORMS, JSON.stringify(norms));
    cache[STORAGE_KEYS.NORMS] = norms;
    queueConfigPersist(STORAGE_KEYS.NORMS, norms);
  },

  /**
   * Đồng bộ định mức công đoạn Cắt Laser chạy song song 2 máy giống hệt nhau:
   * Máy laser 1 & Máy laser 2 (cùng thời gian cắt 1 LK, chia tải 50/50 — KHÔNG nhân đôi bước nối tiếp).
   */
  ensureLaserDualMachineNorms(options?: { force?: boolean }): {
    norms: ProductivityNorm[];
    updatedCount: number;
    migrated: boolean;
  } {
    const FLAG_KEY = 'wip_laser_dual_machine_v1';
    const force = Boolean(options?.force);
    const currentNorms = this.getNorms();
    const laserNorms = currentNorms.filter(n => n.stageId === 'LASER');
    if (laserNorms.length === 0) {
      return { norms: currentNorms, updatedCount: 0, migrated: false };
    }

    const toCompact = (s: string) =>
      String(s || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/g, 'd')
        .replace(/Đ/g, 'd')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '');

    const isLaser1OnlyName = (name?: string): boolean => {
      const expanded = expandParallelMachineNames(name);
      if (expanded.length !== 1) return false;
      const c = toCompact(expanded[0]);
      return c === 'maylaser1' || c === 'maycatlaser1' || c === 'laser1';
    };

    const hasLaser2Assigned = (name?: string): boolean => {
      const expanded = expandParallelMachineNames(name);
      return expanded.some(m => {
        const c = toCompact(m);
        return c === 'maylaser2' || c === 'maycatlaser2' || c === 'laser2';
      });
    };

    if (!force) {
      try {
        if (localStorage.getItem(FLAG_KEY) === '1') {
          return { norms: currentNorms, updatedCount: 0, migrated: false };
        }
      } catch {}

      // Nếu đã có dòng gán Máy laser 2 rồi thì đánh dấu xong, tránh ghi đè chỉnh tay của người dùng
      if (laserNorms.some(n => hasLaser2Assigned(n.machineName))) {
        try { localStorage.setItem(FLAG_KEY, '1'); } catch {}
        return { norms: currentNorms, updatedCount: 0, migrated: false };
      }
    }

    let updatedCount = 0;
    const nextNorms = currentNorms.map(n => {
      if (n.stageId === 'LASER' && isLaser1OnlyName(n.machineName)) {
        updatedCount++;
        return {
          ...n,
          machineName: 'Máy laser 1, Máy laser 2'
        };
      }
      return n;
    });

    try { localStorage.setItem(FLAG_KEY, '1'); } catch {}
    if (updatedCount > 0) {
      this.saveNorms(nextNorms);
      return { norms: nextNorms, updatedCount, migrated: true };
    }
    return { norms: currentNorms, updatedCount: 0, migrated: false };
  },

  getLaserNesting(): LaserNesting[] {
    return getCached(STORAGE_KEYS.LASER_NESTING, () => {
      const data = localStorage.getItem(STORAGE_KEYS.LASER_NESTING);
      return data ? JSON.parse(data) : [];
    });
  },

  saveLaserNesting(nesting: LaserNesting[]) {
    localStorage.setItem(STORAGE_KEYS.LASER_NESTING, JSON.stringify(nesting));
    cache[STORAGE_KEYS.LASER_NESTING] = nesting;
    queueConfigPersist(STORAGE_KEYS.LASER_NESTING, nesting);
  },
  
  getShiftConfigs(): ShiftConfig[] {
    return getCached(STORAGE_KEYS.SHIFT_CONFIGS, () => {
      const data = localStorage.getItem(STORAGE_KEYS.SHIFT_CONFIGS);
      let configs: ShiftConfig[] = data ? JSON.parse(data) : [];
      
      const defaults: ShiftConfig[] = [
        {
          stageId: 'LASER',
          workerCount: 1,
          shifts: [{ start: '06:00', end: '18:00' }, { start: '18:00', end: '06:00' }],
          breaks: [{ start: '10:00', end: '10:10' }, { start: '11:50', end: '13:00' }, { start: '15:00', end: '15:10' }, { start: '18:00', end: '18:30' }]
        },
        {
          stageId: 'BENDING',
          workerCount: 2,
          shifts: [{ start: '08:00', end: '20:00' }],
          breaks: [{ start: '10:00', end: '10:10' }, { start: '11:50', end: '13:00' }, { start: '15:00', end: '15:10' }]
        },
        {
          stageId: 'WELDING',
          workerCount: 5,
          shifts: [{ start: '08:00', end: '20:00' }],
          breaks: [{ start: '10:00', end: '10:10' }, { start: '11:50', end: '13:00' }, { start: '15:00', end: '15:10' }, { start: '17:00', end: '17:10' }]
        },
        {
          stageId: 'PAINTING',
          workerCount: 1,
          shifts: [{ start: '08:00', end: '20:00' }],
          breaks: [{ start: '10:00', end: '10:10' }, { start: '11:50', end: '13:00' }, { start: '15:00', end: '15:10' }, { start: '17:00', end: '17:10' }]
        },
        {
          stageId: 'GLAZING',
          workerCount: 2,
          shifts: [{ start: '08:00', end: '20:00' }],
          breaks: [{ start: '10:00', end: '10:10' }, { start: '11:50', end: '13:00' }, { start: '15:00', end: '15:10' }, { start: '17:00', end: '17:10' }]
        }
      ];

      // Add missing defaults to existing configs
      defaults.forEach(def => {
        if (!configs.find(c => c.stageId === def.stageId)) {
          configs.push(def);
        }
      });
      
      return configs;
    });
  },

  saveShiftConfigs(configs: ShiftConfig[]) {
    localStorage.setItem(STORAGE_KEYS.SHIFT_CONFIGS, JSON.stringify(configs));
    cache[STORAGE_KEYS.SHIFT_CONFIGS] = configs;
    queueConfigPersist(STORAGE_KEYS.SHIFT_CONFIGS, configs);
  },

  getMachineStatuses(): MachineStatusConfig[] {
    return getCached(STORAGE_KEYS.MACHINE_STATUSES, () => {
      try {
        const data = localStorage.getItem(STORAGE_KEYS.MACHINE_STATUSES);
        return data ? JSON.parse(data) : [];
      } catch {
        return [];
      }
    });
  },

  saveMachineStatuses(statuses: MachineStatusConfig[]) {
    const cleaned = (statuses || []).map(s => {
      const mKey = normalizeMachineKey(s.machineKey || s.machineName);
      const mName = normalizeMachineDisplay(s.machineName || s.machineKey);
      const repKey = normalizeMachineKey(s.replacementMachineKey || s.replacementMachineName);
      const repName = normalizeMachineDisplay(s.replacementMachineName || s.replacementMachineKey);
      return {
        ...s,
        id: `${s.stageId}::${mKey}`,
        machineKey: mKey,
        machineName: mName,
        replacementMachineKey: s.status === 'BROKEN' && repKey && repKey !== mKey ? repKey : undefined,
        replacementMachineName: s.status === 'BROKEN' && repKey && repKey !== mKey ? repName : undefined,
        brokenReason: s.status === 'BROKEN' ? (s.brokenReason || '').trim() : undefined,
        brokenSince: s.status === 'BROKEN' ? (s.brokenSince || Date.now()) : undefined,
        updatedAt: s.updatedAt || Date.now()
      };
    });
    localStorage.setItem(STORAGE_KEYS.MACHINE_STATUSES, JSON.stringify(cleaned));
    cache[STORAGE_KEYS.MACHINE_STATUSES] = cleaned;
    queueConfigPersist(STORAGE_KEYS.MACHINE_STATUSES, cleaned);
  },

  getPOTargetDeadlines(): Record<string, number> {
    return getCached(STORAGE_KEYS.PO_TARGET_DEADLINES, () => {
      try {
        const data = localStorage.getItem(STORAGE_KEYS.PO_TARGET_DEADLINES);
        return data ? JSON.parse(data) : {};
      } catch {
        return {};
      }
    });
  },

  savePOTargetDeadlines(map: Record<string, number>) {
    localStorage.setItem(STORAGE_KEYS.PO_TARGET_DEADLINES, JSON.stringify(map));
    cache[STORAGE_KEYS.PO_TARGET_DEADLINES] = map;
    queueConfigPersist(STORAGE_KEYS.PO_TARGET_DEADLINES, map);
  },

  getPOOverflowModes(): Record<string, {
    mode: 'ROLLOVER_NEXT_DAY' | 'OVERTIME_SAME_DAY';
    overflowDates?: string[];
    overtimeDates?: string[];
  }> {
    return getCached(STORAGE_KEYS.PO_OVERFLOW_MODES, () => {
      try {
        const data = localStorage.getItem(STORAGE_KEYS.PO_OVERFLOW_MODES);
        return data ? JSON.parse(data) : {};
      } catch {
        return {};
      }
    });
  },

  savePOOverflowModes(map: Record<string, {
    mode: 'ROLLOVER_NEXT_DAY' | 'OVERTIME_SAME_DAY';
    overflowDates?: string[];
    overtimeDates?: string[];
  }>) {
    localStorage.setItem(STORAGE_KEYS.PO_OVERFLOW_MODES, JSON.stringify(map));
    cache[STORAGE_KEYS.PO_OVERFLOW_MODES] = map;
    queueConfigPersist(STORAGE_KEYS.PO_OVERFLOW_MODES, map);
  },

  getDiscoveredMachines(normsArg?: ProductivityNorm[], statusesArg?: MachineStatusConfig[]): {
    stageId: StageId;
    stageName: string;
    machineKey: string;
    machineName: string;
    stepCount: number;
    partCount: number;
    statusConfig: MachineStatusConfig;
  }[] {
    const norms = normsArg || this.getNorms();
    const savedStatuses = statusesArg || this.getMachineStatuses();
    const statusMap = new Map<string, MachineStatusConfig>();
    savedStatuses.forEach(s => {
      const mKey = normalizeMachineKey(s.machineKey || s.machineName);
      if (mKey) {
        statusMap.set(`${s.stageId}::${mKey}`, {
          ...s,
          id: `${s.stageId}::${mKey}`,
          machineKey: mKey,
          machineName: normalizeMachineDisplay(s.machineName || s.machineKey)
        });
      }
    });

    const discovered = new Map<string, {
      stageId: StageId;
      machineKey: string;
      machineName: string;
      stepCount: number;
      partIds: Set<string>;
    }>();

    norms.forEach(n => {
      if (!n.stageId) return;
      const expandedNames = expandParallelMachineNames(n.machineName);
      expandedNames.forEach(mDisplay => {
        const mKey = normalizeMachineKey(mDisplay);
        if (!mKey) return;
        const mapKey = `${n.stageId}::${mKey}`;
        const existing = discovered.get(mapKey);
        if (!existing) {
          discovered.set(mapKey, {
            stageId: n.stageId,
            machineKey: mKey,
            machineName: mDisplay,
            stepCount: 1,
            partIds: new Set([n.partId])
          });
        } else {
          existing.stepCount += 1;
          existing.partIds.add(n.partId);
        }
      });
    });

    savedStatuses.forEach(s => {
      const mKey = normalizeMachineKey(s.machineKey || s.machineName);
      if (!mKey || !s.stageId) return;
      // Bỏ qua các tên gộp cũ nếu không phải đang báo hư
      if (s.status !== 'BROKEN' && expandParallelMachineNames(s.machineName || s.machineKey).length > 1) {
        return;
      }
      const mapKey = `${s.stageId}::${mKey}`;
      if (!discovered.has(mapKey)) {
        discovered.set(mapKey, {
          stageId: s.stageId,
          machineKey: mKey,
          machineName: normalizeMachineDisplay(s.machineName || mKey),
          stepCount: 0,
          partIds: new Set<string>()
        });
      }
    });

    const stageOrder = new Map<StageId, number>(STAGES.map((st, idx) => [st.id, idx]));
    const stageNameMap = new Map<StageId, string>(STAGES.map(st => [st.id, st.name]));

    return Array.from(discovered.values())
      .sort((a, b) => {
        const sDiff = (stageOrder.get(a.stageId) ?? 99) - (stageOrder.get(b.stageId) ?? 99);
        if (sDiff !== 0) return sDiff;
        return a.machineName.localeCompare(b.machineName, 'vi', { numeric: true });
      })
      .map(item => {
        const id = `${item.stageId}::${item.machineKey}`;
        const saved = statusMap.get(id);
        return {
          stageId: item.stageId,
          stageName: stageNameMap.get(item.stageId) || item.stageId,
          machineKey: item.machineKey,
          machineName: item.machineName,
          stepCount: item.stepCount,
          partCount: item.partIds.size,
          statusConfig: saved || {
            id,
            stageId: item.stageId,
            machineKey: item.machineKey,
            machineName: item.machineName,
            status: 'ACTIVE',
            updatedAt: 0
          }
        };
      });
  },

  getTransformations(): PartTransformation[] {
    return getCached(STORAGE_KEYS.TRANSFORMATIONS, () => {
      const data = localStorage.getItem(STORAGE_KEYS.TRANSFORMATIONS);
      return data ? JSON.parse(data) : [];
    });
  },

  saveTransformations(transformations: PartTransformation[]) {
    localStorage.setItem(STORAGE_KEYS.TRANSFORMATIONS, JSON.stringify(transformations));
    cache[STORAGE_KEYS.TRANSFORMATIONS] = transformations;
    effectivePartIdCache.clear();
    queueConfigPersist(STORAGE_KEYS.TRANSFORMATIONS, transformations);
  },

  getUsers(): UserAccount[] {
    return getCached(STORAGE_KEYS.USERS, () => {
      const data = localStorage.getItem(STORAGE_KEYS.USERS);
      let parsed: UserAccount[] = [];
      if (data) {
        try { parsed = JSON.parse(data); } catch {}
      }
      const { users, changed } = ensureDefaultSystemUsers(parsed);
      if (changed) {
        try { localStorage.setItem(STORAGE_KEYS.USERS, JSON.stringify(users)); } catch {}
        if (isRemoteHydrated) {
          persistUsersToSupabaseNow(users);
        }
      }
      return users;
    });
  },

  saveUsers(users: UserAccount[]) {
    localStorage.setItem(STORAGE_KEYS.USERS, JSON.stringify(users));
    cache[STORAGE_KEYS.USERS] = users;
    queueConfigPersist(STORAGE_KEYS.USERS, users);
    persistUsersToSupabaseNow(users);
  },

  getAdminActionPassword(): string {
    try {
      const saved = localStorage.getItem(STORAGE_KEYS.ADMIN_ACTION_PASSWORD);
      if (saved && saved.trim()) return saved.trim();
    } catch {}
    return 'admin123';
  },

  setAdminActionPassword(newPassword: string): void {
    const trimmed = (newPassword || '').trim();
    if (!trimmed) throw new Error('Mật khẩu quản trị không được để trống!');
    localStorage.setItem(STORAGE_KEYS.ADMIN_ACTION_PASSWORD, trimmed);
    cache[STORAGE_KEYS.ADMIN_ACTION_PASSWORD] = trimmed;
    queueConfigPersist(STORAGE_KEYS.ADMIN_ACTION_PASSWORD, trimmed);

    // Đồng bộ mật khẩu cho tài khoản admin mặc định nếu có
    try {
      const users = this.getUsers();
      const adminUser = users.find(u => u.username === 'admin');
      if (adminUser) {
        adminUser.password = trimmed;
        this.saveUsers(users);
      }
    } catch {}
  },

  verifyAdminPassword(input: string | null | undefined, currentUser?: UserAccount | null): boolean {
    if (!input) return false;
    const trimmed = input.trim();
    if (!trimmed) return false;

    // 1. Khớp mật khẩu thao tác hiện hành
    const configuredPwd = this.getAdminActionPassword();
    if (trimmed === configuredPwd) return true;

    // 2. Fallback mật khẩu mặc định admin123
    if (trimmed === 'admin123') return true;

    // 3. Khớp mật khẩu của tài khoản Admin hiện đang đăng nhập
    if (currentUser && currentUser.role === 'ADMIN' && currentUser.password && trimmed === currentUser.password) {
      return true;
    }

    // 4. Khớp với bất kỳ tài khoản ADMIN nào trong hệ thống
    try {
      const users = this.getUsers();
      const adminAccounts = users.filter(u => u.role === 'ADMIN' && u.isActive !== false);
      if (adminAccounts.some(a => a.password && a.password === trimmed)) {
        return true;
      }
    } catch {}

    return false;
  },

  getCurrentUser(): UserAccount | null {
    try {
      const raw = localStorage.getItem('wip_current_user') || sessionStorage.getItem('wip_current_user');
      if (raw) {
        const u = JSON.parse(raw);
        const users = this.getUsers();
        const found = users.find(x => x.id === u.id || x.username.toLowerCase() === u.username.toLowerCase());
        if (found && found.isActive) return found;
      }
    } catch {}
    // Do NOT auto-login as admin when opening web. Require login unless user saved session.
    return null;
  },

  setCurrentUser(user: UserAccount | null, remember: boolean = true) {
    if (user) {
      if (remember) {
        localStorage.setItem('wip_current_user', JSON.stringify(user));
        sessionStorage.removeItem('wip_current_user');
      } else {
        sessionStorage.setItem('wip_current_user', JSON.stringify(user));
        localStorage.removeItem('wip_current_user');
      }
    } else {
      localStorage.removeItem('wip_current_user');
      sessionStorage.removeItem('wip_current_user');
    }
  },

  authenticate(username: string, password?: string, remember: boolean = true): { success: boolean; user?: UserAccount; error?: string } {
    const users = this.getUsers();
    const cleanUsername = username.trim().toLowerCase();
    const user = users.find(u => u.username.toLowerCase() === cleanUsername);

    if (!user) {
      return { success: false, error: 'Tài khoản không tồn tại trên hệ thống.' };
    }
    if (!user.isActive) {
      return { success: false, error: 'Tài khoản này đã bị khóa hoặc vô hiệu hóa. Vui lòng liên hệ Admin.' };
    }
    if (user.password && password !== undefined && user.password !== password) {
      return { success: false, error: 'Mật khẩu không chính xác.' };
    }

    user.lastLoginAt = Date.now();
    // Chỉ cập nhật lastLoginAt cục bộ, không đẩy wip_users lên Supabase khi đăng nhập để tránh máy trạm cũ ghi đè danh sách tài khoản mới
    try { localStorage.setItem(STORAGE_KEYS.USERS, JSON.stringify(users)); } catch {}
    cache[STORAGE_KEYS.USERS] = users;
    this.setCurrentUser(user, remember);
    return { success: true, user };
  },

  createUser(newUserData: Omit<UserAccount, 'id' | 'createdAt'>): { success: boolean; user?: UserAccount; error?: string } {
    const users = this.getUsers();
    const cleanUsername = newUserData.username.trim().toLowerCase();
    if (!cleanUsername) {
      return { success: false, error: 'Tên đăng nhập không được để trống.' };
    }
    if (users.some(u => u.username.toLowerCase() === cleanUsername)) {
      return { success: false, error: `Tên đăng nhập "${newUserData.username}" đã tồn tại.` };
    }

    const newUser: UserAccount = {
      ...newUserData,
      id: `usr_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      username: newUserData.username.trim(),
      createdAt: Date.now()
    };

    users.push(newUser);
    this.saveUsers(users);
    return { success: true, user: newUser };
  },

  updateUser(id: string, updates: Partial<Omit<UserAccount, 'id' | 'createdAt'>>): { success: boolean; error?: string } {
    const users = this.getUsers();
    const index = users.findIndex(u => u.id === id);
    if (index === -1) {
      return { success: false, error: 'Không tìm thấy tài khoản cần cập nhật.' };
    }

    if (updates.username) {
      const cleanUsername = updates.username.trim().toLowerCase();
      const duplicate = users.find(u => u.id !== id && u.username.toLowerCase() === cleanUsername);
      if (duplicate) {
        return { success: false, error: `Tên đăng nhập "${updates.username}" đã được sử dụng bởi người khác.` };
      }
    }

    users[index] = { ...users[index], ...updates };
    this.saveUsers(users);

    const current = this.getCurrentUser();
    if (current && current.id === id) {
      this.setCurrentUser(users[index]);
    }

    return { success: true };
  },

  deleteUser(id: string): { success: boolean; error?: string } {
    const users = this.getUsers();
    const target = users.find(u => u.id === id);
    if (!target) {
      return { success: false, error: 'Không tìm thấy người dùng cần xóa.' };
    }

    if (target.role === 'ADMIN') {
      const adminCount = users.filter(u => u.role === 'ADMIN' && u.isActive).length;
      if (adminCount <= 1) {
        return { success: false, error: 'Không thể xóa tài khoản Quản trị viên (Admin) duy nhất còn lại của hệ thống.' };
      }
    }

    const filtered = users.filter(u => u.id !== id);
    this.saveUsers(filtered);

    const current = this.getCurrentUser();
    if (current && current.id === id) {
      this.setCurrentUser(null);
    }

    return { success: true };
  },


  getGlazingConfigs(): import('./types').GlazingConfig[] {
    return getCached(STORAGE_KEYS.GLAZING_CONFIGS, () => {
      const data = localStorage.getItem(STORAGE_KEYS.GLAZING_CONFIGS);
      return data ? JSON.parse(data) : [];
    });
  },

  saveGlazingConfigs(configs: import('./types').GlazingConfig[]) {
    localStorage.setItem(STORAGE_KEYS.GLAZING_CONFIGS, JSON.stringify(configs));
    cache[STORAGE_KEYS.GLAZING_CONFIGS] = configs;
    queueConfigPersist(STORAGE_KEYS.GLAZING_CONFIGS, configs);
  },

  getGlazingOutConfigs(): import('./types').GlazingOutConfig[] {
    return getCached(STORAGE_KEYS.GLAZING_OUT_CONFIGS, () => {
      const data = localStorage.getItem(STORAGE_KEYS.GLAZING_OUT_CONFIGS);
      return data ? JSON.parse(data) : [];
    });
  },

  saveGlazingOutConfigs(configs: import('./types').GlazingOutConfig[]) {
    localStorage.setItem(STORAGE_KEYS.GLAZING_OUT_CONFIGS, JSON.stringify(configs));
    cache[STORAGE_KEYS.GLAZING_OUT_CONFIGS] = configs;
    queueConfigPersist(STORAGE_KEYS.GLAZING_OUT_CONFIGS, configs);
  },

  getQuickPrintParts(): {id: string, name: string, quantity: number}[] {
    return getCached(STORAGE_KEYS.QUICK_PRINT_PARTS, () => {
      const data = localStorage.getItem(STORAGE_KEYS.QUICK_PRINT_PARTS);
      return data ? JSON.parse(data) : [];
    });
  },

  saveQuickPrintParts(parts: {id: string, name: string, quantity: number}[]) {
    localStorage.setItem(STORAGE_KEYS.QUICK_PRINT_PARTS, JSON.stringify(parts));
    cache[STORAGE_KEYS.QUICK_PRINT_PARTS] = parts;
    queueConfigPersist(STORAGE_KEYS.QUICK_PRINT_PARTS, parts);
  },

  getGlazingPlanNorms(): import('./types').GlazingPlanNorm[] {
    return getCached(STORAGE_KEYS.GLAZING_PLAN_NORMS, () => {
      const data = localStorage.getItem(STORAGE_KEYS.GLAZING_PLAN_NORMS);
      return data ? JSON.parse(data) : [];
    });
  },

  getNormsForModel(modelId: string): import('./types').GlazingPlanNorm[] {
    const norms = this.getGlazingPlanNorms();
    return norms.filter(n => n.appliedModel === modelId || n.modelName === modelId);
  },

  saveGlazingPlanNorms(norms: import('./types').GlazingPlanNorm[]) {
    localStorage.setItem(STORAGE_KEYS.GLAZING_PLAN_NORMS, JSON.stringify(norms));
    cache[STORAGE_KEYS.GLAZING_PLAN_NORMS] = norms;
    queueConfigPersist(STORAGE_KEYS.GLAZING_PLAN_NORMS, norms);
  },

  getGlazingPlans(): import('./types').GlazingPlan[] {
    const plans: import('./types').GlazingPlan[] = getCached(STORAGE_KEYS.GLAZING_PLANS, () => {
      const data = localStorage.getItem(STORAGE_KEYS.GLAZING_PLANS);
      return data ? JSON.parse(data) : [];
    });

    // Reconcile printed quantities from labels history if needed and auto-complete plans
    try {
      const rawLabels = localStorage.getItem('wip_labels');
      const allNorms = this.getGlazingPlanNorms();
      let hasUpdates = false;
      const completedToPersist: import('./types').GlazingPlan[] = [];

      if (rawLabels) {
        const labels: Transaction[] = JSON.parse(rawLabels);
        if (Array.isArray(labels)) {
          plans.forEach(plan => {
            const labelCounts: Record<string, number> = {};
            labels.filter(l => l && l.planId === plan.id && l.partId).forEach(l => {
              labelCounts[l.partId] = (labelCounts[l.partId] || 0) + (Number(l.quantity) || 0);
            });
            
            const currentMap = plan.printedQuantities || {};
            const reconciledMap: Record<string, number> = { ...currentMap };
            let isChanged = false;

            Object.entries(labelCounts).forEach(([partId, count]) => {
              if (reconciledMap[partId] !== count) {
                reconciledMap[partId] = count;
                isChanged = true;
              }
            });

            if (isChanged || !plan.printedQuantities) {
              plan.printedQuantities = reconciledMap;
              hasUpdates = true;
            }
          });
        }
      }

      // Auto-complete plans if all components are fully produced AND printed
      plans.forEach(plan => {
        if (plan.status !== 'COMPLETED' && isGlazingPlanFullyCompleted(plan, allNorms)) {
          plan.status = 'COMPLETED';
          hasUpdates = true;
          completedToPersist.push(plan);
        }
      });

      if (hasUpdates) {
        localStorage.setItem(STORAGE_KEYS.GLAZING_PLANS, JSON.stringify(plans));
        if (completedToPersist.length > 0) {
          persistGlazingPlansToSupabase(completedToPersist);
        }
      }
    } catch {}

    return plans;
  },

  saveGlazingPlans(plans: import('./types').GlazingPlan[]) {
    localStorage.setItem(STORAGE_KEYS.GLAZING_PLANS, JSON.stringify(plans));
    cache[STORAGE_KEYS.GLAZING_PLANS] = plans;
  },

  getPeoplePerDay(): Record<string, number> {
    return getCached(STORAGE_KEYS.PEOPLE_PER_DAY, () => {
      const data = localStorage.getItem(STORAGE_KEYS.PEOPLE_PER_DAY);
      return data ? JSON.parse(data) : {};
    });
  },

  savePeoplePerDay(record: Record<string, number>) {
    localStorage.setItem(STORAGE_KEYS.PEOPLE_PER_DAY, JSON.stringify(record));
    cache[STORAGE_KEYS.PEOPLE_PER_DAY] = record;
    queueConfigPersist(STORAGE_KEYS.PEOPLE_PER_DAY, record);
  },

  getMandaysPerDay(): Record<string, number> {
    return getCached(STORAGE_KEYS.MANDAYS_PER_DAY, () => {
      const data = localStorage.getItem(STORAGE_KEYS.MANDAYS_PER_DAY);
      return data ? JSON.parse(data) : {};
    });
  },

  saveMandaysPerDay(record: Record<string, number>) {
    localStorage.setItem(STORAGE_KEYS.MANDAYS_PER_DAY, JSON.stringify(record));
    cache[STORAGE_KEYS.MANDAYS_PER_DAY] = record;
    queueConfigPersist(STORAGE_KEYS.MANDAYS_PER_DAY, record);
  },

  getExportWeekName(): string {
    return getCached(STORAGE_KEYS.EXPORT_WEEK_NAME, () => {
      return localStorage.getItem(STORAGE_KEYS.EXPORT_WEEK_NAME) || "";
    });
  },

  saveExportWeekName(weekName: string) {
    localStorage.setItem(STORAGE_KEYS.EXPORT_WEEK_NAME, weekName);
    cache[STORAGE_KEYS.EXPORT_WEEK_NAME] = weekName;
    queueConfigPersist(STORAGE_KEYS.EXPORT_WEEK_NAME, weekName);
  },

  _resolveHourlyData(rawData: Record<string, number>, date?: string): Record<string, number> {
    if (!date) {
      return {};
    }

    // Mỗi ngày bắt điền mới, không tự động lưu/kế thừa người của ngày trước
    const explicit: Record<string, number> = {};
    ALL_HOURLY_TIME_SLOTS.forEach(slot => {
      const key = `${date}_${slot}`;
      if (rawData[key] !== undefined) {
        explicit[slot] = rawData[key];
      }
    });

    // Tương thích ngược nếu trước đó đã lưu khung giờ ca đêm cũ
    if (explicit['19h-21h'] === undefined && rawData[`${date}_19h-20h`] !== undefined) explicit['19h-21h'] = rawData[`${date}_19h-20h`];
    if (explicit['21h-23h'] === undefined && rawData[`${date}_20h-22h`] !== undefined) explicit['21h-23h'] = rawData[`${date}_20h-22h`];
    if (explicit['23h-0h'] === undefined && rawData[`${date}_22h-0h`] !== undefined) explicit['23h-0h'] = rawData[`${date}_22h-0h`];
    if (explicit['1h-3h'] === undefined && rawData[`${date}_0h-2h`] !== undefined) explicit['1h-3h'] = rawData[`${date}_0h-2h`];
    if (explicit['3h-5h'] === undefined && rawData[`${date}_2h-4h`] !== undefined) explicit['3h-5h'] = rawData[`${date}_2h-4h`];
    if (explicit['5h-6h'] === undefined && rawData[`${date}_4h-6h`] !== undefined) explicit['5h-6h'] = rawData[`${date}_4h-6h`];

    return explicit;
  },

  getHourlyPeoplePainting(date?: string): Record<string, number> {
    const rawData = getCached(STORAGE_KEYS.HOURLY_PEOPLE_PAINTING, () => {
      const data = localStorage.getItem(STORAGE_KEYS.HOURLY_PEOPLE_PAINTING);
      return data ? JSON.parse(data) : {};
    });
    return this._resolveHourlyData(rawData, date);
  },

  saveHourlyPeoplePainting(record: Record<string, number>, date?: string) {
    const rawData = getCached(STORAGE_KEYS.HOURLY_PEOPLE_PAINTING, () => {
      const data = localStorage.getItem(STORAGE_KEYS.HOURLY_PEOPLE_PAINTING);
      return data ? JSON.parse(data) : {};
    });
    const updated = { ...rawData };
    const timeSlots = ALL_HOURLY_TIME_SLOTS;
    if (date) {
      timeSlots.forEach(slot => {
        const val = record[slot];
        if (val === undefined || val === null || isNaN(val)) {
          delete updated[`${date}_${slot}`];
        } else {
          updated[`${date}_${slot}`] = val;
        }
      });
    } else {
      Object.assign(updated, record);
    }
    localStorage.setItem(STORAGE_KEYS.HOURLY_PEOPLE_PAINTING, JSON.stringify(updated));
    cache[STORAGE_KEYS.HOURLY_PEOPLE_PAINTING] = updated;
    queueConfigPersist(STORAGE_KEYS.HOURLY_PEOPLE_PAINTING, updated);
  },

  getHourlyPeopleGlazing(date?: string): Record<string, number> {
    const rawData = getCached(STORAGE_KEYS.HOURLY_PEOPLE_GLAZING, () => {
      const data = localStorage.getItem(STORAGE_KEYS.HOURLY_PEOPLE_GLAZING);
      return data ? JSON.parse(data) : {};
    });
    return this._resolveHourlyData(rawData, date);
  },

  saveHourlyPeopleGlazing(record: Record<string, number>, date?: string) {
    const rawData = getCached(STORAGE_KEYS.HOURLY_PEOPLE_GLAZING, () => {
      const data = localStorage.getItem(STORAGE_KEYS.HOURLY_PEOPLE_GLAZING);
      return data ? JSON.parse(data) : {};
    });
    const updated = { ...rawData };
    const timeSlots = ALL_HOURLY_TIME_SLOTS;
    if (date) {
      timeSlots.forEach(slot => {
        const val = record[slot];
        if (val === undefined || val === null || isNaN(val)) {
          delete updated[`${date}_${slot}`];
        } else {
          updated[`${date}_${slot}`] = val;
        }
      });
    } else {
      Object.assign(updated, record);
    }
    localStorage.setItem(STORAGE_KEYS.HOURLY_PEOPLE_GLAZING, JSON.stringify(updated));
    cache[STORAGE_KEYS.HOURLY_PEOPLE_GLAZING] = updated;
    queueConfigPersist(STORAGE_KEYS.HOURLY_PEOPLE_GLAZING, updated);
  },

  getHourlyPeopleBending(date?: string): Record<string, number> {
    const rawData = getCached(STORAGE_KEYS.HOURLY_PEOPLE_BENDING, () => {
      const data = localStorage.getItem(STORAGE_KEYS.HOURLY_PEOPLE_BENDING);
      return data ? JSON.parse(data) : {};
    });
    return this._resolveHourlyData(rawData, date);
  },

  saveHourlyPeopleBending(record: Record<string, number>, date?: string) {
    const rawData = getCached(STORAGE_KEYS.HOURLY_PEOPLE_BENDING, () => {
      const data = localStorage.getItem(STORAGE_KEYS.HOURLY_PEOPLE_BENDING);
      return data ? JSON.parse(data) : {};
    });
    const updated = { ...rawData };
    const timeSlots = ALL_HOURLY_TIME_SLOTS;
    if (date) {
      timeSlots.forEach(slot => {
        const val = record[slot];
        if (val === undefined || val === null || isNaN(val)) {
          delete updated[`${date}_${slot}`];
        } else {
          updated[`${date}_${slot}`] = val;
        }
      });
    } else {
      Object.assign(updated, record);
    }
    localStorage.setItem(STORAGE_KEYS.HOURLY_PEOPLE_BENDING, JSON.stringify(updated));
    cache[STORAGE_KEYS.HOURLY_PEOPLE_BENDING] = updated;
    queueConfigPersist(STORAGE_KEYS.HOURLY_PEOPLE_BENDING, updated);
  },

  getHourlyPeopleWelding(date?: string): Record<string, number> {
    const rawData = getCached(STORAGE_KEYS.HOURLY_PEOPLE_WELDING, () => {
      const data = localStorage.getItem(STORAGE_KEYS.HOURLY_PEOPLE_WELDING);
      return data ? JSON.parse(data) : {};
    });
    return this._resolveHourlyData(rawData, date);
  },

  saveHourlyPeopleWelding(record: Record<string, number>, date?: string) {
    const rawData = getCached(STORAGE_KEYS.HOURLY_PEOPLE_WELDING, () => {
      const data = localStorage.getItem(STORAGE_KEYS.HOURLY_PEOPLE_WELDING);
      return data ? JSON.parse(data) : {};
    });
    const updated = { ...rawData };
    const timeSlots = ALL_HOURLY_TIME_SLOTS;
    if (date) {
      timeSlots.forEach(slot => {
        const val = record[slot];
        if (val === undefined || val === null || isNaN(val)) {
          delete updated[`${date}_${slot}`];
        } else {
          updated[`${date}_${slot}`] = val;
        }
      });
    } else {
      Object.assign(updated, record);
    }
    localStorage.setItem(STORAGE_KEYS.HOURLY_PEOPLE_WELDING, JSON.stringify(updated));
    cache[STORAGE_KEYS.HOURLY_PEOPLE_WELDING] = updated;
    queueConfigPersist(STORAGE_KEYS.HOURLY_PEOPLE_WELDING, updated);
  },

  getHourlyPeopleLaser(date?: string): Record<string, number> {
    const rawData = getCached(STORAGE_KEYS.HOURLY_PEOPLE_LASER, () => {
      const data = localStorage.getItem(STORAGE_KEYS.HOURLY_PEOPLE_LASER);
      return data ? JSON.parse(data) : {};
    });
    return this._resolveHourlyData(rawData, date);
  },

  saveHourlyPeopleLaser(record: Record<string, number>, date?: string) {
    const rawData = getCached(STORAGE_KEYS.HOURLY_PEOPLE_LASER, () => {
      const data = localStorage.getItem(STORAGE_KEYS.HOURLY_PEOPLE_LASER);
      return data ? JSON.parse(data) : {};
    });
    const updated = { ...rawData };
    const timeSlots = ALL_HOURLY_TIME_SLOTS;
    if (date) {
      timeSlots.forEach(slot => {
        const val = record[slot];
        if (val === undefined || val === null || isNaN(val)) {
          delete updated[`${date}_${slot}`];
        } else {
          updated[`${date}_${slot}`] = val;
        }
      });
    } else {
      Object.assign(updated, record);
    }
    localStorage.setItem(STORAGE_KEYS.HOURLY_PEOPLE_LASER, JSON.stringify(updated));
    cache[STORAGE_KEYS.HOURLY_PEOPLE_LASER] = updated;
    queueConfigPersist(STORAGE_KEYS.HOURLY_PEOPLE_LASER, updated);
  },

  getDailyTotalPeopleAverage(date: string): number | null {
    const laser = this.getHourlyPeopleLaser(date);
    const bending = this.getHourlyPeopleBending(date);
    const welding = this.getHourlyPeopleWelding(date);
    const painting = this.getHourlyPeoplePainting(date);
    const glazing = this.getHourlyPeopleGlazing(date);
    const timeSlots = ALL_HOURLY_TIME_SLOTS;
    let totalPeople = 0;
    let validSlots = 0;
    timeSlots.forEach(slot => {
      const l = laser[slot] !== undefined ? laser[slot] : 0;
      const b = bending[slot] !== undefined ? bending[slot] : 0;
      const w = welding[slot] !== undefined ? welding[slot] : 0;
      const p = painting[slot] !== undefined ? painting[slot] : 0;
      const g = glazing[slot] !== undefined ? glazing[slot] : 0;
      const slotTotal = l + b + w + p + g;
      if (slotTotal > 0) {
        totalPeople += slotTotal;
        validSlots++;
      }
    });
    return validSlots > 0 ? Math.round(totalPeople / validSlots) : null;
  },

  getDailyStagePeopleAverage(stageId: StageId, date: string): number | null {
    // 1. Cắt laser: Số lượng cố định là 4, không cần lấy dữ liệu gì
    if (stageId === 'LASER') {
      return 4;
    }

    let hourly: Record<string, number> = {};
    if (stageId === 'BENDING') hourly = this.getHourlyPeopleBending(date);
    else if (stageId === 'WELDING') hourly = this.getHourlyPeopleWelding(date);
    else if (stageId === 'PAINTING') hourly = this.getHourlyPeoplePainting(date);
    else if (stageId === 'GLAZING') hourly = this.getHourlyPeopleGlazing(date);

    // Khung giờ 6h sáng đến 19h tối (ca ngày)
    const daySlots = HOURLY_DAY_SLOTS;
    // Khung giờ 19h tối đến 6h sáng (ca đêm)
    const nightSlots = HOURLY_NIGHT_SLOTS;

    let dayTotal = 0;
    let dayCount = 0;
    daySlots.forEach(slot => {
      const p = hourly[slot];
      if (p !== undefined && p > 0) {
        dayTotal += p;
        dayCount++;
      }
    });

    let nightTotal = 0;
    let nightCount = 0;
    nightSlots.forEach(slot => {
      const p = hourly[slot];
      if (p !== undefined && p > 0) {
        nightTotal += p;
        nightCount++;
      }
    });

    // Nếu cả ca ngày và ca đêm đều không có dữ liệu
    if (dayCount === 0 && nightCount === 0) {
      return null;
    }

    const dayAvg = dayCount > 0 ? (dayTotal / dayCount) : 0;
    const nightAvg = nightCount > 0 ? (nightTotal / nightCount) : 0;

    // Tổng số người = trung bình ca ngày + trung bình ca đêm (nếu ca đêm không điền thì chỉ tính trung bình ca ngày)
    const totalPeople = nightCount > 0 ? (dayAvg + nightAvg) : dayAvg;
    return Math.round(totalPeople * 10) / 10;
  },

  getStagePlannedWorkers(date?: string): import('./types').StagePlannedWorkers {
    const rawData = getCached(STORAGE_KEYS.STAGE_PLANNED_WORKERS, () => {
      const data = localStorage.getItem(STORAGE_KEYS.STAGE_PLANNED_WORKERS);
      return data ? JSON.parse(data) : {};
    });
    const defaults: import('./types').StagePlannedWorkers = {
      LASER: 4,
      BENDING: 8,
      WELDING: 8,
      PAINTING: 8,
      GLAZING: 8,
    };
    if (date && rawData[date]) {
      return { ...defaults, ...rawData[date] };
    }
    if (rawData['default']) {
      return { ...defaults, ...rawData['default'] };
    }
    return defaults;
  },

  saveStagePlannedWorkers(workers: Partial<import('./types').StagePlannedWorkers>, date?: string) {
    const rawData = getCached(STORAGE_KEYS.STAGE_PLANNED_WORKERS, () => {
      const data = localStorage.getItem(STORAGE_KEYS.STAGE_PLANNED_WORKERS);
      return data ? JSON.parse(data) : {};
    });
    const updated = { ...rawData };
    const defaults: import('./types').StagePlannedWorkers = {
      LASER: 4,
      BENDING: 8,
      WELDING: 8,
      PAINTING: 8,
      GLAZING: 8,
    };
    const current = (date && updated[date]) ? updated[date] : (updated['default'] || defaults);
    const merged = { ...current, ...workers };
    if (date) {
      updated[date] = merged;
      updated['default'] = merged;
    } else {
      updated['default'] = merged;
    }
    localStorage.setItem(STORAGE_KEYS.STAGE_PLANNED_WORKERS, JSON.stringify(updated));
    cache[STORAGE_KEYS.STAGE_PLANNED_WORKERS] = updated;
    queueConfigPersist(STORAGE_KEYS.STAGE_PLANNED_WORKERS, updated);
  },

  getDailyTotalMandays(date: string): number {
    const laser = this.getHourlyPeopleLaser(date);
    const bending = this.getHourlyPeopleBending(date);
    const welding = this.getHourlyPeopleWelding(date);
    const painting = this.getHourlyPeoplePainting(date);
    const glazing = this.getHourlyPeopleGlazing(date);

    const slotConfigs = [
      { slot: '6h-8h', hours: 2 },
      { slot: '8h-10h', hours: 2 },
      { slot: '10h-12h', hours: 2 },
      { slot: '13h-15h', hours: 2 },
      { slot: '15h-17h', hours: 2 },
      { slot: '17h-19h', hours: 2 },
      { slot: '19h-21h', hours: 2 },
      { slot: '21h-23h', hours: 2 },
      { slot: '23h-0h', hours: 1 },
      { slot: '1h-3h', hours: 2 },
      { slot: '3h-5h', hours: 2 },
      { slot: '5h-6h', hours: 1 }
    ];

    let totalMandays = 0;
    slotConfigs.forEach(({ slot, hours }) => {
      const l = laser[slot] !== undefined ? laser[slot] : 0;
      const b = bending[slot] !== undefined ? bending[slot] : 0;
      const w = welding[slot] !== undefined ? welding[slot] : 0;
      const p = painting[slot] !== undefined ? painting[slot] : 0;
      const g = glazing[slot] !== undefined ? glazing[slot] : 0;
      const slotTotalPeople = l + b + w + p + g;
      // Khung giờ nào có nhân sự ở bất kỳ công đoạn nào thì tính công của khung giờ đó
      // Khung giờ nào không có nhân sự nào hết ở tất cả công đoạn sẽ không tính công khung giờ đó
      if (slotTotalPeople > 0) {
        // Công của khung giờ = (Tổng số người của khung giờ đó) * (hours / 8)
        // (Khung giờ 2h = slotTotalPeople * 0.25; Khung giờ 1h = slotTotalPeople * 0.125)
        const slotMandays = slotTotalPeople * (hours / 8);
        totalMandays += slotMandays;
      }
    });

    return Math.round(totalMandays * 10) / 10;
  },

  getDailyPaintingGlazingAverage(date: string): number | null {
    // Tự động chuyển tiếp sang trung bình cộng tất cả các công đoạn của ngày đó
    return this.getDailyTotalPeopleAverage(date);
  },

  getBendingWeldingHSQD(): { partId: string; partName?: string; hsqd: number }[] {
    return getCached(STORAGE_KEYS.BENDING_WELDING_HSQD, () => {
      const data = localStorage.getItem(STORAGE_KEYS.BENDING_WELDING_HSQD);
      return data ? JSON.parse(data) : [];
    });
  },

  saveBendingWeldingHSQD(data: { partId: string; partName?: string; hsqd: number }[]) {
    localStorage.setItem(STORAGE_KEYS.BENDING_WELDING_HSQD, JSON.stringify(data));
    cache[STORAGE_KEYS.BENDING_WELDING_HSQD] = data;
    queueConfigPersist(STORAGE_KEYS.BENDING_WELDING_HSQD, data);
  },

  getLaserHSQD(): { partId: string; partName?: string; hsqd: number }[] {
    return getCached(STORAGE_KEYS.LASER_HSQD, () => {
      const data = localStorage.getItem(STORAGE_KEYS.LASER_HSQD);
      return data ? JSON.parse(data) : [];
    });
  },

  saveLaserHSQD(data: { partId: string; partName?: string; hsqd: number }[]) {
    localStorage.setItem(STORAGE_KEYS.LASER_HSQD, JSON.stringify(data));
    cache[STORAGE_KEYS.LASER_HSQD] = data;
    queueConfigPersist(STORAGE_KEYS.LASER_HSQD, data);
  },

  getGlazingStageHSQD(): { partId: string; partName?: string; hsqd: number }[] {
    return getCached(STORAGE_KEYS.GLAZING_STAGE_HSQD, () => {
      const data = localStorage.getItem(STORAGE_KEYS.GLAZING_STAGE_HSQD);
      return data ? JSON.parse(data) : [];
    });
  },

  saveGlazingStageHSQD(data: { partId: string; partName?: string; hsqd: number }[]) {
    localStorage.setItem(STORAGE_KEYS.GLAZING_STAGE_HSQD, JSON.stringify(data));
    cache[STORAGE_KEYS.GLAZING_STAGE_HSQD] = data;
    queueConfigPersist(STORAGE_KEYS.GLAZING_STAGE_HSQD, data);
  },

  getPaintingHSQD(): { partId: string; partName?: string; hsqd: number }[] {
    return getCached(STORAGE_KEYS.PAINTING_HSQD, () => {
      const data = localStorage.getItem(STORAGE_KEYS.PAINTING_HSQD);
      return data ? JSON.parse(data) : [];
    });
  },

  savePaintingHSQD(data: { partId: string; partName?: string; hsqd: number }[]) {
    localStorage.setItem(STORAGE_KEYS.PAINTING_HSQD, JSON.stringify(data));
    cache[STORAGE_KEYS.PAINTING_HSQD] = data;
    queueConfigPersist(STORAGE_KEYS.PAINTING_HSQD, data);
  },

  createGlazingPlan(modelId: string, quantity: number, targetCompletion: number, note?: string, excelRequiredDate?: number, customId?: string) {
    const plans = this.getGlazingPlans();
    const schedule = this.getGlazingSchedule(modelId, quantity, targetCompletion);
    
    const newPlan: import('./types').GlazingPlan = {
      id: customId || `GLZ-PLN-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      modelId,
      targetQuantity: quantity,
      targetCompletionTime: targetCompletion,
      plannedStartTime: schedule.start,
      expectedCompletionTime: schedule.end,
      createdAt: Date.now(),
      status: 'PENDING',
      note,
      excelRequiredDate
    };
    plans.push(newPlan);
    this.saveGlazingPlans(plans);
    persistGlazingPlansToSupabase([newPlan]);
    return newPlan;
  },

  createBatchGlazingPlans(planItems: {
    modelId: string;
    quantity: number;
    targetCompletion: number;
    note?: string;
    excelRequiredDate?: number;
    id?: string;
  }[]) {
    if (!planItems || planItems.length === 0) return [];
    const plans = this.getGlazingPlans();
    const newPlans: import('./types').GlazingPlan[] = [];
    const allNorms = this.getGlazingPlanNorms();
    const shiftConfigs = this.getShiftConfigs();
    const context = { allNorms, shiftConfigs };

    for (const item of planItems) {
      const schedule = this.getGlazingSchedule(item.modelId, item.quantity, item.targetCompletion, context);
      newPlans.push({
        id: item.id || `GLZ-PLN-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        modelId: item.modelId,
        targetQuantity: item.quantity,
        targetCompletionTime: item.targetCompletion,
        plannedStartTime: schedule.start,
        expectedCompletionTime: schedule.end,
        createdAt: Date.now(),
        status: 'PENDING',
        note: item.note,
        excelRequiredDate: item.excelRequiredDate
      });
    }

    const updated = [...newPlans, ...plans];
    this.saveGlazingPlans(updated);
    persistGlazingPlansToSupabase(newPlans);
    return newPlans;
  },

  getGlazingSchedule(modelId: string, quantity: number, targetCompletion: number, context?: { allNorms?: import('./types').GlazingPlanNorm[], shiftConfigs?: ShiftConfig[] }) {
    const allNorms = context?.allNorms || this.getGlazingPlanNorms();
    const norms = allNorms.filter(n => n.appliedModel === modelId);
    const shiftConfigs = context?.shiftConfigs || this.getShiftConfigs();

    const totalDurationMs = norms.length > 0
      ? norms.reduce((sum, n) => sum + (n.norm * quantity * 1000), 0)
      : (quantity * 300 * 1000); // Default 5 min per unit if no norms

    const runForward = (baseStartTime: number) => {
      const actualStart = this.getNextWorkingTime(baseStartTime, 'GLAZING', shiftConfigs);
      const end = this.calculateEndTime(actualStart, totalDurationMs, 'GLAZING', shiftConfigs);
      return { start: actualStart, end };
    };

    const nowTs = Date.now();
    const forwardNow = runForward(nowTs);
    if (!targetCompletion || targetCompletion <= nowTs || forwardNow.end > targetCompletion) {
      return { ...forwardNow, isLate: Boolean(targetCompletion && forwardNow.end > targetCompletion) };
    }

    let low = nowTs;
    let high = targetCompletion;
    let best = forwardNow;

    for (let i = 0; i < 28; i++) {
      if (high - low < 15000) break;
      const mid = low + Math.floor((high - low) / 2);
      const res = runForward(mid);
      if (res.end <= targetCompletion) {
        best = res;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return { ...best, isLate: false };
  },

  calculateGlazingStartTime(modelId: string, quantity: number, targetCompletion: number) {
    const schedule = this.getGlazingSchedule(modelId, quantity, targetCompletion);
    return schedule.start;
  },

  deleteGlazingPlan(id: string) {
    const plans = this.getGlazingPlans().filter(p => p.id !== id);
    this.saveGlazingPlans(plans);
    deleteGlazingPlanFromSupabase(id);
  },

  completeGlazingPlan(id: string) {
    const plans = this.getGlazingPlans();
    const planIndex = plans.findIndex(p => p.id === id);
    if (planIndex !== -1) {
      plans[planIndex].status = 'COMPLETED';
      this.saveGlazingPlans(plans);
      persistGlazingPlansToSupabase([plans[planIndex]]);
    }
  },

  updateGlazingPlanProgress(planId: string, partId: string, quantity: number) {
    const plans = this.getGlazingPlans();
    const planIndex = plans.findIndex(p => p.id === planId);
    if (planIndex !== -1) {
      const plan = plans[planIndex];
      const producedQuantities = { ...(plan.producedQuantities || {}) };
      producedQuantities[partId] = (producedQuantities[partId] || 0) + quantity;
      
      const allNorms = this.getGlazingPlanNorms();
      let updatedPlan: import('./types').GlazingPlan = {
        ...plan,
        producedQuantities,
        status: 'IN_PROGRESS'
      };

      if (isGlazingPlanFullyCompleted(updatedPlan, allNorms)) {
        updatedPlan.status = 'COMPLETED';
      }

      plans[planIndex] = updatedPlan;
      this.saveGlazingPlans(plans);
      persistGlazingPlansToSupabase([updatedPlan]);
    }
  },

  updateGlazingPlanPrinted(planId: string, partId: string, quantity: number) {
    const plans = this.getGlazingPlans();
    const planIndex = plans.findIndex(p => p.id === planId);
    if (planIndex !== -1) {
      const plan = plans[planIndex];
      const printedQuantities = { ...(plan.printedQuantities || {}) };
      printedQuantities[partId] = (printedQuantities[partId] || 0) + quantity;

      const allNorms = this.getGlazingPlanNorms();
      let updatedPlan: import('./types').GlazingPlan = {
        ...plan,
        printedQuantities
      };

      if (isGlazingPlanFullyCompleted(updatedPlan, allNorms)) {
        updatedPlan.status = 'COMPLETED';
      }

      plans[planIndex] = updatedPlan;
      this.saveGlazingPlans(plans);
      persistGlazingPlansToSupabase([updatedPlan]);
    }
  },

  updateGlazingPlanTime(id: string, newExpectedTime: number) {
    const plans = this.getGlazingPlans();
    const planIndex = plans.findIndex(p => p.id === id);
    if (planIndex !== -1) {
      const plan = plans[planIndex];
      const oldCompletion = plan.expectedCompletionTime || plan.targetCompletionTime;
      const duration = (plan.plannedStartTime && oldCompletion) ? (oldCompletion - plan.plannedStartTime) : 0;

      const updatedPlan: import('./types').GlazingPlan = {
        ...plan,
        expectedCompletionTime: newExpectedTime,
        targetCompletionTime: newExpectedTime,
        plannedStartTime: (duration > 0 && newExpectedTime > duration) ? (newExpectedTime - duration) : (plan.plannedStartTime || newExpectedTime)
      };

      plans[planIndex] = updatedPlan;
      this.saveGlazingPlans(plans);
      persistGlazingPlansToSupabase([updatedPlan]);
      return updatedPlan;
    }
    return null;
  },

  getInventory(): InventoryItem[] {
    const rawData = getCached(STORAGE_KEYS.INVENTORY, () => {
      const data = localStorage.getItem(STORAGE_KEYS.INVENTORY);
      return data ? JSON.parse(data) : [];
    });

    // Auto-heal / repair inventory items where partId was incorrectly recorded as a PO ID
    let hasRepaired = false;
    const cleanInventory: InventoryItem[] = [];
    const pos = this.getProductionOrders();
    const parts = this.getParts();

    for (const item of rawData) {
      if (!item) continue;
      let targetPartId = item.partId;

      if (targetPartId && (targetPartId.startsWith('PO-') || targetPartId.startsWith('REPAIR-'))) {
        hasRepaired = true;
        const cleanPoSearch = targetPartId.replace(/\s*-\s*(CD|H|S|C|GLZ|OUT|IN)$/i, '').trim();
        const foundPo = pos.find(p => p.id === cleanPoSearch || p.id.startsWith(cleanPoSearch) || cleanPoSearch.startsWith(p.id));
        if (foundPo && foundPo.partId) {
          targetPartId = foundPo.partId;
        } else {
          // If PO not found, check if part catalog has a match or partId has part code
          const matchedCatalog = parts.find(p => cleanPoSearch.includes(p.id) || cleanPoSearch.includes(p.name));
          if (matchedCatalog) {
            targetPartId = matchedCatalog.id;
          }
        }
      }

      // Canonicalize partId by stripping stage suffixes (e.g. " - CD", " - H") to prevent split records
      if (targetPartId && !targetPartId.startsWith('GLZ-OUT-')) {
        const stripped = targetPartId.replace(/\s*-\s*(CD|H|S|C|GLZ|OUT|IN)$/i, '').trim();
        const catalogMatch = parts.find(p => p.id.toUpperCase() === stripped.toUpperCase() || p.name.toUpperCase().trim() === stripped.toUpperCase());
        if (catalogMatch && targetPartId !== catalogMatch.id) {
          targetPartId = catalogMatch.id;
          hasRepaired = true;
        } else if (stripped !== targetPartId) {
          targetPartId = stripped;
          hasRepaired = true;
        }
      }

      // Merge duplicate entries
      const existing = cleanInventory.find(i => 
        i.partId.toUpperCase().trim() === targetPartId.toUpperCase().trim() && 
        i.stageId === item.stageId && 
        i.location === item.location && 
        (i.originalPartId || '').toUpperCase().trim() === (item.originalPartId || '').toUpperCase().trim()
      );

      if (existing) {
        existing.quantity += item.quantity;
        existing.quantity = Math.round(existing.quantity * 10000) / 10000;
      } else {
        cleanInventory.push({ 
          ...item, 
          partId: targetPartId 
        });
      }
    }

    if (hasRepaired) {
      localStorage.setItem(STORAGE_KEYS.INVENTORY, JSON.stringify(cleanInventory));
      cache[STORAGE_KEYS.INVENTORY] = cleanInventory;
      return cleanInventory;
    }

    return [...cleanInventory];
  },

  getHiddenInventoryItems(): HiddenInventoryItem[] {
    return getCached(STORAGE_KEYS.HIDDEN_INVENTORY_PARTS, () => {
      const data = localStorage.getItem(STORAGE_KEYS.HIDDEN_INVENTORY_PARTS);
      return data ? JSON.parse(data) : [];
    });
  },

  saveHiddenInventoryItems(items: HiddenInventoryItem[]) {
    localStorage.setItem(STORAGE_KEYS.HIDDEN_INVENTORY_PARTS, JSON.stringify(items));
    cache[STORAGE_KEYS.HIDDEN_INVENTORY_PARTS] = items;
    queueConfigPersist(STORAGE_KEYS.HIDDEN_INVENTORY_PARTS, items);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('wip_data_updated'));
    }
  },

  isItemHidden(item: InventoryItem, hiddenList?: HiddenInventoryItem[]): boolean {
    if (!item) return false;
    const list = hiddenList || this.getHiddenInventoryItems();
    if (!list || list.length === 0) return false;
    const parts = this.getParts();
    return list.some(h => {
      if (h.stageId !== item.stageId) return false;
      if (h.location && h.location !== item.location) return false;
      if (h.originalPartId && item.originalPartId && h.originalPartId !== item.originalPartId) return false;
      return isSamePartOrVariant(h.partId, item.partId, parts);
    });
  },

  toggleHideInventoryItem(item: InventoryItem, currentUser?: UserAccount | null): boolean {
    const list = [...this.getHiddenInventoryItems()];
    const parts = this.getParts();
    const existingIdx = list.findIndex(h => 
      h.stageId === item.stageId &&
      h.location === item.location &&
      isSamePartOrVariant(h.partId, item.partId, parts) &&
      (!h.originalPartId || !item.originalPartId || h.originalPartId === item.originalPartId)
    );

    let isNowHidden: boolean;
    if (existingIdx >= 0) {
      list.splice(existingIdx, 1);
      isNowHidden = false;
    } else {
      list.push({
        stageId: item.stageId,
        location: item.location,
        partId: item.partId,
        originalPartId: item.originalPartId,
        hiddenAt: Date.now(),
        hiddenBy: currentUser?.username || 'admin'
      });
      isNowHidden = true;
    }
    this.saveHiddenInventoryItems(list);
    return isNowHidden;
  },

  unhideInventoryItem(partId: string, stageId: StageId, location: 'IN' | 'OUT' | 'DEFECT', originalPartId?: string): void {
    const list = this.getHiddenInventoryItems();
    const parts = this.getParts();
    const filtered = list.filter(h => !(
      h.stageId === stageId &&
      h.location === location &&
      isSamePartOrVariant(h.partId, partId, parts) &&
      (!h.originalPartId || !originalPartId || h.originalPartId === originalPartId)
    ));
    this.saveHiddenInventoryItems(filtered);
  },

  getTransactions(): Transaction[] {
    if (cache[STORAGE_KEYS.TRANSACTIONS]) {
      return [...cache[STORAGE_KEYS.TRANSACTIONS]];
    }
    return [];
  },

  clearReportCache(dateStr?: string) {
    clearReportCache(dateStr);
  },

  /**
   * 1. BÁO CÁO THEO TỪNG NGÀY TRONG QUÁ KHỨ (Xem chi tiết theo giờ của 1 ngày - Ảnh 1)
   * Query Supabase lấy dữ liệu từ 00:00:00 đến 23:59:59 của ngày dateStr.
   * Chọn lọc cột rõ ràng (.select(...), không SELECT *).
   * Dữ liệu chỉ xử lý và lưu tạm trên RAM / React State, TUYỆT ĐỐI KHÔNG lưu vào localStorage.
   */
  async fetchTransactionsForSingleDay(dateStr: string): Promise<{ transactions: Transaction[]; glazingLabels: Transaction[] }> {
    if (!dateStr) {
      return { transactions: [], glazingLabels: [] };
    }

    // Kiểm tra bộ nhớ cache (TTL 3 phút) để loại bỏ hoàn toàn các lượt gọi API trùng lặp
    const cached = singleDayTxCache.get(dateStr);
    if (cached && Date.now() < cached.expiry) {
      return cached.data;
    }

    const [y, m, d] = dateStr.split('-').map(Number);
    const startDateObj = new Date(`${dateStr}T00:00:00.000+07:00`);
    const nextDayUtc = new Date(Date.UTC(y, m - 1, d + 1));
    const nextDayStr = nextDayUtc.toISOString().slice(0, 10);
    // Ca Đêm của ngày dateStr kéo dài từ 19:00 ngày dateStr đến 06:00 sáng ngày hôm sau (d + 1)
    // Lấy đến 12:00 trưa ngày hôm sau theo giờ +07:00 để bao gồm trọn vẹn Ca Đêm
    const endDateObj = new Date(`${nextDayStr}T12:00:00.000+07:00`);
    const startMs = startDateObj.getTime();
    const endMs = endDateObj.getTime();

    if (!isSupabaseConfigured) {
      const localTxs = this.getTransactions().filter(t => t.timestamp >= startMs && t.timestamp <= endMs);
      const localLabels = this.getLabels().filter(l => l.timestamp >= startMs && l.timestamp <= endMs && l.type === 'STAGE_OUT' && l.stageId === 'GLAZING');
      return { transactions: localTxs, glazingLabels: localLabels };
    }

    try {
      const SELECTED_TX_COLUMNS = 'id, type, part_id, part_name, original_part_id, quantity, stage_id, location, timestamp, qr_data, source_stage_id, target_stage_id, po_id, plan_id, printed, defect_reason, defect_category, kpi_recorded';
      const SELECTED_LABEL_COLUMNS = 'id, part_id, stage_id, quantity, timestamp, qr_data, metadata';

      const PAGE_SIZE = 1000;
      let from = 0;
      let allTxs: Transaction[] = [];
      let hasMore = true;

      while (hasMore) {
        const { data, error } = await supabase
          .from('wip_transactions')
          .select(SELECTED_TX_COLUMNS)
          .gte('timestamp', startMs)
          .lte('timestamp', endMs)
          .order('timestamp', { ascending: true })
          .range(from, from + PAGE_SIZE - 1);

        if (error) throw error;
        if (data && data.length > 0) {
          const mapped: Transaction[] = data.map((r: any) => ({
            id: r.id,
            type: r.type,
            partId: r.part_id,
            partName: r.part_name || undefined,
            originalPartId: r.original_part_id || undefined,
            quantity: Number(r.quantity) || 0,
            stageId: r.stage_id,
            location: r.location || undefined,
            timestamp: Number(r.timestamp),
            qrData: r.qr_data || undefined,
            sourceStageId: r.source_stage_id || undefined,
            targetStageId: r.target_stage_id || undefined,
            poId: r.po_id || undefined,
            planId: r.plan_id || undefined,
            printed: Boolean(r.printed),
            defectReason: r.defect_reason || undefined,
            defectCategory: r.defect_category || undefined,
            kpiRecorded: Boolean(r.kpi_recorded)
          }));
          // Lọc bỏ mọi transaction nhãn in dán kính để đảm bảo không bị tính double vào NSLĐ
          const validTxs = mapped.filter(t => !(t.stageId === 'GLAZING' && (t.id?.startsWith('GLZ-') || t.id?.startsWith('LBL-') || t.qrData || (t.planId && t.printed))));
          allTxs.push(...validTxs);
          if (data.length < PAGE_SIZE) {
            hasMore = false;
          } else {
            from += PAGE_SIZE;
          }
        } else {
          hasMore = false;
        }
      }

      // Lấy nhãn dán kính trong ngày từ qr_labels
      let glazingLabels: Transaction[] = [];
      try {
        const { data: labelData, error: labelError } = await supabase
          .from('qr_labels')
          .select(SELECTED_LABEL_COLUMNS)
          .eq('stage_id', 'GLAZING')
          .gte('timestamp', startMs)
          .lte('timestamp', endMs)
          .order('timestamp', { ascending: true });

        if (!labelError && labelData) {
          glazingLabels = labelData.map((r: any) => {
            if (r.metadata && typeof r.metadata === 'object' && r.metadata.id) {
              return r.metadata;
            }
            return {
              id: r.id,
              type: 'STAGE_OUT',
              partId: r.part_id || '',
              quantity: Number(r.quantity) || 0,
              stageId: 'GLAZING',
              timestamp: Number(r.timestamp),
              qrData: r.qr_data || undefined
            };
          });
        }
      } catch (lErr) {
        console.warn('[Supabase Report] qr_labels query error:', lErr);
      }

      const result = { transactions: allTxs, glazingLabels };
      singleDayTxCache.set(dateStr, { data: result, expiry: Date.now() + 180000 });
      return result;
    } catch (err: any) {
      console.warn('[Supabase Report] fetchTransactionsForSingleDay fallback to local:', err?.message || err);
      const localTxs = this.getTransactions().filter(t => 
        t.timestamp >= startMs && t.timestamp <= endMs &&
        !(t.stageId === 'GLAZING' && (t.id?.startsWith('GLZ-') || t.id?.startsWith('LBL-') || t.qrData || (t.planId && t.printed)))
      );
      const localLabels = this.getLabels().filter(l => l.timestamp >= startMs && l.timestamp <= endMs && l.type === 'STAGE_OUT' && l.stageId === 'GLAZING');
      return { transactions: localTxs, glazingLabels: localLabels };
    }
  },

  /**
   * 2. BÁO CÁO THEO QUÃNG NGÀY (Tối đa 35 ngày gần nhất - Ảnh 2 & 3)
   * Validate khoảng cách startDate -> endDate không quá 35 ngày.
   * Query Supabase với .select(...) có chọn lọc cột rõ ràng, phân trang .range() nếu dữ liệu lớn.
   * Dữ liệu trả về chỉ lưu tạm trên RAM / React State, TUYỆT ĐỐI KHÔNG lưu vào localStorage.
   */
  async fetchTransactionsForDateRange(startDateStr: string, endDateStr: string): Promise<{ transactions: Transaction[]; glazingLabels: Transaction[] }> {
    if (!startDateStr || !endDateStr) {
      throw new Error('Vui lòng chọn đầy đủ Từ ngày và Đến ngày!');
    }

    // Kiểm tra bộ nhớ cache (TTL 3 phút) cho quãng ngày báo cáo
    const cacheKey = `${startDateStr}_${endDateStr}`;
    const cached = rangeTxCache.get(cacheKey);
    if (cached && Date.now() < cached.expiry) {
      return cached.data;
    }

    const bounds = getVNDateRangeBounds(startDateStr, endDateStr);
    const startMs = bounds.startMs;
    const endMs = bounds.endMs;

    if (isNaN(startMs) || isNaN(endMs)) {
      throw new Error('Ngày chọn không hợp lệ!');
    }
    if (startDateStr > endDateStr) {
      throw new Error('Từ ngày không được lớn hơn Đến ngày!');
    }

    // Validate khoảng cách tối đa 35 ngày gần nhất
    const diffDays = Math.ceil((endMs - startMs) / (1000 * 60 * 60 * 24));
    if (diffDays > 35) {
      throw new Error(`Khoảng thời gian đã chọn là ${diffDays} ngày. Hệ thống chỉ cho phép báo cáo tối đa 35 ngày gần nhất!`);
    }

    if (!isSupabaseConfigured) {
      const localTxs = this.getTransactions().filter(t => t.timestamp >= startMs && t.timestamp <= endMs);
      const localLabels = this.getLabels().filter(l => l.timestamp >= startMs && l.timestamp <= endMs && l.type === 'STAGE_OUT' && l.stageId === 'GLAZING');
      return { transactions: localTxs, glazingLabels: localLabels };
    }

    try {
      const SELECTED_TX_COLUMNS = 'id, type, part_id, part_name, original_part_id, quantity, stage_id, location, timestamp, qr_data, source_stage_id, target_stage_id, po_id, plan_id, printed, defect_reason, defect_category, kpi_recorded';
      const SELECTED_LABEL_COLUMNS = 'id, part_id, stage_id, quantity, timestamp, qr_data, metadata';

      const PAGE_SIZE = 1000;
      let from = 0;
      let allTxs: Transaction[] = [];
      let hasMore = true;

      while (hasMore) {
        const { data, error } = await supabase
          .from('wip_transactions')
          .select(SELECTED_TX_COLUMNS)
          .gte('timestamp', startMs)
          .lte('timestamp', endMs)
          .order('timestamp', { ascending: true })
          .range(from, from + PAGE_SIZE - 1);

        if (error) throw error;
        if (data && data.length > 0) {
          const mapped: Transaction[] = data.map((r: any) => ({
            id: r.id,
            type: r.type,
            partId: r.part_id,
            partName: r.part_name || undefined,
            originalPartId: r.original_part_id || undefined,
            quantity: Number(r.quantity) || 0,
            stageId: r.stage_id,
            location: r.location || undefined,
            timestamp: Number(r.timestamp),
            qrData: r.qr_data || undefined,
            sourceStageId: r.source_stage_id || undefined,
            targetStageId: r.target_stage_id || undefined,
            poId: r.po_id || undefined,
            planId: r.plan_id || undefined,
            printed: Boolean(r.printed),
            defectReason: r.defect_reason || undefined,
            defectCategory: r.defect_category || undefined,
            kpiRecorded: Boolean(r.kpi_recorded)
          }));
          // Lọc bỏ mọi transaction nhãn in dán kính để đảm bảo không bị tính double vào NSLĐ
          const validTxs = mapped.filter(t => !(t.stageId === 'GLAZING' && (t.id?.startsWith('GLZ-') || t.id?.startsWith('LBL-') || t.qrData || (t.planId && t.printed))));
          allTxs.push(...validTxs);
          if (data.length < PAGE_SIZE) {
            hasMore = false;
          } else {
            from += PAGE_SIZE;
          }
        } else {
          hasMore = false;
        }
      }

      // Lấy nhãn dán kính phân trang
      let fromLabel = 0;
      let allLabels: Transaction[] = [];
      let hasMoreLabels = true;
      while (hasMoreLabels) {
        const { data: labelData, error: labelError } = await supabase
          .from('qr_labels')
          .select(SELECTED_LABEL_COLUMNS)
          .eq('stage_id', 'GLAZING')
          .gte('timestamp', startMs)
          .lte('timestamp', endMs)
          .order('timestamp', { ascending: true })
          .range(fromLabel, fromLabel + PAGE_SIZE - 1);

        if (labelError) {
          hasMoreLabels = false;
          break;
        }
        if (labelData && labelData.length > 0) {
          const mappedLabels: Transaction[] = labelData.map((r: any) => {
            if (r.metadata && typeof r.metadata === 'object' && r.metadata.id) {
              return r.metadata;
            }
            return {
              id: r.id,
              type: 'STAGE_OUT',
              partId: r.part_id || '',
              quantity: Number(r.quantity) || 0,
              stageId: 'GLAZING',
              timestamp: Number(r.timestamp),
              qrData: r.qr_data || undefined
            };
          });
          allLabels.push(...mappedLabels);
          if (labelData.length < PAGE_SIZE) {
            hasMoreLabels = false;
          } else {
            fromLabel += PAGE_SIZE;
          }
        } else {
          hasMoreLabels = false;
        }
      }

      const result = { transactions: allTxs, glazingLabels: allLabels };
      rangeTxCache.set(cacheKey, { data: result, expiry: Date.now() + 180000 });
      return result;
    } catch (err: any) {
      console.warn('[Supabase Report] fetchTransactionsForDateRange fallback to local:', err?.message || err);
      const localTxs = this.getTransactions().filter(t => 
        t.timestamp >= startMs && t.timestamp <= endMs &&
        !(t.stageId === 'GLAZING' && (t.id?.startsWith('GLZ-') || t.id?.startsWith('LBL-') || t.qrData || (t.planId && t.printed)))
      );
      const localLabels = this.getLabels().filter(l => l.timestamp >= startMs && l.timestamp <= endMs && l.type === 'STAGE_OUT' && l.stageId === 'GLAZING');
      return { transactions: localTxs, glazingLabels: localLabels };
    }
  },

  isTodayTransactionsSynced(): boolean {
    return todayTransactionsSynced;
  },

  /**
   * 3. TRUY VẤN GIAO DỊCH XNT THEO TỪNG CÔNG ĐOẠN & QUÃNG NGÀY (+07:00)
   * - Tách biệt hoàn toàn khỏi luồng đồng bộ header.
   * - Chỉ lọc đúng công đoạn (stage_id hoặc source_stage_id) trong khoảng [00:00:00.000+07:00, 23:59:59.999+07:00].
   * - Nếu endDate < hôm nay, kéo thêm đến cuối ngày hôm nay (chỉ công đoạn đó) để đối soát Tồn cuối kỳ từ wip_inventory.
   * - Lưu cache theo cặp (stageId + startDate + endDate) suốt phiên làm việc.
   */
  async fetchStageXntTransactions(
    stageId: StageId,
    startDateStr: string,
    endDateStr: string,
    options?: { forceRefresh?: boolean }
  ): Promise<{ transactions: Transaction[]; startDate: string; endDate: string; fromCache: boolean }> {
    const bounds = getVNDateRangeBounds(startDateStr, endDateStr);
    const todayStr = getLocalTodayDateStr();
    const todayBounds = getVNDateRangeBounds(todayStr, todayStr);
    const cacheKey = `${stageId}__${bounds.startDate}__${bounds.endDate}`;

    if (!options?.forceRefresh) {
      const cached = stageXntSessionCache.get(cacheKey);
      if (cached) {
        return {
          transactions: cached.transactions,
          startDate: cached.startDate,
          endDate: cached.endDate,
          fromCache: true,
        };
      }

      // Nếu đang ở chế độ Trong ngày (Hôm nay) và vừa đồng bộ hôm nay về RAM -> dùng ngay không gọi thêm API
      if (bounds.startDate === todayStr && bounds.endDate === todayStr && todayTransactionsSynced) {
        const localToday = this.getTransactions().filter(t =>
          t &&
          t.timestamp >= bounds.startMs &&
          t.timestamp <= bounds.endMs &&
          (t.stageId === stageId || t.sourceStageId === stageId)
        );
        stageXntSessionCache.set(cacheKey, {
          transactions: localToday,
          startDate: bounds.startDate,
          endDate: bounds.endDate,
          fetchedAt: Date.now(),
        });
        return {
          transactions: localToday,
          startDate: bounds.startDate,
          endDate: bounds.endDate,
          fromCache: true,
        };
      }
    }

    const fetchEndMs = bounds.endDate < todayStr ? todayBounds.endMs : bounds.endMs;

    if (!isSupabaseConfigured) {
      const localFiltered = this.getTransactions().filter(t =>
        t &&
        t.timestamp >= bounds.startMs &&
        t.timestamp <= fetchEndMs &&
        (t.stageId === stageId || t.sourceStageId === stageId)
      );
      stageXntSessionCache.set(cacheKey, {
        transactions: localFiltered,
        startDate: bounds.startDate,
        endDate: bounds.endDate,
        fetchedAt: Date.now(),
      });
      return {
        transactions: localFiltered,
        startDate: bounds.startDate,
        endDate: bounds.endDate,
        fromCache: false,
      };
    }

    try {
      const XNT_TX_COLUMNS = 'id, type, part_id, part_name, original_part_id, quantity, stage_id, location, timestamp, qr_data, source_stage_id, target_stage_id, po_id, defect_reason, defect_category';
      const PAGE_SIZE = 1000;
      let from = 0;
      const allTxs: Transaction[] = [];

      while (true) {
        const { data, error } = await supabase
          .from('wip_transactions')
          .select(XNT_TX_COLUMNS)
          .or(`stage_id.eq.${stageId},source_stage_id.eq.${stageId}`)
          .gte('timestamp', bounds.startMs)
          .lte('timestamp', fetchEndMs)
          .order('timestamp', { ascending: false })
          .range(from, from + PAGE_SIZE - 1);

        if (error) throw error;
        if (!data || data.length === 0) break;

        for (const r of data as any[]) {
          allTxs.push({
            id: r.id,
            type: r.type,
            partId: r.part_id,
            partName: r.part_name || undefined,
            originalPartId: r.original_part_id || undefined,
            quantity: Number(r.quantity) || 0,
            stageId: r.stage_id,
            location: r.location || undefined,
            timestamp: Number(r.timestamp),
            qrData: r.qr_data || undefined,
            sourceStageId: r.source_stage_id || undefined,
            targetStageId: r.target_stage_id || undefined,
            poId: r.po_id || undefined,
            defectReason: r.defect_reason || undefined,
            defectCategory: r.defect_category || undefined,
          });
        }

        if (data.length < PAGE_SIZE) break;
        from += PAGE_SIZE;
        if (from >= 50000) break;
      }

      // Gộp thêm giao dịch nội bộ vừa phát sinh tại máy trạm chưa kịp đẩy nếu cùng quãng ngày hôm nay
      if (bounds.endDate >= todayStr) {
        const txMap = new Map<string, Transaction>();
        allTxs.forEach(t => txMap.set(t.id, t));
        this.getTransactions().forEach(t => {
          if (
            t &&
            t.timestamp >= bounds.startMs &&
            t.timestamp <= fetchEndMs &&
            (t.stageId === stageId || t.sourceStageId === stageId) &&
            !txMap.has(t.id)
          ) {
            txMap.set(t.id, t);
          }
        });
        const merged = Array.from(txMap.values()).sort((a, b) => b.timestamp - a.timestamp);
        stageXntSessionCache.set(cacheKey, {
          transactions: merged,
          startDate: bounds.startDate,
          endDate: bounds.endDate,
          fetchedAt: Date.now(),
        });
        return {
          transactions: merged,
          startDate: bounds.startDate,
          endDate: bounds.endDate,
          fromCache: false,
        };
      }

      stageXntSessionCache.set(cacheKey, {
        transactions: allTxs,
        startDate: bounds.startDate,
        endDate: bounds.endDate,
        fetchedAt: Date.now(),
      });
      return {
        transactions: allTxs,
        startDate: bounds.startDate,
        endDate: bounds.endDate,
        fromCache: false,
      };
    } catch (err: any) {
      console.warn('[Supabase XNT] fetchStageXntTransactions fallback to local:', err?.message || err);
      const localFiltered = this.getTransactions().filter(t =>
        t &&
        t.timestamp >= bounds.startMs &&
        t.timestamp <= fetchEndMs &&
        (t.stageId === stageId || t.sourceStageId === stageId)
      );
      return {
        transactions: localFiltered,
        startDate: bounds.startDate,
        endDate: bounds.endDate,
        fromCache: false,
      };
    }
  },

  /**
   * 4. TRUY VẤN GỌN TUỔI TỒN LINH KIỆN THEO TỪNG CÔNG ĐOẠN (36 NGÀY, CACHE THEO PHIÊN)
   * - Chỉ tải 8 cột nhẹ (không kéo qr_data, po_id, part_name, ghi chú) cho đúng 1 công đoạn đang mở.
   * - Giúp tính chính xác FIFO tuổi tồn kho IN / OUT / KHO_NG / Phế liệu mà không làm nặng nút đồng bộ header.
   */
  async fetchStageInventoryAgeTransactions(stageId: StageId, forceRefresh: boolean = false): Promise<Transaction[]> {
    if (!forceRefresh) {
      const cachedAge = stageAgeTxSessionCache.get(stageId);
      if (cachedAge) return cachedAge;

      // Nếu XNT đã tải dải >= 35 ngày cho công đoạn này thì tận dụng luôn (0 query)
      const past34 = getPastDateStrVN(34);
      const todayStr = getLocalTodayDateStr();
      for (const entry of stageXntSessionCache.values()) {
        if (
          entry.transactions.length > 0 &&
          entry.startDate <= past34 &&
          entry.endDate >= todayStr &&
          entry.transactions.some(t => t.stageId === stageId)
        ) {
          const reused = entry.transactions.filter(
            t => t.stageId === stageId && (t.type === 'STAGE_IN' || t.type === 'STAGE_OUT' || t.type === 'DEFECT')
          );
          stageAgeTxSessionCache.set(stageId, reused);
          return reused;
        }
      }
    }

    const cutoffMs = Date.now() - 36 * 24 * 60 * 60 * 1000;
    const localStageTxs = this.getTransactions().filter(
      t => t && t.stageId === stageId && t.timestamp >= cutoffMs && (t.type === 'STAGE_IN' || t.type === 'STAGE_OUT' || t.type === 'DEFECT')
    );

    if (!isSupabaseConfigured) {
      stageAgeTxSessionCache.set(stageId, localStageTxs);
      return localStageTxs;
    }

    try {
      const AGE_COLUMNS = 'id, type, part_id, original_part_id, quantity, stage_id, location, timestamp';
      const PAGE_SIZE = 1000;
      let from = 0;
      const fetched: Transaction[] = [];

      while (true) {
        const { data, error } = await supabase
          .from('wip_transactions')
          .select(AGE_COLUMNS)
          .eq('stage_id', stageId)
          .in('type', ['STAGE_IN', 'STAGE_OUT', 'DEFECT'])
          .gte('timestamp', cutoffMs)
          .order('timestamp', { ascending: false })
          .range(from, from + PAGE_SIZE - 1);

        if (error) throw error;
        if (!data || data.length === 0) break;

        for (const r of data as any[]) {
          fetched.push({
            id: r.id,
            type: r.type,
            partId: r.part_id,
            originalPartId: r.original_part_id || undefined,
            quantity: Number(r.quantity) || 0,
            stageId: r.stage_id,
            location: r.location || undefined,
            timestamp: Number(r.timestamp),
          });
        }

        if (data.length < PAGE_SIZE) break;
        from += PAGE_SIZE;
        if (from >= 20000) break;
      }

      const txMap = new Map<string, Transaction>();
      fetched.forEach(t => txMap.set(t.id, t));
      localStageTxs.forEach(t => { if (!txMap.has(t.id)) txMap.set(t.id, t); });
      const merged = Array.from(txMap.values()).sort((a, b) => b.timestamp - a.timestamp);
      stageAgeTxSessionCache.set(stageId, merged);
      return merged;
    } catch (err: any) {
      console.warn('[Supabase Age] fetchStageInventoryAgeTransactions fallback to local:', err?.message || err);
      return localStageTxs;
    }
  },

  saveInventory(inventory: InventoryItem[]) {
    localStorage.setItem(STORAGE_KEYS.INVENTORY, JSON.stringify(inventory));
    cache[STORAGE_KEYS.INVENTORY] = inventory;
    // WRITE-THROUGH ONLY: Không tự động push toàn bộ mảng inventory lên Cloud!
  },

  get35DayChartSummary(): Chart35DaySummaryItem[] {
    return getCached(STORAGE_KEYS.CHART_35D_SUMMARY, () => {
      const data = localStorage.getItem(STORAGE_KEYS.CHART_35D_SUMMARY);
      return data ? JSON.parse(data) : [];
    });
  },

  rebuild35DaySummary(txs?: Transaction[]): Chart35DaySummaryItem[] {
    const sourceTxs = txs || cache[STORAGE_KEYS.TRANSACTIONS] || [];
    const laserHSQDMap = new Map<string, number>(this.getLaserHSQD().map(n => [n.partId.toUpperCase(), n.hsqd]));
    const bwHSQDMap = new Map<string, number>(this.getBendingWeldingHSQD().map(n => [n.partId.toUpperCase(), n.hsqd]));
    const paintingHSQDMap = new Map<string, number>(this.getPaintingHSQD().map(n => [n.partId.toUpperCase(), n.hsqd]));
    const glazingStageHSQDMap = new Map<string, number>(this.getGlazingStageHSQD().map(n => [n.partId.toUpperCase(), n.hsqd]));

    const summaryList: Chart35DaySummaryItem[] = [];
    const now = new Date();

    for (let daysAgo = 34; daysAgo >= 0; daysAgo--) {
      const d = new Date(now);
      d.setDate(d.getDate() - daysAgo);
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      const dateStr = `${y}-${m}-${day}`;

      const startMs = new Date(y, Number(m) - 1, Number(day), 0, 0, 0, 0).getTime();
      const endMs = new Date(y, Number(m) - 1, Number(day), 23, 59, 59, 999).getTime();

      const dayTxs = sourceTxs.filter(t => t && t.timestamp >= startMs && t.timestamp <= endMs);

      const stagesResult: Chart35DaySummaryItem['stages'] = {};

      (['LASER', 'BENDING', 'WELDING', 'PAINTING', 'GLAZING'] as StageId[]).forEach(stage => {
        const stageTxs = dayTxs.filter(t => {
          if (t.stageId !== stage || (t.type !== 'STAGE_OUT' && t.type !== 'EXPORT')) return false;
          if (stage === 'GLAZING' && (t.id?.startsWith('GLZ-') || t.id?.startsWith('LBL-') || (t as any).qrData || (t.planId && (t as any).printed))) return false;
          return true;
        });
        let produced = 0;
        let spqd = 0;

        stageTxs.forEach(t => {
          const qty = Number(t.quantity) || 0;
          produced += qty;
          const pid = (t.partId || '').toUpperCase();
          if (stage === 'LASER') {
            spqd += qty * Number(laserHSQDMap.get(pid) || 1);
          } else if (stage === 'BENDING' || stage === 'WELDING') {
            spqd += qty * Number(bwHSQDMap.get(pid) || 1);
          } else if (stage === 'PAINTING') {
            spqd += qty * Number(paintingHSQDMap.get(pid) || 1);
          } else if (stage === 'GLAZING') {
            spqd += qty * Number(glazingStageHSQDMap.get(pid) || 1);
          } else {
            spqd += qty;
          }
        });

        const workers = this.getDailyStagePeopleAverage(stage, dateStr) || 0;
        const normPerShift = stage === 'LASER' ? 120 : (stage === 'BENDING' ? 226 : (stage === 'WELDING' ? 90 : (stage === 'PAINTING' ? 226 : 226)));
        const nsld = workers > 0 ? Math.round((spqd / (workers * normPerShift)) * 100) : 0;

        stagesResult[stage] = {
          produced: Math.round(produced * 10) / 10,
          spqd: Math.round(spqd * 10) / 10,
          workers,
          nsld
        };
      });

      const totalMechanicalSPQD = (stagesResult.PAINTING?.spqd || 0) + (stagesResult.GLAZING?.spqd || 0);
      const mandays = this.getDailyTotalMandays(dateStr) || 0;
      const mechanicalNSLD = mandays > 0 ? Math.round((totalMechanicalSPQD / (mandays * 28.3)) * 100) : 0;

      stagesResult.MECHANICAL = {
        produced: Math.round(((stagesResult.PAINTING?.produced || 0) + (stagesResult.GLAZING?.produced || 0)) * 10) / 10,
        spqd: Math.round(totalMechanicalSPQD * 10) / 10,
        workers: Math.round(mandays),
        nsld: mechanicalNSLD
      };

      summaryList.push({
        date: dateStr,
        totalSPQD: Math.round(totalMechanicalSPQD * 10) / 10,
        mandays: Math.round(mandays * 10) / 10,
        stages: stagesResult
      });
    }

    try {
      localStorage.setItem(STORAGE_KEYS.CHART_35D_SUMMARY, JSON.stringify(summaryList));
    } catch (e) {
      console.warn('[Storage] Error caching 35d summary:', e);
    }
    cache[STORAGE_KEYS.CHART_35D_SUMMARY] = summaryList;
    return summaryList;
  },

  saveTransactions(transactions: Transaction[]) {
    const cutoff = Date.now() - 35 * 24 * 60 * 60 * 1000;
    const filtered = transactions.filter((t: any) => t && t.timestamp && t.timestamp >= cutoff);
    cache[STORAGE_KEYS.TRANSACTIONS] = filtered;
    try {
      localStorage.removeItem(STORAGE_KEYS.TRANSACTIONS);
      localStorage.removeItem('wip_transactions');
    } catch {}
    if (filtered.length > 0 && filtered[0]?.id) {
      queueTransactionInsert(filtered[0]);
    }
    this.rebuild35DaySummary(filtered);
  },

  saveLabels(labels: Transaction[]) {
    // Store QR labels within the last 3 days
    const cutoff = Date.now() - LABEL_RETENTION_MS;
    const filtered = labels.filter(l => l && l.timestamp && l.timestamp >= cutoff);
    cache['wip_labels'] = filtered;
    try {
      localStorage.setItem('wip_labels', JSON.stringify(filtered));
    } catch (e) {
      // Nếu đầy localStorage quota, giữ các nhãn mới nhất trong localStorage để không lỗi khi in
      try {
        localStorage.setItem('wip_labels', JSON.stringify(filtered.slice(0, 300)));
      } catch {}
    }
  },

  getLabels(): Transaction[] {
    const data = getCached('wip_labels', () => {
      const data = localStorage.getItem('wip_labels');
      let parsed = data ? JSON.parse(data) : [];
      // Keep QR labels created within the last 3 days
      const cutoff = Date.now() - LABEL_RETENTION_MS;
      const initialLength = parsed.length;
      parsed = parsed.filter((t: any) => t && t.timestamp && t.timestamp >= cutoff);
      if (parsed.length !== initialLength) {
        try {
          localStorage.setItem('wip_labels', JSON.stringify(parsed));
        } catch {}
      }
      return parsed;
    });
    return [...data];
  },

  saveLabel(label: Transaction) {
    const cutoff = Date.now() - LABEL_RETENTION_MS;
    const existing = this.getLabels().filter(l => l && l.timestamp && l.timestamp >= cutoff && l.id !== label.id);
    const labels = [label, ...existing];
    cache['wip_labels'] = labels;
    try {
      localStorage.setItem('wip_labels', JSON.stringify(labels));
    } catch {
      try {
        localStorage.setItem('wip_labels', JSON.stringify(labels.slice(0, 300)));
      } catch {}
    }
    queueLabelInsert(label);
  },

  deleteLabel(id: string) {
    const cutoff = Date.now() - LABEL_RETENTION_MS;
    const labels = this.getLabels().filter(l => l.id !== id && l.timestamp >= cutoff);
    cache['wip_labels'] = labels;
    try {
      localStorage.setItem('wip_labels', JSON.stringify(labels));
    } catch {}
    deleteLabelFromSupabase(id);
  },

  markLabelAsPrinted(id: string) {
    return this.setTransactionPrinted(id, true);
  },

  rollbackTransaction(txId: string) {
    const transactions = this.getTransactions();
    const txIndex = transactions.findIndex(t => t.id === txId);
    
    if (txIndex === -1) {
      // Check labels if not in transactions
      const labels = this.getLabels();
      const label = labels.find(l => l.id === txId);
      if (!label) return;
      
      // Rollback logic for label (Export)
      // 1. Add back to inventory (OUT location is "OK" stock for the stage) (Only if it's not a Quick Print label which doesn't deduct inventory)
      if (!label.planId) {
        this.updateInventory(label.partId, label.stageId, 'OUT', label.quantity);
      }
      
      // 2. Update PO exportedQuantity if label has poId
      if (label.poId) {
        const pos = this.getProductionOrders();
        const po = pos.find(p => p.id === label.poId);
        if (po) {
          po.exportedQuantity = Math.max(0, (po.exportedQuantity || 0) - label.quantity);
          po.status = 'IN_PROGRESS';
          po.completedAt = undefined;
          
          if (po.masterPoId) {
            const masterPo = pos.find(p => p.id === po.masterPoId);
            if (masterPo) {
              masterPo.status = 'IN_PROGRESS';
              masterPo.completedAt = undefined;
            }
          }
          this.saveProductionOrders(pos);
          const masterPo = po.masterPoId ? pos.find(p => p.id === po.masterPoId) : undefined;
          persistProductionOrdersToSupabase([po, masterPo].filter(Boolean) as ProductionOrder[]);
        }
      }
      
      // Rollback Glazing Plan progress if planId exists
      if (label.planId) {
        const plans = this.getGlazingPlans();
        const planIndex = plans.findIndex(p => p.id === label.planId);
        if (planIndex > -1) {
          const plan = plans[planIndex];
          if (plan.producedQuantities && plan.producedQuantities[label.partId]) {
            plan.producedQuantities[label.partId] = Math.max(0, plan.producedQuantities[label.partId] - label.quantity);
          }
          plan.status = 'IN_PROGRESS';
          this.saveGlazingPlans(plans);
          persistGlazingPlansToSupabase([plan]);
        }
      }

      this.deleteLabel(txId);
      return;
    }

    const tx = transactions[txIndex];
    
    // Rollback for standard transactions (STAGE_IN / STAGE_OUT)
    // 1. Revert inventory
    if (tx.type === 'STAGE_IN') {
      // If it was an inbound, deduct from inventory
      this.updateInventory(tx.partId, tx.stageId, tx.location || 'IN', -tx.quantity, tx.originalPartId);
      
      // If it updated producedQuantity (usually for OUT location inbound)
      if (tx.location === 'OUT' && tx.poId) {
        const pos = this.getProductionOrders();
        const po = pos.find(p => p.id === tx.poId);
        if (po) {
          po.producedQuantity = Math.max(0, po.producedQuantity - tx.quantity);
          po.status = 'IN_PROGRESS';
          po.completedAt = undefined;

          if (po.masterPoId) {
            const masterPo = pos.find(p => p.id === po.masterPoId);
            if (masterPo) {
              masterPo.status = 'IN_PROGRESS';
              masterPo.completedAt = undefined;
            }
          }
          this.saveProductionOrders(pos);
          const masterPo = po.masterPoId ? pos.find(p => p.id === po.masterPoId) : undefined;
          persistProductionOrdersToSupabase([po, masterPo].filter(Boolean) as ProductionOrder[]);
        }
      }
    } else if (tx.type === 'STAGE_OUT' || tx.type === 'DISPOSAL') {
      // If it was an outbound/disposal, add back to inventory
      this.updateInventory(tx.partId, tx.stageId, tx.location || 'OUT', tx.quantity, tx.originalPartId);

      // Rollback PO progress for STAGE_OUT
      if (tx.type === 'STAGE_OUT' && tx.poId) {
        const pos = this.getProductionOrders();
        const po = pos.find(p => p.id === tx.poId);
        if (po) {
          if (tx.location === 'IN') {
            // Rollback Move In -> Out (increased producedQty)
            po.producedQuantity = Math.max(0, po.producedQuantity - tx.quantity);
          } else if (tx.location === 'OUT') {
            // Rollback Export (increased exportedQty)
            po.exportedQuantity = Math.max(0, (po.exportedQuantity || 0) - tx.quantity);
            // If producedQuantity was automatically bumped to match exportedQty, pull it back too
            if (po.producedQuantity > po.exportedQuantity) {
               // We only pull back if it's likely it was bumped
               // A better way is to check the transaction history, but staying simple:
               // If producedQuantity == exportedQuantity (after subtracting), then it was likely synced
            }
            // Simple heuristic: if we were at 100/100 and rollback 100 export, go to 0/0
            if (po.producedQuantity > po.exportedQuantity + tx.quantity * 0.1) { 
               // If there was significantly more produced than exported, keep produced as is?
               // Actually, let's just match them if produced was only driven by export
               po.producedQuantity = Math.max(po.exportedQuantity, po.producedQuantity - tx.quantity);
            } else {
               po.producedQuantity = Math.max(0, po.producedQuantity - tx.quantity);
            }
          }
          po.status = 'IN_PROGRESS';
          po.completedAt = undefined;
          
          if (po.masterPoId) {
            const masterPo = pos.find(p => p.id === po.masterPoId);
            if (masterPo) {
              masterPo.status = 'IN_PROGRESS';
              masterPo.completedAt = undefined;
            }
          }
          this.saveProductionOrders(pos);
          const masterPo = po.masterPoId ? pos.find(p => p.id === po.masterPoId) : undefined;
          persistProductionOrdersToSupabase([po, masterPo].filter(Boolean) as ProductionOrder[]);
        }
      }
    }

    // Remove from transactions
    transactions.splice(txIndex, 1);
    this.saveTransactions(transactions);
    
    // Also remove any related labels if exist
    this.deleteLabel(txId);
  },

  getEffectivePartId(partId: string, stageId: StageId, poId?: string): string {
    if (!partId) return '';
    
    const cacheKey = `${partId}|${stageId}|${poId || ''}`;
    if (effectivePartIdCache.has(cacheKey)) {
      return effectivePartIdCache.get(cacheKey)!;
    }

    const transformationsList = this.getTransformations();
    const stageTransformations = transformationsList.filter(t => t.targetStageId === stageId);
    if (stageTransformations.length === 0) {
      effectivePartIdCache.set(cacheKey, partId);
      return partId;
    }

    const std = (s: string) => s ? s.normalize('NFC').trim() : '';
    const inputStd = std(partId);
    const inputUpper = inputStd.toUpperCase();

    // Lấy thông tin từ danh mục để có Tên đầy đủ (vì Quy tắc thường lưu theo Tên)
    const parts = this.getParts();
    const partInCatalog = parts.find(p => p.id === partId || p.name === partId);
    const partIdInCatalog = partInCatalog ? std(partInCatalog.id) : '';
    const partNameInCatalog = partInCatalog ? std(partInCatalog.name) : '';

    let candidates = stageTransformations.filter(t => {
      const sId = std(t.sourcePartId);
      const sIdUpper = sId.toUpperCase();
      
      // 1. So khớp trực tiếp với chuỗi đầu vào
      if (sId === inputStd || sIdUpper === inputUpper) return true;
      
      // 2. So khớp với ID hoặc Tên từ danh mục linh kiện
      if (partIdInCatalog && (sId === partIdInCatalog || sIdUpper === partIdInCatalog.toUpperCase())) return true;
      if (partNameInCatalog && (sId === partNameInCatalog || sIdUpper === partNameInCatalog.toUpperCase())) return true;

      // 3. Chuẩn hóa nâng cao (bỏ tiền tố, hậu tố nhiễu)
      const normalize = (str: string) => {
        let res = str.toUpperCase().normalize('NFC');
        res = res.replace(/^(TẤM|CHI TIẾT|PHỤ TÙNG|BẢN|KHO|THÀNH PHẨM|L-)\s+/g, '');
        res = res.replace(/\s*-\s*(CD|H|C|P|G|W|B|L)$/g, ''); 
        return res.split(' (')[0].split('(')[0].trim();
      };
      
      const normRule = normalize(sId);
      if (normRule === normalize(inputStd)) return true;
      if (partNameInCatalog && normRule === normalize(partNameInCatalog)) return true;

      return false;
    });

    if (candidates.length === 0) {
      effectivePartIdCache.set(cacheKey, partId);
      return partId;
    }

    let bestMatch = candidates[0];
    if (poId) {
      const orders = this.getProductionOrders();
      const po = orders.find(p => p.id === poId);
      const parentPoId = po?.masterPoId || poId;
      const modelPo = orders.find(p => p.id === parentPoId);
      
      if (modelPo) {
        const modelId = modelPo.partId.toUpperCase();
        const modelMatch = candidates.find(t => 
          t.applicableModel && 
          (modelId === t.applicableModel.trim().toUpperCase() || modelId.includes(t.applicableModel.trim().toUpperCase()))
        );
        if (modelMatch) bestMatch = modelMatch;
      }
    } else {
      const generic = candidates.find(t => !t.applicableModel || t.applicableModel.trim() === '');
      if (generic) bestMatch = generic;
    }

    const targetPartIdStr = bestMatch.targetPartId;
    // Map targetPartIdStr to catalog ID if catalog has it
    const upperTargetStr = targetPartIdStr.toUpperCase().normalize('NFC').replace(/\s+/g, '');
    const targetCatalogPart = parts.find(p => {
      const pId = p.id.toUpperCase();
      const pName = p.name.toUpperCase();
      if (p.id === targetPartIdStr || p.name === targetPartIdStr || pId === targetPartIdStr.toUpperCase() || pName === targetPartIdStr.toUpperCase()) return true;
      
      const combined1 = (pName + pId).normalize('NFC').replace(/\s+/g, '');
      const combined2 = (pId + pName).normalize('NFC').replace(/\s+/g, '');
      if (upperTargetStr === combined1 || upperTargetStr === combined2) return true;
      
      return false;
    });
    const finalResult = targetCatalogPart ? targetCatalogPart.id : targetPartIdStr;
    effectivePartIdCache.set(cacheKey, finalResult);
    return finalResult;
  },

  async setAbsoluteInventory(partId: string, stageId: StageId, location: 'IN' | 'OUT' | 'DEFECT', newQuantity: number) {
    if (newQuantity <= 0) {
      await this.deleteInventoryItem(partId, stageId, location);
      return;
    }

    const inventory = this.getInventory();
    const parts = this.getParts();
    const { baseId, catalogId } = getPartVariants(partId, parts);
    const canonicalPartId = catalogId || baseId || partId.trim();

    // Remove all existing matching entries across all variants
    const newInventory = inventory.filter(item => {
      const matchesPart = isSamePartOrVariant(item.partId, partId, parts);
      return !(matchesPart && item.stageId === stageId && item.location === location);
    });

    const itemToSave: InventoryItem = {
      partId: canonicalPartId,
      stageId,
      location,
      quantity: Math.round(Number(newQuantity) * 10000) / 10000,
      lastUpdated: Date.now()
    };
    newInventory.push(itemToSave);

    this.saveInventory(newInventory);
    await persistSingleInventoryItemToSupabase(itemToSave);
  },

  async updateInventory(partId: string, stageId: StageId, location: 'IN' | 'OUT' | 'DEFECT', delta: number, originalPartId?: string) {
    // Guard: Prevent saving PO IDs as inventory part IDs
    if (partId && (partId.startsWith('PO-') || partId.startsWith('REPAIR-'))) {
      const pos = this.getProductionOrders();
      const cleanPoSearch = partId.replace(/\s*-\s*(CD|H|S|C|GLZ|OUT|IN)$/i, '').trim();
      const poObj = pos.find(p => p.id === cleanPoSearch || p.id.startsWith(cleanPoSearch) || cleanPoSearch.startsWith(p.id));
      if (poObj && poObj.partId) {
        partId = poObj.partId;
      }
    }

    const inventory = this.getInventory();
    const parts = this.getParts();
    const { baseId, catalogId } = getPartVariants(partId, parts);
    const targetId = catalogId || baseId || partId.trim();

    const origVariants = originalPartId ? getPartVariants(originalPartId, parts) : null;
    const targetOrigId = origVariants?.catalogId || origVariants?.baseId || (originalPartId?.trim() || '');

    const index = inventory.findIndex(
      (item) => {
        const matchesPart = isSamePartOrVariant(item.partId, partId, parts);
        return matchesPart && item.stageId === stageId && item.location === location;
      }
    );

    let itemToSave: InventoryItem | null = null;
    if (index >= 0) {
      const oldQty = inventory[index].quantity;
      inventory[index].quantity += delta;
      inventory[index].quantity = Math.round(inventory[index].quantity * 10000) / 10000;
      if (inventory[index].quantity < 0) inventory[index].quantity = 0;
      inventory[index].partId = targetId; 
      if (targetOrigId) inventory[index].originalPartId = targetOrigId;
      if (delta > 0 && oldQty <= 0) {
        inventory[index].lastUpdated = Date.now();
      } else if (!inventory[index].lastUpdated) {
        inventory[index].lastUpdated = Date.now();
      }
      itemToSave = inventory[index];
    } else {
      if (delta > 0) {
        itemToSave = { 
          partId: targetId, 
          originalPartId: targetOrigId || undefined,
          stageId, 
          location, 
          quantity: Math.max(0, delta),
          lastUpdated: Date.now()
        };
        inventory.push(itemToSave);
      }
    }

    this.saveInventory(inventory);
    if (itemToSave) {
      if (itemToSave.quantity <= 0) {
        await deleteInventoryFromSupabase(partId, stageId, location, originalPartId);
      } else {
        await persistSingleInventoryItemToSupabase(itemToSave);
      }
    }
  },

  async setInventoryQuantity(partId: string, stageId: StageId, location: 'IN' | 'OUT' | 'DEFECT', quantity: number, originalPartId?: string) {
    if (quantity <= 0) {
      await this.deleteInventoryItem(partId, stageId, location, originalPartId);
      return;
    }

    const inventory = this.getInventory();
    const parts = this.getParts();
    const { baseId, catalogId } = getPartVariants(partId, parts);
    const canonicalPartId = catalogId || baseId || partId.trim();

    const origVariants = originalPartId ? getPartVariants(originalPartId, parts) : null;
    const cleanOrigId = origVariants?.catalogId || origVariants?.baseId || (originalPartId?.trim() || '');

    // 1. Remove all old/duplicate variant entries in local state for this part at this stage & location
    const newInventory = inventory.filter(item => {
      const matchesPart = isSamePartOrVariant(item.partId, partId, parts);
      return !(matchesPart && item.stageId === stageId && item.location === location);
    });

    const itemToSave: InventoryItem = {
      partId: canonicalPartId,
      originalPartId: cleanOrigId || undefined,
      stageId,
      location,
      quantity: Math.round(Number(quantity) * 10000) / 10000,
      lastUpdated: Date.now()
    };
    newInventory.push(itemToSave);

    this.saveInventory(newInventory);
    await persistSingleInventoryItemToSupabase(itemToSave);
  },

  async deleteInventoryItem(partId: string, stageId: StageId, location: 'IN' | 'OUT' | 'DEFECT', originalPartId?: string) {
    const inventory = this.getInventory();
    const parts = this.getParts();

    const filtered = inventory.filter(
      (item) => {
        const matchesPart = isSamePartOrVariant(item.partId, partId, parts);
        return !(matchesPart && item.stageId === stageId && item.location === location);
      }
    );
    this.saveInventory(filtered);
    clearCache(STORAGE_KEYS.INVENTORY);
    await deleteInventoryFromSupabase(partId, stageId, location, originalPartId);
  },

  applyBOMDeduction(partId: string, stageId: StageId, quantity: number, poId?: string) {
    const parts = this.getParts();
    // Strip suffixes added by display logic (e.g., " - CD", " - H") to ensure BOM lookups match the original part ID
    const cleanId = partId.startsWith('GLZ-OUT-') ? partId : partId.split(' - ')[0];

    let currentModelId: string | undefined;
    if (poId) {
      const parentPoId = this.getProductionOrders().find(p => p.id === poId)?.masterPoId || poId;
      currentModelId = this.getProductionOrders().find(p => p.id === parentPoId)?.partId;
    }
    
    // Laser stage specific logic (BOM V1):
    // Deduct Level 3 parts from Laser IN based on BOM when Level 2 is produced
    if (stageId === 'LASER') {
      const bom = this.getBOM();
      const cleanPartStr = (s: string): string => {
        if (!s) return '';
        let str = s.normalize('NFC').trim().toUpperCase();
        str = str.replace(/\s*-\s*(H|CD|S|C|GLZ|OUT|IN)$/i, '');
        str = str.replace(/-(H|CD|S|C|GLZ|OUT|IN)$/i, '');
        return str.trim();
      };

      const cleanTargetId = cleanPartStr(cleanId);

      // Find matching BOM V1 definition for this child part using flexible/variant matching
      const bomDef = bom.find(b => {
        if (!b || !b.childPartId) return false;
        const bChildClean = cleanPartStr(b.childPartId);
        if (bChildClean === cleanTargetId) return true;
        if (isSamePartOrVariant(b.childPartId, cleanId, parts)) return true;
        const pMatch = parts.find(p => cleanPartStr(p.id) === cleanTargetId || cleanPartStr(p.name) === cleanTargetId);
        if (pMatch && isSamePartOrVariant(b.childPartId, pMatch.id, parts)) return true;
        return false;
      });
      
      if (bomDef) {
        const componentWeight = Number(bomDef.componentWeight) || 0;
        const scrapWeight = Number(bomDef.scrapWeight) || 0;
        const totalConsumption = quantity * (componentWeight + scrapWeight);
        const totalScrap = quantity * scrapWeight;
        
        const inventory = this.getInventory();
        const parentClean = cleanPartStr(bomDef.parentPartId);

        const matchingStocks = inventory.filter(i => {
          if (i.stageId !== 'LASER' || i.location !== 'IN') return false;
          const iClean = cleanPartStr(i.partId);
          if (iClean === parentClean) return true;
          if (isSamePartOrVariant(i.partId, bomDef.parentPartId, parts)) return true;
          return false;
        });
        const totalStock = matchingStocks.reduce((sum, i) => sum + i.quantity, 0);
        
        if (totalStock < totalConsumption) {
          const parentPart = parts.find(p => p.id === bomDef.parentPartId || isSamePartOrVariant(p.id, bomDef.parentPartId, parts));
          const parentDisplayName = parentPart?.name || bomDef.parentPartId;
          throw new Error(`Lỗi: Không đủ tồn kho ${parentDisplayName} tại LASER_IN. Cần ${totalConsumption.toFixed(4)} kg, hiện có ${totalStock} kg`);
        }
        
        let remainingToDeduct = totalConsumption;
        for (const stock of matchingStocks) {
          if (remainingToDeduct <= 0) break;
          const toTake = Math.min(stock.quantity, remainingToDeduct);
          this.updateInventory(stock.partId, 'LASER', 'IN', -toTake, stock.originalPartId);
          remainingToDeduct -= toTake;
        }
        const scrapPart = parts.find(p => p.id === 'PL-TON-SX' || p.name.toLowerCase().includes('phế liệu'));
        if (scrapPart) {
          this.updateInventory(scrapPart.id, 'LASER', 'OUT', totalScrap);
        }
      }
    }

    // Welding stage specific logic (BOM V2):
    if (stageId === 'WELDING') {
      const bomV2 = this.getBOMV2();
      if (bomV2 && bomV2.length > 0) {
        const cleanPartStr = (s: string): string => {
          if (!s) return '';
          let str = s.normalize('NFC').trim().toUpperCase();
          str = str.replace(/\s*-\s*(H|CD|S|C|GLZ|OUT|IN)$/i, '');
          str = str.replace(/-(H|CD|S|C|GLZ|OUT|IN)$/i, '');
          return str.trim();
        };

        const targetClean = cleanPartStr(cleanId) || cleanPartStr(partId);

        // Strict/Variant part matcher to prevent loose string inclusion false positives
        const isPartMatch = (strA: string, strB: string): boolean => {
          if (!strA || !strB) return false;
          if (isSamePartOrVariant(strA, strB, parts)) return true;
          const cA = cleanPartStr(strA);
          const cB = cleanPartStr(strB);
          if (cA === cB) return true;

          // Catalog ID / Name exact match
          const pA = parts.find(p => cleanPartStr(p.id) === cA || cleanPartStr(p.name) === cA);
          const pB = parts.find(p => cleanPartStr(p.id) === cB || cleanPartStr(p.name) === cB);
          if (pA && pB && pA.id === pB.id) return true;

          return false;
        };

        // Filter BOM V2 definitions for this Level 1 result part
        let matchedBom = bomV2.filter(b => {
          if (!isPartMatch(b.resultPartId, partId) && !isPartMatch(b.resultPartId, cleanId) && !isPartMatch(b.resultPartId, targetClean)) {
            return false;
          }
          const matchingPart = parts.find(p => isPartMatch(p.id, b.ingredientPartId) || isPartMatch(p.name, b.ingredientPartId));
          return !matchingPart?.skipWelding;
        });

        // Filter by applicable model if known from PO
        if (currentModelId && matchedBom.length > 0) {
          const cleanModel = cleanPartStr(currentModelId);
          const modelSpecific = matchedBom.filter(b => b.applicableModel && cleanPartStr(b.applicableModel) === cleanModel);
          if (modelSpecific.length > 0) {
            matchedBom = modelSpecific;
          }
        }

        if (matchedBom.length > 0) {
          const inventory = this.getInventory();

          // Deduct/Check ingredients grouped by CANONICAL component part ID (to prevent double counting)
          const ingredientMap = new Map<string, { ing: import('./types').BOMDefinitionV2; canonicalId: string; totalNeeded: number }>();

          for (const ing of matchedBom) {
            const ingPartObj = parts.find(p => isPartMatch(p.id, ing.ingredientPartId) || isPartMatch(p.name, ing.ingredientPartId));
            const canonicalId = ingPartObj ? ingPartObj.id : cleanPartStr(ing.ingredientPartId);
            const ratio = Number(ing.quantity) || 1;
            const qtyForThis = quantity * ratio;

            const existing = ingredientMap.get(canonicalId);
            if (existing) {
              // If duplicate BOM V2 rows for the exact same canonical component exist, keep max ratio instead of summing duplicates
              existing.totalNeeded = Math.max(existing.totalNeeded, qtyForThis);
            } else {
              ingredientMap.set(canonicalId, { ing, canonicalId, totalNeeded: qtyForThis });
            }
          }

          // 1. First Pass: Check stock for ALL required ingredients in WELDING_IN
          for (const { ing, canonicalId, totalNeeded } of ingredientMap.values()) {
            const effectiveIngId = this.getEffectivePartId(canonicalId, 'WELDING', poId);

            const matchingStocks = inventory.filter(i => {
              if (i.stageId !== 'WELDING' || i.location !== 'IN') return false;
              return isPartMatch(i.partId, canonicalId) ||
                     isPartMatch(i.partId, effectiveIngId) || 
                     isPartMatch(i.partId, ing.ingredientPartId) ||
                     (i.originalPartId && (isPartMatch(i.originalPartId, canonicalId) || isPartMatch(i.originalPartId, effectiveIngId)));
            });

            const totalStock = matchingStocks.reduce((sum, i) => sum + i.quantity, 0);

            if (totalStock < totalNeeded) {
              const ingPartObj = parts.find(p => isPartMatch(p.id, canonicalId) || isPartMatch(p.id, ing.ingredientPartId));
              const ingDisplayName = ingPartObj ? `${ingPartObj.name} (${ingPartObj.id})` : ing.ingredientPartId;
              const ingUnit = ingPartObj?.unit || 'cái';
              const missingQty = totalNeeded - totalStock;
              throw new Error(`Lỗi thiếu linh kiện thành phần khi nhập kho HÀN (BOM v2):\n\nLinh kiện thành phần: "${ingDisplayName}"\n• Cần tiêu hao tại KHO_IN Hàn: ${totalNeeded} ${ingUnit}\n• Tồn kho hiện có tại KHO_IN Hàn: ${totalStock} ${ingUnit}\n• Còn thiếu: ${missingQty} ${ingUnit}\n\nThao tác bị hủy! Vui lòng nhập kho IN cho linh kiện thành phần trước khi thực hiện nhập kho Hàn.`);
            }
          }

          // 2. Second Pass: Deduct required quantities from WELDING_IN
          for (const { ing, canonicalId, totalNeeded } of ingredientMap.values()) {
            const effectiveIngId = this.getEffectivePartId(canonicalId, 'WELDING', poId);
            const matchingStocks = inventory.filter(i => {
              if (i.stageId !== 'WELDING' || i.location !== 'IN') return false;
              return isPartMatch(i.partId, canonicalId) ||
                     isPartMatch(i.partId, effectiveIngId) || 
                     isPartMatch(i.partId, ing.ingredientPartId) ||
                     (i.originalPartId && (isPartMatch(i.originalPartId, canonicalId) || isPartMatch(i.originalPartId, effectiveIngId)));
            });

            let remainingToDeduct = totalNeeded;
            for (const stock of matchingStocks) {
              if (remainingToDeduct <= 0) break;
              const toTake = Math.min(stock.quantity, remainingToDeduct);
              this.updateInventory(stock.partId, 'WELDING', 'IN', -toTake, stock.originalPartId);
              remainingToDeduct -= toTake;
            }
          }
        }
      }
    }

    // Painting stage deduction for ingredients that skipped welding
    if (stageId === 'PAINTING') {
      // User request: Skip BOM V2 requirement when producing (IN->OUT) for Painting
      return;
    }
  },

  getNextValidStageId(partId: string, currentStageId: StageId): StageId | null {
    const parts = this.getParts();
    const part = parts.find(p => p.id === partId);
    if (!part) return null;

    const currentStageIndex = STAGES.findIndex(s => s.id === currentStageId);
    if (currentStageIndex === -1) return null;

    for (let i = currentStageIndex + 1; i < STAGES.length; i++) {
      const nextStage = STAGES[i];
      if (nextStage.id === 'LASER' && part.skipLaser) continue;
      if (nextStage.id === 'BENDING' && part.skipBending) continue;
      if (nextStage.id === 'WELDING' && part.skipWelding) continue;
      if (nextStage.id === 'PAINTING' && part.skipPainting) continue;
      return nextStage.id;
    }
    return null;
  },

  recordStageOut(partId: string, stageId: StageId, quantity: number, sourceLocation: 'IN' | 'OUT' = 'IN', targetStageId?: StageId, poId?: string, force?: boolean, customTimestamp?: number) {
    const cleanId = partId.startsWith('GLZ-OUT-') ? partId.trim().toUpperCase() : partId.split(' - ')[0].trim().toUpperCase();
    const pos = this.getProductionOrders();
    const partsCatalog = this.getParts();
    let poIndex = -1;
    if (poId) {
      poIndex = pos.findIndex(p => p.id === poId);
    }
    if (poIndex === -1) {
      // Find matching PO by stage and part using isPartMatchingPO
      const matching = pos
        .map((p, idx) => ({ p, idx }))
        .filter(({ p }) => {
          if (p.stageId !== stageId) return false;
          if (p.status === 'COMPLETED' || p.status === 'PENDING_APPROVAL' || p.status === 'REJECTED') return false;
          return isPartMatchingPO(cleanId, p.partId, partsCatalog) || isPartMatchingPO(partId, p.partId, partsCatalog);
        });

      if (matching.length > 0) {
        // Enforce FIFO: sort by earliest scheduled time (plannedStartTime or createdAt)
        matching.sort((a, b) => {
          const timeA = a.p.plannedStartTime || a.p.createdAt || 0;
          const timeB = b.p.plannedStartTime || b.p.createdAt || 0;
          return timeA - timeB;
        });
        const unfulfilled = matching.find(({ p }) => {
          const currentQty = sourceLocation === 'IN' ? p.producedQuantity : (p.exportedQuantity || 0);
          return currentQty < p.targetQuantity;
        });
        poIndex = unfulfilled ? unfulfilled.idx : matching[0].idx;
      }
    }
      
    let linkedPoId = poId;
    if (poIndex !== -1) {
      linkedPoId = pos[poIndex].id;
    }

    // Validation: Check if source location has enough quantity
    const inventory = this.getInventory();
    const effectiveId = this.getEffectivePartId(cleanId, stageId, linkedPoId);
    
    // 0. Validate PO limit before modifying state (STRICT: Never allow exceeding PO limit at any stage)
    if (poIndex !== -1) {
      const po = pos[poIndex];
      const stageName = STAGES.find(s => s.id === stageId)?.name || stageId;
      const partObj = this.getParts().find(p => p.id.toUpperCase() === cleanId.toUpperCase() || p.name.toUpperCase() === cleanId.toUpperCase());
      const partDisplayName = partObj?.name || cleanId;

      if (sourceLocation === 'IN') {
        const nextQty = po.producedQuantity + quantity;
        if (nextQty > po.targetQuantity) {
          const maxRemaining = Math.max(0, po.targetQuantity - po.producedQuantity);
          throw new Error(`OVER_PO:Số lượng xuất/hoàn thành (${nextQty}) sẽ vượt quá số lượng mục tiêu của PO [${po.id}] (${po.targetQuantity}) cho linh kiện "${partDisplayName}" tại công đoạn ${stageName} (Hiện đã làm ${po.producedQuantity}, còn lại ${maxRemaining}).\n\nHệ thống KHÔNG cho phép xuất vượt quá PO!`);
        }
      } else if (sourceLocation === 'OUT') {
        const currentExp = po.exportedQuantity || 0;
        const nextExp = currentExp + quantity;
        if (nextExp > po.targetQuantity) {
          const maxRemaining = Math.max(0, po.targetQuantity - currentExp);
          throw new Error(`OVER_PO:Số lượng xuất kho (${nextExp}) sẽ vượt quá số lượng mục tiêu của PO [${po.id}] (${po.targetQuantity}) cho linh kiện "${partDisplayName}" tại kho OUT ${stageName} (Hiện đã xuất ${currentExp}, còn lại ${maxRemaining}).\n\nHệ thống KHÔNG cho phép xuất vượt quá PO!`);
        }
      }
    }
    
    const partsInCatalog = this.getParts();
    const selectedPartInCatalog = partsInCatalog.find(p => p.id === cleanId || p.name === cleanId);
    const selectedPartName = selectedPartInCatalog?.name.toUpperCase();
    const selectedPartId = selectedPartInCatalog?.id.toUpperCase();

    const partInCatalogForEffectiveId = partsInCatalog.find(p => p.id.toUpperCase() === effectiveId.toUpperCase());
    const effectivePartName = partInCatalogForEffectiveId ? partInCatalogForEffectiveId.name.toUpperCase().trim() : '';

    const matchingStocks = inventory.filter((item) => {
      if (item.stageId === stageId && item.location === sourceLocation) {
        const itemPartId = item.partId.toUpperCase().trim();
        const targetId = effectiveId.toUpperCase();
        return itemPartId === targetId || (effectivePartName && itemPartId === effectivePartName);
      }
      return false;
    });
    const totalStock = matchingStocks.reduce((sum, item) => sum + item.quantity, 0);

    if (totalStock < quantity) {
      if (!force) {
        const part = this.getParts().find(p => p.id.toUpperCase() === effectiveId.toUpperCase());
        throw new Error(`Lỗi: Số lượng xuất (${quantity}) lớn hơn tổng tồn kho ${part?.name || effectiveId} tại ${STAGES.find(s => s.id === stageId)?.name}_${sourceLocation} (Hiện có ${totalStock})`);
      }
    }

    // 0. Update Production Order progress
    if (sourceLocation === 'IN' && poIndex !== -1) {
      const po = pos[poIndex];
      po.producedQuantity += quantity;
      const isProduced = po.producedQuantity >= po.targetQuantity;
      const isExported = (po.exportedQuantity || 0) >= po.targetQuantity;
      po.status = (isProduced && isExported) ? 'COMPLETED' : 'IN_PROGRESS';
      linkedPoId = po.id;

      if (po.masterPoId) {
        const masterPo = pos.find(p => p.id === po.masterPoId);
        if (masterPo) {
          const allSubsCompleted = po.status === 'COMPLETED' && pos.filter(p => p.masterPoId === po.masterPoId && p.id !== po.id).every(s => s.status === 'COMPLETED');
          masterPo.status = allSubsCompleted ? 'COMPLETED' : 'IN_PROGRESS';
        }
      }
      this.saveProductionOrders(pos);
      const masterPo = po.masterPoId ? pos.find(p => p.id === po.masterPoId) : undefined;
      persistProductionOrdersToSupabase([po, masterPo].filter(Boolean) as ProductionOrder[]);
    } else if (sourceLocation === 'OUT' && poIndex !== -1) {
      const po = pos[poIndex];
      if ((po.exportedQuantity || 0) + quantity > po.producedQuantity) {
        po.producedQuantity = (po.exportedQuantity || 0) + quantity;
      }
      po.exportedQuantity = (po.exportedQuantity || 0) + quantity;
      const isProduced = po.producedQuantity >= po.targetQuantity;
      const isExported = po.exportedQuantity >= po.targetQuantity;
      if (isProduced && isExported && po.status !== 'COMPLETED') po.completedAt = Date.now();
      po.status = (isProduced && isExported) ? 'COMPLETED' : 'IN_PROGRESS';

      if (po.masterPoId) {
        const masterPo = pos.find(p => p.id === po.masterPoId);
        if (masterPo && pos.filter(p => p.masterPoId === po.masterPoId).every(p => p.status === 'COMPLETED')) {
          if (masterPo.status !== 'COMPLETED') masterPo.completedAt = Date.now();
          masterPo.status = 'COMPLETED';
        }
      }
      this.saveProductionOrders(pos);
      const masterPo = po.masterPoId ? pos.find(p => p.id === po.masterPoId) : undefined;
      persistProductionOrdersToSupabase([po, masterPo].filter(Boolean) as ProductionOrder[]);
    }

    // 1. Inventory movement
    let remainingToDeduct = quantity;
    let lastOriginalId: string | undefined;
    matchingStocks.sort((a, b) => (a.originalPartId || '').localeCompare(b.originalPartId || ''));

    if (sourceLocation === 'IN') {
      this.applyBOMDeduction(cleanId, stageId, quantity, linkedPoId);
      for (const stock of matchingStocks) {
        if (remainingToDeduct <= 0) break;
        const toTake = Math.min(stock.quantity, remainingToDeduct);
        this.updateInventory(effectiveId, stageId, 'IN', -toTake, stock.originalPartId);
        this.updateInventory(effectiveId, stageId, 'OUT', toTake, stock.originalPartId);
        lastOriginalId = stock.originalPartId;
        remainingToDeduct -= toTake;
      }
    } else {
      for (const stock of matchingStocks) {
        if (remainingToDeduct <= 0) break;
        const toTake = Math.min(stock.quantity, remainingToDeduct);
        this.updateInventory(effectiveId, stageId, 'OUT', -toTake, stock.originalPartId);
        lastOriginalId = stock.originalPartId;
        remainingToDeduct -= toTake;
      }
    }

    // 2. Record transaction
    const transactions = this.getTransactions();
    const po = pos.find(p => p.id === linkedPoId);
    const masterPoId = po?.masterPoId || '';
    const subPoTargetQty = po?.targetQuantity || 0;
    const masterPo = masterPoId ? pos.find(p => p.id === masterPoId) : undefined;
    const masterPoTargetQty = masterPo?.targetQuantity || 0;
    
    const txId = Math.random().toString(36).substring(2, 12).toUpperCase();
    const timestamp = Date.now();
    const qrData = sourceLocation === 'OUT' 
      ? `${linkedPoId || effectiveId}|${quantity}|${stageId}|${timestamp}|${txId}|${targetStageId || ''}|${effectiveId}|${masterPoId}|${subPoTargetQty}|${masterPoTargetQty}`
      : undefined;

    const newTransaction: Transaction = {
      id: txId,
      type: 'STAGE_OUT',
      partId: effectiveId,
      partName: this.getParts().find(p => p.id === effectiveId)?.name || effectiveId,
      originalPartId: lastOriginalId,
      quantity,
      stageId,
      location: sourceLocation,
      targetStageId,
      timestamp: customTimestamp || Date.now(),
      qrData,
      poId: linkedPoId,
      printed: stageId === 'GLAZING' && sourceLocation === 'OUT' ? false : undefined,
      kpiRecorded: stageId === 'GLAZING' && sourceLocation === 'OUT' ? true : undefined
    };
    transactions.unshift(newTransaction);
    this.saveTransactions(transactions);

    if (qrData) {
      this.saveLabel(newTransaction);
    }

    return newTransaction;
  },

  setTransactionPrinted(txId: string, printed: boolean = true) {
    if (!txId) return null;

    // 1. Update in labels (wip_labels)
    const labels: Transaction[] = this.getLabels();
    const lIdx = labels.findIndex(l => l.id === txId);
    let targetLabel: Transaction | null = null;
    if (lIdx !== -1) {
      labels[lIdx].printed = printed;
      targetLabel = { ...labels[lIdx] };
      this.saveLabels(labels);
    }

    // 2. Update in transactions (wip_transactions in memory cache only; localStorage does not store full transactions)
    const transactions: Transaction[] = this.getTransactions();
    const idx = transactions.findIndex(t => t.id === txId);
    if (idx !== -1) {
      transactions[idx].printed = printed;
      if (!targetLabel) {
        targetLabel = { ...transactions[idx] };
      }
      const cutoff = Date.now() - 35 * 24 * 60 * 60 * 1000;
      const filtered = transactions.filter((t: any) => t && t.timestamp && t.timestamp >= cutoff);
      cache[STORAGE_KEYS.TRANSACTIONS] = filtered;
      try {
        localStorage.removeItem(STORAGE_KEYS.TRANSACTIONS);
        localStorage.removeItem('wip_transactions');
      } catch {}
    }

    // 3. Fallback search if not indexed yet
    if (!targetLabel) {
      const found = labels.find(l => l.id === txId) || transactions.find(t => t.id === txId);
      if (found) {
        targetLabel = { ...found, printed };
      }
    }

    // 4. Instant Write-Through to Supabase (qr_labels metadata and wip_transactions)
    if (isSupabaseConfigured && targetLabel) {
      const meta = { ...targetLabel, printed };
      const labelPayload = {
        id: txId,
        part_id: targetLabel.partId || null,
        stage_id: targetLabel.stageId || null,
        quantity: toBigIntOrDefault(targetLabel.quantity, 0),
        timestamp: toBigIntOrDefault(targetLabel.timestamp, Date.now()),
        qr_data: targetLabel.qrData || null,
        metadata: meta
      };

      Promise.allSettled([
        supabase.from('qr_labels').upsert(labelPayload, { onConflict: 'id' }),
        supabase.from('wip_transactions').update({ printed }).eq('id', txId)
      ]).then(results => {
        const rejections = results.filter(r => r.status === 'rejected');
        if (rejections.length > 0) {
          console.warn('[Supabase Sync] setTransactionPrinted sync warning:', rejections);
        }
      }).catch(err => {
        console.warn('[Supabase Sync] setTransactionPrinted error:', err);
      });
    }

    return targetLabel;
  },

  async recordStageIn(qrData: string, currentStageId: StageId, targetLocation: 'IN' | 'OUT' = 'IN') {
    if (!qrData || typeof qrData !== 'string') {
      throw new Error('Mã QR không hợp lệ');
    }
    const cleanQrData = qrData.trim();
    const stageInLockKey = `${currentStageId}::${cleanQrData}`;
    if (inFlightStageInKeys.has(stageInLockKey)) {
      throw new Error('DUPLICATE_SUBMIT:Mã QR này đang được xử lý nhập kho. Vui lòng chờ giây lát, không bấm trùng liên tiếp!');
    }
    inFlightStageInKeys.add(stageInLockKey);
    try {
    const parts = cleanQrData.split('|');
    if (parts.length < 5) {
      throw new Error('Định dạng mã QR không hợp lệ hoặc không phải mã xuất kho OUT.');
    }
    
    // Format: poIdOrPartId|quantity|sourceStageId|timestamp|txId|targetStageId|effectiveId|masterPoId...
    const [idOrPo, quantityStr, sourceStageId, , sourceTxId, targetStageId, rawEffectiveId] = parts;

    if (idOrPo === 'DISPOSAL') {
      throw new Error('Lỗi: Đây là mã QR XUẤT HỦY. Hàng này không thể nhập lại vào kho sản xuất!');
    }

    const quantity = parseFloat(quantityStr);

    let linkedPoId: string | undefined;
    let explicitPartId: string | undefined;

    // Recognize PO IDs (PO- or REPAIR-)
    if (idOrPo.startsWith('PO-') || idOrPo.startsWith('REPAIR-')) {
      linkedPoId = idOrPo.replace(/\s*-\s*(CD|H|S|C|GLZ|OUT|IN)$/i, '').trim();
    }

    // 1. Try explicit rawEffectiveId from field 6 of QR data if available and not a PO ID
    if (rawEffectiveId && !rawEffectiveId.startsWith('PO-') && !rawEffectiveId.startsWith('REPAIR-')) {
      explicitPartId = rawEffectiveId.startsWith('GLZ-OUT-') ? rawEffectiveId.trim() : rawEffectiveId.split(' - ')[0].trim();
    }

    // 2. Try looking up the source transaction/label by sourceTxId (field 4) in history & labels
    const allTxs = this.getTransactions();
    const allLabels = this.getLabels();
    const sourceTx = sourceTxId ? (allTxs.find(t => t.id === sourceTxId) || allLabels.find(l => l.id === sourceTxId)) : undefined;
    if (sourceTx && sourceTx.partId && !sourceTx.partId.startsWith('PO-') && !sourceTx.partId.startsWith('REPAIR-')) {
      explicitPartId = sourceTx.partId.startsWith('GLZ-OUT-') ? sourceTx.partId.trim() : sourceTx.partId.split(' - ')[0].trim();
      if (!linkedPoId && sourceTx.poId) {
        linkedPoId = sourceTx.poId;
      }
    }

    // 3. Try finding PO in Production Orders catalog
    const pos = this.getProductionOrders();
    let foundPo = linkedPoId ? pos.find(p => p.id === linkedPoId) : undefined;
    if (!foundPo && (idOrPo.startsWith('PO-') || idOrPo.startsWith('REPAIR-'))) {
      const cleanPoSearch = idOrPo.replace(/\s*-\s*(CD|H|S|C|GLZ|OUT|IN)$/i, '').trim();
      foundPo = pos.find(p => p.id === cleanPoSearch || p.id.startsWith(cleanPoSearch) || cleanPoSearch.startsWith(p.id));
    }

    if (foundPo) {
      linkedPoId = foundPo.id;
      if (!explicitPartId) {
        explicitPartId = foundPo.partId;
      }
    }

    // 4. Fallback: if explicitPartId still not set and idOrPo is a real part ID
    if (!explicitPartId) {
      if (!idOrPo.startsWith('PO-') && !idOrPo.startsWith('REPAIR-')) {
        explicitPartId = idOrPo.startsWith('GLZ-OUT-') ? idOrPo.trim() : idOrPo.split(' - ')[0].trim();
      }
    }

    // 5. Final Catalog Lookup Guard
    if (explicitPartId) {
      const partsCatalog = this.getParts();
      const matchCatalog = partsCatalog.find(p => p.id.toUpperCase() === explicitPartId!.toUpperCase() || p.name.toUpperCase().trim() === explicitPartId!.toUpperCase());
      if (matchCatalog) {
        explicitPartId = matchCatalog.id;
      }
    }

    // 6. Absolute Guard: Fail if explicitPartId is still a PO ID or missing
    if (!explicitPartId || explicitPartId.startsWith('PO-') || explicitPartId.startsWith('REPAIR-')) {
      throw new Error(`Lỗi: Không tìm thấy mã linh kiện thực tế ứng với Lệnh Sản Xuất [${idOrPo}]. Vui lòng kiểm tra lại Lệnh Sản Xuất!`);
    }

    let partId = explicitPartId;

    // 1. Check if this QR (Transaction ID) has already been scanned or marked as Defect (Local Cache)
    const transactions = this.getTransactions();

    const isDefectLocal = transactions.some(tx => tx.id === sourceTxId && tx.type === 'DEFECT');
    if (isDefectLocal) {
      throw new Error('CẢNH BÁO: Nhãn này đã bị đánh dấu là HÀNG LỖI (DEFECT). Không thể nhập kho công đoạn tiếp theo!');
    }

    const matchesSourceTx = (txQr?: string) => {
      if (!txQr) return false;
      if (txQr === cleanQrData) return true;
      const txParts = txQr.split('|');
      if (sourceTxId && txParts.length >= 5 && txParts[4] === sourceTxId) return true;
      return Boolean(sourceTxId && txQr.includes(`|${sourceTxId}|`));
    };

    const existingLocalScan = transactions.find(tx => tx.type === 'STAGE_IN' && matchesSourceTx(tx.qrData));
    if (existingLocalScan) {
      const scannedTimeStr = existingLocalScan.timestamp ? format(existingLocalScan.timestamp, 'dd/MM HH:mm') : '';
      throw new Error(`Lỗi: Mã QR này đã được quét nhập kho trước đó${scannedTimeStr ? ` (lúc ${scannedTimeStr})` : ''}. Không thể nhập lại.`);
    }

    const existingLabelScanned = sourceTxId ? allLabels.find(l => l.id === sourceTxId && (l.scanned || l.scannedAt)) : undefined;
    if (existingLabelScanned) {
      const scannedTimeStr = existingLabelScanned.scannedAt ? format(existingLabelScanned.scannedAt, 'dd/MM HH:mm') : '';
      throw new Error(`Lỗi: Mã QR này đã được nhập kho trước đó${scannedTimeStr ? ` (lúc ${scannedTimeStr})` : ''}. Không thể nhập lại.`);
    }

    // 1b. Live Cloud Duplicate & Defect Check (catches scans from other devices or stale sessions)
    if (isSupabaseConfigured && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
      let cloudDefectFound = false;
      let cloudDuplicateMsg: string | null = null;

      try {
        const cleanSourceId = (sourceTxId || '').trim();
        const [txInRes, defectRes, labelRes] = await Promise.all([
          cleanSourceId
            ? supabase
                .from('wip_transactions')
                .select('id, type, part_id, stage_id, location, timestamp, qr_data, source_stage_id, po_id')
                .eq('type', 'STAGE_IN')
                .ilike('qr_data', `%${cleanSourceId}%`)
                .limit(10)
            : Promise.resolve({ data: [], error: null } as any),
          cleanSourceId
            ? supabase
                .from('wip_transactions')
                .select('id, type')
                .eq('id', cleanSourceId)
                .eq('type', 'DEFECT')
                .limit(1)
            : Promise.resolve({ data: [], error: null } as any),
          cleanSourceId
            ? supabase
                .from('qr_labels')
                .select('id, metadata')
                .eq('id', cleanSourceId)
                .limit(1)
            : Promise.resolve({ data: [], error: null } as any)
        ]);

        if (!defectRes?.error && Array.isArray(defectRes?.data) && defectRes.data.length > 0) {
          cloudDefectFound = true;
        }

        if (!cloudDefectFound && !txInRes?.error && Array.isArray(txInRes?.data)) {
          const matchedRemoteTx = txInRes.data.find((r: any) => matchesSourceTx(r.qr_data));
          if (matchedRemoteTx) {
            // Hydrate into local transactions cache immediately so UI reflects it too
            if (!transactions.some(t => t.id === matchedRemoteTx.id)) {
              const hydratedTx: Transaction = {
                id: matchedRemoteTx.id,
                type: 'STAGE_IN',
                partId: matchedRemoteTx.part_id || partId,
                quantity: quantity || 0,
                stageId: matchedRemoteTx.stage_id || currentStageId,
                location: matchedRemoteTx.location || 'IN',
                timestamp: Number(matchedRemoteTx.timestamp) || Date.now(),
                qrData: matchedRemoteTx.qr_data || cleanQrData,
                sourceStageId: matchedRemoteTx.source_stage_id || (sourceStageId as StageId),
                poId: matchedRemoteTx.po_id || linkedPoId
              };
              transactions.unshift(hydratedTx);
              cache[STORAGE_KEYS.TRANSACTIONS] = transactions;
            }
            const tStr = matchedRemoteTx.timestamp ? format(Number(matchedRemoteTx.timestamp), 'dd/MM HH:mm') : '';
            const stName = matchedRemoteTx.stage_id ? (STAGES.find(s => s.id === matchedRemoteTx.stage_id)?.name || matchedRemoteTx.stage_id) : '';
            cloudDuplicateMsg = `Lỗi: Mã QR này đã được quét nhập kho trước đó${tStr ? ` (lúc ${tStr}` : ''}${stName ? `${tStr ? ', ' : ' ('}tại ${stName})` : (tStr ? ')' : '')}. Không thể nhập lại.`;
          }
        }

        if (!cloudDefectFound && !cloudDuplicateMsg && !labelRes?.error && Array.isArray(labelRes?.data) && labelRes.data.length > 0) {
          const meta = labelRes.data[0]?.metadata;
          if (meta && (meta.scanned === true || Boolean(meta.scannedAt) || meta.status === 'TRANSFERRED')) {
            const tsVal = meta.scannedAt ? Number(meta.scannedAt) : undefined;
            const tStr = tsVal ? format(tsVal, 'dd/MM HH:mm') : '';
            cloudDuplicateMsg = `Lỗi: Mã QR này đã được nhập kho trước đó${tStr ? ` (lúc ${tStr})` : ''}. Không thể nhập lại.`;
          }
        }
      } catch (cloudCheckErr) {
        quietWarn('recordStageInCloudCheck', 'Không thể kiểm tra trùng mã QR trên máy chủ (fallback local):', cloudCheckErr);
      }

      if (cloudDefectFound) {
        throw new Error('CẢNH BÁO: Nhãn này đã bị đánh dấu là HÀNG LỖI (DEFECT). Không thể nhập kho công đoạn tiếp theo!');
      }
      if (cloudDuplicateMsg) {
        throw new Error(cloudDuplicateMsg);
      }
    }

    // 2. Prevent scanning into the same stage it was exported from
    if (sourceStageId === currentStageId) {
      throw new Error('Lỗi: Không được phép nhập lại tại chính công đoạn đã xuất kho.');
    }

    // 3. If a target stage was specified, ensure it matches current stage
    if (targetStageId && targetStageId !== currentStageId) {
      const targetStageName = STAGES.find(s => s.id === targetStageId)?.name || targetStageId;
      throw new Error(`Lỗi: Nhãn này được chỉ định cho công đoạn ${targetStageName}. Bạn đang ở công đoạn ${STAGES.find(s => s.id === currentStageId)?.name}.`);
    }

    if (!linkedPoId && !partId.startsWith('GLZ-OUT-') && sourceStageId !== 'GLAZING') {
      throw new Error('Lỗi: Nhãn QR này không chứa thông tin Lệnh sản xuất (PO). Không thể nhập kho.');
    }

    // 3. Add to currentStage target location
    // FORCE targetLocation to 'IN' when scanning QR code as per user request
    const finalTargetLocation = 'IN';
    
    // Part Transformation Logic
    const finalPartId = this.getEffectivePartId(partId, currentStageId, linkedPoId);

    // Strict PO limit check for currentStageId (Never allow exceeding PO limit at any stage)
    if (linkedPoId) {
      const pos = this.getProductionOrders();
      const partsCatalog = this.getParts();
      let targetPo = pos.find(p => p.id === linkedPoId && p.stageId === currentStageId);
      if (!targetPo) {
        const sourcePo = pos.find(p => p.id === linkedPoId);
        if (sourcePo && sourcePo.masterPoId) {
          targetPo = pos.find(p => p.masterPoId === sourcePo.masterPoId && p.stageId === currentStageId && (isPartMatchingPO(p.partId, finalPartId, partsCatalog) || isPartMatchingPO(p.partId, partId, partsCatalog)));
        }
      }
      if (!targetPo) {
        targetPo = pos.find(p => (isPartMatchingPO(p.partId, finalPartId, partsCatalog) || isPartMatchingPO(p.partId, partId, partsCatalog)) && p.stageId === currentStageId && p.status !== 'COMPLETED');
      }

      if (targetPo) {
        const latestTransactions = this.getTransactions();
        const relatedPoIds = new Set<string>([targetPo.id]);
        if (targetPo.masterPoId) {
          pos.forEach(p => {
            if (p.masterPoId === targetPo!.masterPoId) relatedPoIds.add(p.id);
          });
        }

        const localMatches = latestTransactions.filter(tx =>
          tx.type === 'STAGE_IN' &&
          tx.stageId === currentStageId &&
          (tx.poId === targetPo!.id || (targetPo!.masterPoId && tx.poId && relatedPoIds.has(tx.poId) && (tx.partId.toUpperCase() === finalPartId.toUpperCase() || tx.partId.toUpperCase() === partId.toUpperCase())))
        );

        const mergedById = new Map<string, number>();
        localMatches.forEach(tx => mergedById.set(tx.id, Number(tx.quantity || 0)));

        if (isSupabaseConfigured && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
          try {
            const { data: remotePoTxs, error: remotePoErr } = await supabase
              .from('wip_transactions')
              .select('id, quantity, part_id, po_id')
              .eq('stage_id', currentStageId)
              .eq('type', 'STAGE_IN')
              .in('po_id', Array.from(relatedPoIds))
              .limit(500);
            if (!remotePoErr && Array.isArray(remotePoTxs)) {
              remotePoTxs.forEach((r: any) => {
                const matchesTarget = r.po_id === targetPo!.id ||
                  (r.part_id && (String(r.part_id).toUpperCase() === finalPartId.toUpperCase() || String(r.part_id).toUpperCase() === partId.toUpperCase()));
                if (matchesTarget && r.id) {
                  mergedById.set(r.id, Number(r.quantity || 0));
                }
              });
            }
          } catch (cloudPoErr) {
            quietWarn('recordStageInPoCloudCheck', 'Không thể đối soát tiến độ PO trên máy chủ (fallback local):', cloudPoErr);
          }
        }

        const alreadyInbound = Array.from(mergedById.values()).reduce((sum, q) => sum + q, 0);

        const nextInbound = alreadyInbound + quantity;
        if (nextInbound > targetPo.targetQuantity) {
          const maxRemaining = Math.max(0, targetPo.targetQuantity - alreadyInbound);
          const stageName = STAGES.find(s => s.id === currentStageId)?.name || currentStageId;
          const partObj = this.getParts().find(p => p.id.toUpperCase() === finalPartId.toUpperCase() || p.id.toUpperCase() === partId.toUpperCase());
          const partDisplayName = partObj?.name || finalPartId;
          throw new Error(`OVER_PO:Số lượng quét nhập kho (${nextInbound}) sẽ vượt quá số lượng mục tiêu của PO [${targetPo.id}] (${targetPo.targetQuantity}) cho linh kiện "${partDisplayName}" tại công đoạn ${stageName} (Hiện đã nhập ${alreadyInbound}, còn lại ${maxRemaining}).\n\nHệ thống KHÔNG cho phép nhập vượt quá PO!`);
        }
      }
    }
    
    // So khớp chuẩn hóa để xác định xem có sự thay đổi thực sự không
    const std = (s: string) => s ? s.normalize('NFC').trim().toUpperCase() : '';
    const originalPartId = (std(finalPartId) !== std(partId)) ? partId : undefined;

    this.updateInventory(finalPartId, currentStageId, finalTargetLocation, quantity, originalPartId);

    // 4. Record transaction
    const nowTs = Date.now();
    const newTransaction: Transaction = {
      id: Math.random().toString(36).substring(2, 12).toUpperCase(),
      type: 'STAGE_IN',
      partId: finalPartId,
      originalPartId: originalPartId, // Track original if transformed
      quantity,
      stageId: currentStageId,
      location: finalTargetLocation,
      sourceStageId: sourceStageId as StageId,
      timestamp: nowTs,
      qrData: cleanQrData,
      poId: linkedPoId
    };
    transactions.unshift(newTransaction);
    this.saveTransactions(transactions);

    // 5. Mark source QR label as scanned locally & immediately flush transaction + label status to Supabase
    let updatedSourceLabel: Transaction | undefined;
    if (sourceTxId) {
      const currentLabels = this.getLabels();
      const lblIdx = currentLabels.findIndex(l => l.id === sourceTxId);
      if (lblIdx !== -1) {
        updatedSourceLabel = {
          ...currentLabels[lblIdx],
          scanned: true,
          scannedAt: nowTs,
          scannedByStage: currentStageId,
          scannedTxId: newTransaction.id
        };
        currentLabels[lblIdx] = updatedSourceLabel;
        this.saveLabels(currentLabels);
      }
    }

    if (isSupabaseConfigured && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
      const syncTasks: Promise<any>[] = [persistTransactionsToSupabase([newTransaction])];
      if (sourceTxId) {
        if (updatedSourceLabel) {
          syncTasks.push(
            Promise.resolve(
              supabase.from('qr_labels').upsert({
                id: updatedSourceLabel.id,
                part_id: updatedSourceLabel.partId || null,
                stage_id: updatedSourceLabel.stageId || null,
                quantity: toBigIntOrDefault(updatedSourceLabel.quantity, 0),
                timestamp: toBigIntOrDefault(updatedSourceLabel.timestamp, nowTs),
                qr_data: updatedSourceLabel.qrData || cleanQrData,
                metadata: updatedSourceLabel
              }, { onConflict: 'id' })
            )
          );
        } else {
          syncTasks.push(
            (async () => {
              const { data: lblRows } = await supabase
                .from('qr_labels')
                .select('id, part_id, stage_id, quantity, timestamp, qr_data, metadata')
                .eq('id', sourceTxId)
                .limit(1);
              if (Array.isArray(lblRows) && lblRows.length > 0) {
                const existingMeta = (lblRows[0].metadata && typeof lblRows[0].metadata === 'object') ? lblRows[0].metadata : {};
                await supabase.from('qr_labels').update({
                  metadata: {
                    ...existingMeta,
                    scanned: true,
                    scannedAt: nowTs,
                    scannedByStage: currentStageId,
                    scannedTxId: newTransaction.id
                  }
                }).eq('id', sourceTxId);
              }
            })()
          );
        }
      }
      await Promise.allSettled(syncTasks);
    }
    
    return newTransaction;
    } finally {
      inFlightStageInKeys.delete(stageInLockKey);
    }
  },

  async recordManualInbound(partId: string, stageId: StageId, location: 'IN' | 'OUT', quantity: number, poId?: string, force?: boolean, customTimestamp?: number, isManualStockAdd?: boolean) {
    const cleanId = partId.startsWith('GLZ-OUT-') ? partId.trim().toUpperCase() : partId.split(' - ')[0].trim().toUpperCase();
    const skipPoAndBom = Boolean(force || isManualStockAdd);
    let linkedPoId = skipPoAndBom ? undefined : poId;

    // Auto-register part in catalog if missing (never register PO-... or REPAIR-... IDs as parts)
    if (cleanId && !cleanId.startsWith('PO-') && !cleanId.startsWith('REPAIR-')) {
      const existingParts = this.getParts();
      const foundPart = existingParts.find(p => p.id.toUpperCase() === cleanId || p.name.toUpperCase().trim() === cleanId);
      if (!foundPart) {
        const partName = partId.includes(' - ') ? partId.split(' - ')[1].trim() : cleanId;
        this.saveParts([...existingParts, { id: cleanId, name: partName, unit: 'Bộ' }]);
      }
    }

    // Check for required PO (bỏ qua khi thao tác + Thêm tồn tay)
    const pos = this.getProductionOrders();
    const partsCatalog = this.getParts();
    let poIndex = -1;
    if (!skipPoAndBom) {
      if (poId) {
        poIndex = pos.findIndex(p => p.id === poId);
      }
      if (poIndex === -1) {
        const matching = pos
          .map((p, idx) => ({ p, idx }))
          .filter(({ p }) => {
            if (p.stageId !== stageId) return false;
            if (p.status === 'COMPLETED' || p.status === 'PENDING_APPROVAL' || p.status === 'REJECTED') return false;
            return isPartMatchingPO(cleanId, p.partId, partsCatalog) || isPartMatchingPO(partId, p.partId, partsCatalog);
          });
        if (matching.length > 0) {
          // Enforce FIFO: sort by earliest scheduled time (plannedStartTime or createdAt)
          matching.sort((a, b) => {
            const timeA = a.p.plannedStartTime || a.p.createdAt || 0;
            const timeB = b.p.plannedStartTime || b.p.createdAt || 0;
            return timeA - timeB;
          });
          const unfulfilled = matching.find(({ p }) => p.producedQuantity < p.targetQuantity);
          poIndex = unfulfilled ? unfulfilled.idx : matching[0].idx;
        }
      }
    }
      
    const currentPoId = !skipPoAndBom ? (poIndex !== -1 ? pos[poIndex].id : poId) : undefined;
    const manualLockKey = `${stageId}::${location}::${currentPoId || cleanId}`;
    if (!skipPoAndBom && inFlightManualInboundKeys.has(manualLockKey)) {
      throw new Error('DUPLICATE_SUBMIT:Giao dịch nhập kho cho PO/linh kiện này đang được xử lý. Vui lòng chờ giây lát, không bấm trùng liên tiếp!');
    }

    inFlightManualInboundKeys.add(manualLockKey);
    try {
      const nowTs = customTimestamp || Date.now();
      const finalPartId = this.getEffectivePartId(cleanId, stageId, currentPoId);
      const std = (s: string) => s ? s.normalize('NFC').trim().toUpperCase() : '';
      const originalPartId = (std(finalPartId) !== std(cleanId)) ? cleanId : undefined;

      // Đối soát dữ liệu mới nhất từ local + Supabase (khi online & không force) để chặn bấm trùng STAGE_IN liên tiếp và lệch giữa các máy
      if (!skipPoAndBom && currentPoId) {
        const localStageInTxs = this.getTransactions().filter(
          tx => tx.type === 'STAGE_IN' && tx.stageId === stageId && tx.location === location && tx.poId === currentPoId
        );
        const mergedTxMap = new Map<string, { id: string; partId: string; originalPartId?: string; quantity: number; timestamp: number }>();
        localStageInTxs.forEach(tx => {
          mergedTxMap.set(tx.id, {
            id: tx.id,
            partId: tx.partId || '',
            originalPartId: tx.originalPartId,
            quantity: Number(tx.quantity || 0),
            timestamp: Number(tx.timestamp || 0)
          });
        });

        let cloudPoProduced = 0;
        let cloudPoTarget: number | null = null;
        if (isSupabaseConfigured && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
          try {
            const [poRes, txRes] = await Promise.all([
              supabase
                .from('production_orders')
                .select('id, target_quantity, produced_quantity, status')
                .eq('id', currentPoId)
                .limit(1),
              supabase
                .from('wip_transactions')
                .select('id, part_id, original_part_id, quantity, timestamp')
                .eq('po_id', currentPoId)
                .eq('stage_id', stageId)
                .eq('location', location)
                .eq('type', 'STAGE_IN')
                .order('timestamp', { ascending: false })
                .limit(500)
            ]);

            if (!poRes?.error && Array.isArray(poRes?.data) && poRes.data.length > 0) {
              cloudPoProduced = Number(poRes.data[0].produced_quantity || 0);
              if (poRes.data[0].target_quantity != null) {
                cloudPoTarget = Number(poRes.data[0].target_quantity);
              }
            }
            if (!txRes?.error && Array.isArray(txRes?.data)) {
              txRes.data.forEach((r: any) => {
                if (!r?.id) return;
                mergedTxMap.set(r.id, {
                  id: r.id,
                  partId: r.part_id || '',
                  originalPartId: r.original_part_id || undefined,
                  quantity: Number(r.quantity || 0),
                  timestamp: Number(r.timestamp || 0)
                });
              });
            }
          } catch (cloudCheckErr) {
            quietWarn('recordManualInboundCloudCheck', 'Không thể đối soát PO trên máy chủ (fallback local):', cloudCheckErr);
          }
        }

        const mergedStageInTxs = Array.from(mergedTxMap.values()).sort((a, b) => b.timestamp - a.timestamp);
        const latestTx = mergedStageInTxs[0];
        if (latestTx && latestTx.timestamp > 0) {
          const elapsedMs = nowTs - latestTx.timestamp;
          const isSameQty = Math.abs(latestTx.quantity - quantity) < 1e-6;
          const isSamePart =
            std(latestTx.partId) === std(finalPartId) ||
            std(latestTx.partId) === std(cleanId) ||
            (latestTx.originalPartId && std(latestTx.originalPartId) === std(cleanId)) ||
            isPartMatchingPO(latestTx.partId, cleanId, partsCatalog) ||
            isPartMatchingPO(latestTx.partId, finalPartId, partsCatalog);

          if (elapsedMs >= 0 && elapsedMs <= DUPLICATE_STAGE_IN_COOLDOWN_MS && isSameQty && isSamePart) {
            const elapsedSec = Math.max(1, Math.round(elapsedMs / 1000));
            const timeStr = format(latestTx.timestamp, 'HH:mm:ss dd/MM');
            throw new Error(
              `DUPLICATE_STAGE_IN:Lệnh PO [${currentPoId}] vừa được ghi nhận nhập kho ${quantity} cách đây ${elapsedSec} giây (lúc ${timeStr}). Hệ thống chặn ghi nhận trùng 2 lần STAGE_IN liên tiếp cùng số lượng trong vòng 90 giây!`
            );
          }
        }

        if (poIndex !== -1) {
          const po = pos[poIndex];
          const effectiveTargetQty = cloudPoTarget !== null ? cloudPoTarget : po.targetQuantity;
          const mergedStageInSum = mergedStageInTxs.reduce((sum, tx) => sum + tx.quantity, 0);

          if (location === 'OUT') {
            const actualProduced = Math.max(po.producedQuantity || 0, cloudPoProduced, mergedStageInSum);
            if (actualProduced > (po.producedQuantity || 0)) {
              po.producedQuantity = actualProduced;
              this.saveProductionOrders(pos);
            }
            const nextProd = actualProduced + quantity;
            if (nextProd > effectiveTargetQty) {
              const maxRemaining = Math.max(0, effectiveTargetQty - actualProduced);
              const stageName = STAGES.find(s => s.id === stageId)?.name || stageId;
              const partObj = partsCatalog.find(p => p.id.toUpperCase() === cleanId.toUpperCase() || p.name.toUpperCase() === cleanId.toUpperCase());
              const partDisplayName = partObj?.name || cleanId;
              throw new Error(`OVER_PO:Số lượng thêm vào (${nextProd}) sẽ vượt quá mục tiêu PO (${effectiveTargetQty}) cho ${partDisplayName} tại ${stageName} (Hiện đã làm ${actualProduced}, còn lại ${maxRemaining}).\n\nHệ thống KHÔNG cho phép nhập vượt quá PO!`);
            }
          } else if (location === 'IN') {
            const alreadyIn = mergedStageInSum;
            const nextIn = alreadyIn + quantity;
            if (nextIn > effectiveTargetQty) {
              const maxRemaining = Math.max(0, effectiveTargetQty - alreadyIn);
              const stageName = STAGES.find(s => s.id === stageId)?.name || stageId;
              const partObj = partsCatalog.find(p => p.id.toUpperCase() === cleanId.toUpperCase() || p.name.toUpperCase() === cleanId.toUpperCase());
              const partDisplayName = partObj?.name || cleanId;
              throw new Error(`OVER_PO:Số lượng nhập kho IN (${nextIn}) sẽ vượt quá số lượng mục tiêu của PO [${po.id}] (${effectiveTargetQty}) cho ${partDisplayName} tại ${stageName} (Hiện đã nhập ${alreadyIn}, còn lại ${maxRemaining}).\n\nHệ thống KHÔNG cho phép nhập vượt quá PO!`);
            }
          }
        }
      }

      // Apply BOM logic if entering into OUT (Production result)
      if (location === 'OUT' && !skipPoAndBom) {
        this.applyBOMDeduction(cleanId, stageId, quantity, currentPoId);

        // Update PO progress
        if (poIndex !== -1) {
          const po = pos[poIndex];
          po.producedQuantity += quantity;
          const isProduced = po.producedQuantity >= po.targetQuantity;
          const isExported = (po.exportedQuantity || 0) >= po.targetQuantity;
          po.status = (isProduced && isExported) ? 'COMPLETED' : 'IN_PROGRESS';
          linkedPoId = po.id;

          // Check if all sub-POs for this master are completed
          if (po.masterPoId) {
            const masterPo = pos.find(p => p.id === po.masterPoId);
            if (masterPo) {
              const otherSubs = pos.filter(p => p.masterPoId === po.masterPoId && p.id !== po.id);
              const allSubsCompleted = po.status === 'COMPLETED' && otherSubs.every(s => s.status === 'COMPLETED');
              if (allSubsCompleted) {
                masterPo.status = 'COMPLETED';
              } else {
                masterPo.status = 'IN_PROGRESS';
              }
            }
          }

          this.saveProductionOrders(pos);
          const masterPo = po.masterPoId ? pos.find(p => p.id === po.masterPoId) : undefined;
          await persistProductionOrdersToSupabase([po, masterPo].filter(Boolean) as ProductionOrder[]);
        }
      }

      await this.updateInventory(finalPartId, stageId, location, quantity, originalPartId);
      
      const transactions = this.getTransactions();
      const newTransaction: Transaction = {
        id: Math.random().toString(36).substring(2, 12).toUpperCase(),
        type: 'STAGE_IN',
        partId: finalPartId,
        originalPartId: originalPartId,
        quantity,
        stageId,
        location, // Store the target location (IN/OUT)
        timestamp: nowTs,
        qrData: skipPoAndBom ? 'MANUAL_STOCK_ADD' : 'MANUAL_ENTRY',
        poId: linkedPoId
      };
      transactions.unshift(newTransaction);
      this.saveTransactions(transactions);

      if (isSupabaseConfigured && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
        pendingTxs = pendingTxs.filter(t => t.id !== newTransaction.id);
        await persistTransactionsToSupabase([newTransaction]);
      }

      return newTransaction;
    } finally {
      inFlightManualInboundKeys.delete(manualLockKey);
    }
  },

  getInventoryAtStage(stageId: StageId) {
    const inventory = this.getInventory();
    return {
      in: inventory.filter((item) => item.stageId === stageId && item.location === 'IN'),
      out: inventory.filter((item) => item.stageId === stageId && item.location === 'OUT'),
      defect: inventory.filter((item) => item.stageId === stageId && item.location === 'DEFECT'),
    };
  },

  recordDefect(partId: string, stageId: StageId, location: 'IN' | 'OUT', quantity: number, reason: string, category: string, poId?: string) {
    const cleanId = partId.startsWith('GLZ-OUT-') ? partId.trim().toUpperCase() : partId.split(' - ')[0].trim().toUpperCase();
    
    // 1. Validation: Ensure we have enough stock in IN to mark as defect
    const inventory = this.getInventory();
    const effectiveId = this.getEffectivePartId(cleanId, stageId, poId);
    
    const partsInCatalog = this.getParts();

    const cleanPartStr = (s: string): string => {
      if (!s) return '';
      let str = s.normalize('NFC').trim().toUpperCase();
      str = str.replace(/\s*-\s*(H|CD|S|C|GLZ|OUT|IN)$/i, '');
      str = str.replace(/-(H|CD|S|C|GLZ|OUT|IN)$/i, '');
      return str.trim();
    };

    const cleanPartId = cleanPartStr(cleanId);
    const cleanEffId = cleanPartStr(effectiveId);

    const matchingStocks = inventory.filter(i => {
      if (i.stageId !== stageId || i.location !== location) return false;
      if (i.quantity <= 0) return false;

      // 1. Direct or Variant match
      if (isSamePartOrVariant(i.partId, cleanId, partsInCatalog)) return true;
      if (isSamePartOrVariant(i.partId, effectiveId, partsInCatalog)) return true;
      if (i.originalPartId && isSamePartOrVariant(i.originalPartId, cleanId, partsInCatalog)) return true;
      if (i.originalPartId && isSamePartOrVariant(i.originalPartId, effectiveId, partsInCatalog)) return true;

      // 2. Clean base code match (e.g., 04-28-08-SHA8896L-0011)
      const cleanIPart = cleanPartStr(i.partId);
      const cleanIOrig = i.originalPartId ? cleanPartStr(i.originalPartId) : '';

      if (cleanIPart === cleanPartId || cleanIPart === cleanEffId) return true;
      if (cleanIOrig && (cleanIOrig === cleanPartId || cleanIOrig === cleanEffId)) return true;

      return false;
    });

    const totalStock = matchingStocks.reduce((sum, item) => sum + item.quantity, 0);

    if (stageId !== 'GLAZING' && totalStock < quantity) {
      const part = partsInCatalog.find(p => isSamePartOrVariant(p.id, cleanId, partsInCatalog));
      const partDisplayName = part?.name || cleanId;
      const stageName = STAGES.find(s => s.id === stageId)?.name || stageId;
      const missingQty = quantity - totalStock;
      throw new Error(`Lỗi: Số lượng báo lỗi (${quantity}) lớn hơn tổng tồn kho ${location} của "${partDisplayName}" tại ${stageName} (Hiện có ${totalStock}, thiếu ${missingQty})`);
    }

    // 2. Inventory movement: Deduct from source location (IN/OUT), Add to DEFECT
    let remainingToDeduct = quantity;
    let deductedFromOriginalId: string | undefined;

    matchingStocks.sort((a, b) => (a.originalPartId || '').localeCompare(b.originalPartId || ''));

    for (const stock of matchingStocks) {
      if (remainingToDeduct <= 0) break;
      const toTake = Math.min(stock.quantity, remainingToDeduct);
      // Deduct from the exact stock item part ID
      this.updateInventory(stock.partId, stageId, location, -toTake, stock.originalPartId);
      // Add to DEFECT location
      this.updateInventory(effectiveId, stageId, 'DEFECT', toTake, stock.originalPartId);
      deductedFromOriginalId = stock.originalPartId;
      remainingToDeduct -= toTake;
    }

    if (remainingToDeduct > 0) {
      // Bypassed check cases (e.g. GLAZING)
      this.updateInventory(effectiveId, stageId, 'DEFECT', remainingToDeduct, deductedFromOriginalId);
    }

    // 3. Record transaction
    const transactions = this.getTransactions();
    const txId = `DF-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
    
    const timestamp = Date.now();
    const qrData = stageId === 'GLAZING' ? `DISPOSAL|${quantity}|${stageId}|${timestamp}|${txId}|DEFECT_ONLY|${reason || ''}|${category || ''}` : undefined;
    
    const newTransaction: Transaction = {
      id: txId,
      type: 'DEFECT',
      partId: effectiveId,
      originalPartId: deductedFromOriginalId,
      quantity,
      stageId,
      timestamp,
      defectReason: reason,
      defectCategory: category,
      poId: poId,
      qrData
    };
    transactions.unshift(newTransaction);
    this.saveTransactions(transactions);

    // Auto-create supplementary POs for compensation for any stage
    if (stageId !== 'LASER') {
      try {
        const repairId = deductedFromOriginalId || cleanId;
        this.createMasterPO(repairId, quantity, Date.now(), undefined, "REPAIR", stageId);
      } catch (err) {
        quietWarn('supplPO', 'Failed to create supplementary PO', err);
      }
    }

    return newTransaction;
  },

  recordDisposal(partId: string, stageId: StageId, quantity: number, reasonName?: string, categoryName?: string) {
    const cleanId = partId.startsWith('GLZ-OUT-') ? partId.trim().toUpperCase() : partId.split(' - ')[0].trim().toUpperCase();
    
    // 1. Validation
    const inventory = this.getInventory();
    const effectiveId = this.getEffectivePartId(cleanId, stageId);
    const partsInCatalog = this.getParts();
    const partInCatalogForEffectiveId = partsInCatalog.find(p => p.id.toUpperCase() === effectiveId.toUpperCase());
    const effectivePartName = partInCatalogForEffectiveId ? partInCatalogForEffectiveId.name.toUpperCase().trim() : '';
    const matchingStocks = inventory.filter(i => {
      const itPartId = i.partId.toUpperCase().trim();
      const targetId = effectiveId.toUpperCase();
      const matchesPart = itPartId === targetId || (effectivePartName && itPartId === effectivePartName);
      return matchesPart && i.stageId === stageId && i.location === 'DEFECT';
    });
    const totalStock = matchingStocks.reduce((sum, i) => sum + i.quantity, 0);

    if (totalStock < quantity) {
      const part = this.getParts().find(p => p.id === effectiveId);
      throw new Error(`Lỗi: Số lượng xuất hủy (${quantity}) lớn hơn tồn kho DEFECT của ${part?.name || effectiveId} tại ${STAGES.find(s => s.id === stageId)?.name} (Hiện có ${totalStock})`);
    }

    // 2. Inventory move: Deduct from DEFECT
    let remainingToDeduct = quantity;
    for (const stock of matchingStocks) {
      if (remainingToDeduct <= 0) break;
      const toTake = Math.min(stock.quantity, remainingToDeduct);
      this.updateInventory(stock.partId, stageId, 'DEFECT', -toTake, stock.originalPartId);
      remainingToDeduct -= toTake;
    }

    // 3. Record transaction
    const transactions = this.getTransactions();
    const txId = `DS-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
    const timestamp = Date.now();
    
    // QR data for disposal
    const qrData = `DISPOSAL|${quantity}|${stageId}|${timestamp}|${txId}|DISPOSAL_ONLY|${reasonName || ''}|${categoryName || ''}`;

    const newTransaction: Transaction = {
      id: txId,
      type: 'DISPOSAL',
      partId: effectiveId,
      originalPartId: (effectiveId !== cleanId) ? cleanId : undefined,
      quantity,
      stageId,
      timestamp,
      qrData,
      defectReason: reasonName,
      defectCategory: categoryName,
    };
    transactions.unshift(newTransaction);
    this.saveTransactions(transactions);
    
    // Save to label history for reprint
    this.saveLabel(newTransaction);

    return newTransaction;
  },

  filterExpiredCompletedPOs(orders: ProductionOrder[]): ProductionOrder[] {
    if (!Array.isArray(orders) || orders.length === 0) return [];
    const cutoff = Date.now() - 35 * 24 * 60 * 60 * 1000; // 35 days cutoff

    // Find master POs that have at least one uncompleted sub-PO
    const masterIdsWithIncompleteChildren = new Set<string>();
    orders.forEach(po => {
      const isDone = po.status === 'COMPLETED' || 
        (po.targetQuantity > 0 && po.producedQuantity >= po.targetQuantity && (po.exportedQuantity || 0) >= po.targetQuantity);
      if (!isDone && po.masterPoId) {
        masterIdsWithIncompleteChildren.add(po.masterPoId);
      }
    });

    return orders.filter(po => {
      const isDone = po.status === 'COMPLETED' || 
        (po.targetQuantity > 0 && po.producedQuantity >= po.targetQuantity && (po.exportedQuantity || 0) >= po.targetQuantity);

      // "chưa hoàn thành để lại" - All unfinished POs are preserved
      if (!isDone) return true;

      // If a sub-PO has an unfinished sibling under the same master PO, preserve it
      if (po.masterPoId && masterIdsWithIncompleteChildren.has(po.masterPoId)) return true;

      // If a master PO has any unfinished sub-PO, preserve it
      if (!po.masterPoId && masterIdsWithIncompleteChildren.has(po.id)) return true;

      // Completed PO: check if completed over 35 days ago
      const poTime = po.completedAt || po.expectedCompletionTime || po.plannedStartTime || po.createdAt || 0;
      if (poTime > 0 && poTime < cutoff) {
        return false; // Remove completed PO older than 35 days
      }

      return true;
    });
  },

  getProductionOrders(): ProductionOrder[] {
    const data = getCached(STORAGE_KEYS.PRODUCTION_ORDERS, () => {
      const data = localStorage.getItem(STORAGE_KEYS.PRODUCTION_ORDERS);
      let parsed: ProductionOrder[] = data ? JSON.parse(data) : [];
      const initialLength = parsed.length;
      parsed = this.filterExpiredCompletedPOs(parsed);
      if (parsed.length !== initialLength) {
        localStorage.setItem(STORAGE_KEYS.PRODUCTION_ORDERS, JSON.stringify(parsed));
      }
      return parsed;
    });
    const overflowModes = this.getPOOverflowModes();
    return data.map(po => {
      const savedMeta = overflowModes[po.id] || (po.masterPoId ? overflowModes[po.masterPoId] : undefined);
      if (!savedMeta) return po;
      const ownMeta = overflowModes[po.id];
      const nextMode = po.capacityOverflowMode || savedMeta.mode;
      const nextOverflow = (po.capacityOverflowDates && po.capacityOverflowDates.length > 0)
        ? po.capacityOverflowDates
        : ownMeta?.overflowDates;
      const nextOvertime = (po.overtimeDates && po.overtimeDates.length > 0)
        ? po.overtimeDates
        : ownMeta?.overtimeDates;
      if (
        nextMode === po.capacityOverflowMode &&
        nextOverflow === po.capacityOverflowDates &&
        nextOvertime === po.overtimeDates
      ) {
        return po;
      }
      return {
        ...po,
        capacityOverflowMode: nextMode,
        ...(nextOverflow && nextOverflow.length > 0 ? { capacityOverflowDates: nextOverflow } : {}),
        ...(nextOvertime && nextOvertime.length > 0 ? { overtimeDates: nextOvertime } : {})
      };
    });
  },

  saveProductionOrders(orders: ProductionOrder[]) {
    const filtered = this.filterExpiredCompletedPOs(orders);
    localStorage.setItem(STORAGE_KEYS.PRODUCTION_ORDERS, JSON.stringify(filtered));
    cache[STORAGE_KEYS.PRODUCTION_ORDERS] = filtered;
  },

  resetShiftConfigs() {
    localStorage.removeItem(STORAGE_KEYS.SHIFT_CONFIGS);
    clearCache(STORAGE_KEYS.SHIFT_CONFIGS);
  },

  getDayWorkingIntervals(baseDayInput: Date, config: ShiftConfig): { start: number; end: number }[] {
    const baseDay = startOfDay(baseDayInput);
    if (!config || !config.shifts || config.shifts.length === 0) return [];
    if (baseDay.getDay() === 0 && !config.workOnSunday) return [];

    const dayStart = baseDay.getTime();
    const nextDay = addDays(baseDay, 1);
    const dayEnd = startOfDay(nextDay).getTime();
    const prevDay = addDays(baseDay, -1);

    const parseTimeOnDate = (timeStr: string, date: Date): number => {
      const [h, m] = String(timeStr || '00:00').split(':').map(Number);
      return setSeconds(setMinutes(setHours(date, h || 0), m || 0), 0).getTime();
    };

    const rawIntervals: { start: number; end: number }[] = [];

    // 1. Shifts starting on baseDay (including overnight part clipped to dayEnd)
    config.shifts.forEach(shift => {
      if (!shift.start || !shift.end) return;
      const s = parseTimeOnDate(shift.start, baseDay);
      let e = parseTimeOnDate(shift.end, baseDay);
      if (e <= s) e = parseTimeOnDate(shift.end, nextDay);
      const clippedStart = Math.max(s, dayStart);
      const clippedEnd = Math.min(e, dayEnd);
      if (clippedEnd > clippedStart) {
        rawIntervals.push({ start: clippedStart, end: clippedEnd });
      }
    });

    // 2. Overnight tail on baseDay from prevDay shifts (if prevDay is a working day)
    if (!(prevDay.getDay() === 0 && !config.workOnSunday)) {
      config.shifts.forEach(shift => {
        if (!shift.start || !shift.end) return;
        const sPrev = parseTimeOnDate(shift.start, prevDay);
        const eSameAsBase = parseTimeOnDate(shift.end, prevDay);
        if (eSameAsBase <= sPrev) {
          const tailEnd = parseTimeOnDate(shift.end, baseDay);
          const clippedEnd = Math.min(tailEnd, dayEnd);
          if (clippedEnd > dayStart) {
            rawIntervals.push({ start: dayStart, end: clippedEnd });
          }
        }
      });
    }

    if (rawIntervals.length === 0) return [];

    // 3. Collect breaks intersecting [dayStart, dayEnd)
    const breakIntervals: { start: number; end: number }[] = [];
    (config.breaks || []).forEach(brk => {
      if (!brk.start || !brk.end) return;
      const bs = parseTimeOnDate(brk.start, baseDay);
      let be = parseTimeOnDate(brk.end, baseDay);
      if (be <= bs) be = parseTimeOnDate(brk.end, nextDay);
      const cs = Math.max(bs, dayStart);
      const ce = Math.min(be, dayEnd);
      if (ce > cs) breakIntervals.push({ start: cs, end: ce });

      // Overnight break tail from prevDay
      const bsPrev = parseTimeOnDate(brk.start, prevDay);
      const bePrev = parseTimeOnDate(brk.end, prevDay);
      if (bePrev <= bsPrev) {
        const tailEnd = Math.min(parseTimeOnDate(brk.end, baseDay), dayEnd);
        if (tailEnd > dayStart) breakIntervals.push({ start: dayStart, end: tailEnd });
      }
    });

    // 4. Subtract breaks from raw shift intervals
    let remaining = rawIntervals;
    breakIntervals.forEach(brk => {
      const nextList: { start: number; end: number }[] = [];
      remaining.forEach(inv => {
        if (brk.end > inv.start && brk.start < inv.end) {
          if (brk.start > inv.start) nextList.push({ start: inv.start, end: brk.start });
          if (brk.end < inv.end) nextList.push({ start: brk.end, end: inv.end });
        } else {
          nextList.push(inv);
        }
      });
      remaining = nextList;
    });

    if (remaining.length === 0) return [];

    // 5. Sort and merge adjacent/overlapping intervals
    remaining.sort((a, b) => a.start - b.start);
    const merged: { start: number; end: number }[] = [remaining[0]];
    for (let i = 1; i < remaining.length; i++) {
      const last = merged[merged.length - 1];
      const cur = remaining[i];
      if (cur.start <= last.end) {
        last.end = Math.max(last.end, cur.end);
      } else {
        merged.push({ ...cur });
      }
    }
    return merged;
  },

  getStageDailyAvailableSeconds(dateInput: Date, stageId: StageId, shiftConfigsArg?: ShiftConfig[]): number {
    const shiftConfigs = shiftConfigsArg || this.getShiftConfigs();
    const config = shiftConfigs.find(c => c.stageId === stageId);
    if (!config) return 0;
    const intervals = this.getDayWorkingIntervals(dateInput, config);
    return Math.round(intervals.reduce((sum, inv) => sum + Math.max(0, inv.end - inv.start) / 1000, 0));
  },

  getStageRepresentativeDailySeconds(stageId: StageId, shiftConfigsArg?: ShiftConfig[]): number {
    const shiftConfigs = shiftConfigsArg || this.getShiftConfigs();
    const config = shiftConfigs.find(c => c.stageId === stageId);
    if (!config || !config.shifts || config.shifts.length === 0) return 0;
    // Use Wednesday in steady state (workOnSunday: true for prevDay tail calculation)
    const wed = new Date(2026, 10, 25, 0, 0, 0, 0);
    const intervals = this.getDayWorkingIntervals(wed, { ...config, workOnSunday: true });
    return Math.round(intervals.reduce((sum, inv) => sum + Math.max(0, inv.end - inv.start) / 1000, 0));
  },

  getMachineDailyAvailableSeconds(
    stageId: StageId,
    machineNameOrKey: string | undefined,
    dateInput: Date,
    shiftConfigsArg?: ShiftConfig[],
    machineStatusesArg?: MachineStatusConfig[]
  ): number {
    const mKey = normalizeMachineKey(machineNameOrKey);
    if (mKey) {
      const statuses = machineStatusesArg || this.getMachineStatuses();
      const found = statuses.find(
        s => s.stageId === stageId && (s.machineKey === mKey || normalizeMachineKey(s.machineName) === mKey)
      );
      if (found && found.status === 'BROKEN') {
        return 0;
      }
    }
    return this.getStageDailyAvailableSeconds(dateInput, stageId, shiftConfigsArg);
  },

  subtractBusyIntervals(
    baseIntervals: { start: number; end: number }[],
    busyIntervals: { start: number; end: number }[]
  ): { start: number; end: number }[] {
    if (!baseIntervals || baseIntervals.length === 0) return [];
    if (!busyIntervals || busyIntervals.length === 0) return baseIntervals.map(b => ({ ...b }));

    let remaining = baseIntervals.map(b => ({ ...b }));
    for (const busy of busyIntervals) {
      if (busy.end <= busy.start) continue;
      const next: { start: number; end: number }[] = [];
      for (const inv of remaining) {
        if (busy.end > inv.start && busy.start < inv.end) {
          if (busy.start > inv.start) next.push({ start: inv.start, end: busy.start });
          if (busy.end < inv.end) next.push({ start: busy.end, end: inv.end });
        } else {
          next.push(inv);
        }
      }
      remaining = next;
      if (remaining.length === 0) break;
    }
    return remaining;
  },

  clipRangeToWorkingIntervals(
    rangeStart: number,
    rangeEnd: number,
    stageId: StageId,
    shiftConfigs: ShiftConfig[],
    includeOvertimeSameDay: boolean = false
  ): { start: number; end: number }[] {
    if (!rangeStart || !rangeEnd || rangeEnd <= rangeStart) return [];
    const config = shiftConfigs.find(c => c.stageId === stageId);
    if (!config || !config.shifts || config.shifts.length === 0) {
      return [{ start: rangeStart, end: rangeEnd }];
    }
    const out: { start: number; end: number }[] = [];
    let currentDay = startOfDay(new Date(rangeStart));
    const endDayMs = startOfDay(new Date(rangeEnd)).getTime();
    for (let guard = 0; guard < 365 && currentDay.getTime() <= endDayMs; guard++) {
      const workInvs = this.getDayWorkingIntervals(currentDay, config);
      let effectiveInvs = workInvs;
      if (includeOvertimeSameDay && workInvs.length > 0) {
        const dayEndCap = startOfDay(addDays(currentDay, 1)).getTime() - 1000;
        const lastWorkEnd = workInvs[workInvs.length - 1].end;
        if (dayEndCap > lastWorkEnd) {
          effectiveInvs = [...workInvs, { start: lastWorkEnd, end: dayEndCap }];
        }
      }
      for (const inv of effectiveInvs) {
        const s = Math.max(inv.start, rangeStart);
        const e = Math.min(inv.end, rangeEnd);
        if (e > s) out.push({ start: s, end: e });
      }
      currentDay = addDays(currentDay, 1);
    }
    return out;
  },

  sumIntervalsOverlapMs(
    busyIntervals: { start: number; end: number }[],
    windowIntervals: { start: number; end: number }[]
  ): number {
    if (!busyIntervals || busyIntervals.length === 0 || !windowIntervals || windowIntervals.length === 0) {
      return 0;
    }
    const sorted = busyIntervals
      .filter(b => b.end > b.start)
      .sort((a, b) => a.start - b.start);
    if (sorted.length === 0) return 0;

    const merged: { start: number; end: number }[] = [{ ...sorted[0] }];
    for (let i = 1; i < sorted.length; i++) {
      const last = merged[merged.length - 1];
      if (sorted[i].start <= last.end) {
        last.end = Math.max(last.end, sorted[i].end);
      } else {
        merged.push({ ...sorted[i] });
      }
    }

    let total = 0;
    for (const w of windowIntervals) {
      for (const b of merged) {
        const s = Math.max(w.start, b.start);
        const e = Math.min(w.end, b.end);
        if (e > s) total += (e - s);
      }
    }
    return total;
  },

  reserveMachineSegments(
    occupiedMap: Map<string, { start: number; end: number }[]>,
    stageId: StageId,
    segments: { start: number; end: number }[],
    machineWorkloads: { machineKey: string; timeSecPerUnit: number; isParallel?: boolean }[],
    qty: number,
    fallbackKeys: string[]
  ) {
    if (!segments || segments.length === 0) return;
    if (machineWorkloads && machineWorkloads.length > 1) {
      const allParallel = machineWorkloads.every(w => w.isParallel);
      machineWorkloads.forEach((w, idx) => {
        if (!w.machineKey) return;
        const blockMs = Math.max(1000, w.timeSecPerUnit * Math.max(1, qty) * 1000);
        const fromEnd = !allParallel && !w.isParallel && idx === machineWorkloads.length - 1;
        const trimmed = this.trimSegmentsToDuration(segments, blockMs, fromEnd);
        if (trimmed.length === 0) return;
        const mapKey = `${stageId}::${w.machineKey}`;
        const arr = occupiedMap.get(mapKey) || [];
        arr.push(...trimmed);
        occupiedMap.set(mapKey, arr);
      });
      return;
    }

    let finalSegments = segments;
    if (machineWorkloads && machineWorkloads.length === 1 && machineWorkloads[0].timeSecPerUnit > 0) {
      const blockMs = Math.max(1000, machineWorkloads[0].timeSecPerUnit * Math.max(1, qty) * 1000);
      finalSegments = this.trimSegmentsToDuration(segments, blockMs, false);
    }
    if (finalSegments.length === 0) return;
    const keys = (machineWorkloads && machineWorkloads.length === 1 && machineWorkloads[0].machineKey)
      ? [machineWorkloads[0].machineKey]
      : fallbackKeys;
    keys.forEach(k => {
      const mapKey = `${stageId}::${k}`;
      const arr = occupiedMap.get(mapKey) || [];
      arr.push(...finalSegments);
      occupiedMap.set(mapKey, arr);
    });
  },

  scheduleTaskWithMachineQueue(
    readyTime: number,
    durationMs: number,
    stageId: StageId,
    machineKeys: string[],
    shiftConfigs: ShiftConfig[],
    occupiedMap: Map<string, { start: number; end: number }[]>,
    overflowMode: 'ROLLOVER_NEXT_DAY' | 'OVERTIME_SAME_DAY' = 'ROLLOVER_NEXT_DAY',
    machineWorkloadsMs?: { machineKey: string; timeMs: number }[]
  ): {
    start: number;
    end: number;
    allocatedSegments: { start: number; end: number }[];
    overflowDates: string[];
    overtimeDates: string[];
    under22hOverflowDates: string[];
    otMsByDate: Record<string, number>;
  } {
    const keys = machineKeys && machineKeys.length > 0 ? machineKeys : ['__default__'];
    const workloads = (machineWorkloadsMs && machineWorkloadsMs.length > 0)
      ? machineWorkloadsMs
      : keys.map(k => ({ machineKey: k, timeMs: Math.max(0, durationMs) }));
    const isMultiMachinePipeline = workloads.length > 1;

    const config = shiftConfigs.find(c => c.stageId === stageId);
    const busyCombined: { start: number; end: number }[] = [];
    if (!isMultiMachinePipeline) {
      const singleKey = workloads[0]?.machineKey || keys[0];
      const list = occupiedMap.get(`${stageId}::${singleKey}`);
      if (list && list.length > 0) busyCombined.push(...list);
    }

    if (!config || !config.shifts || config.shifts.length === 0) {
      let s = readyTime;
      busyCombined.sort((a, b) => a.start - b.start);
      for (const b of busyCombined) {
        if (s >= b.start && s < b.end) s = b.end;
      }
      const e = s + Math.max(0, durationMs);
      const segs = durationMs > 0 ? [{ start: s, end: e }] : [];
      return { start: s, end: e, allocatedSegments: segs, overflowDates: [], overtimeDates: [], under22hOverflowDates: [], otMsByDate: {} };
    }

    const UNDER_22H_MS = 22 * 3600 * 1000;
    const repDailyMs = this.getStageRepresentativeDailySeconds(stageId, shiftConfigs) * 1000;

    let currentDay = startOfDay(new Date(readyTime));
    let cursor = readyTime;
    let remaining = Math.max(0, durationMs);
    let firstStart: number | null = null;
    let lastEnd: number = readyTime;
    const allocatedSegments: { start: number; end: number }[] = [];
    const overflowDates: string[] = [];
    const overtimeDates: string[] = [];
    const under22hOverflowDates: string[] = [];
    const otMsByDate: Record<string, number> = {};

    if (remaining === 0) {
      for (let day = 0; day < 365; day++) {
        const dayWork = this.getDayWorkingIntervals(currentDay, config);
        const freeSlots = this.subtractBusyIntervals(dayWork, busyCombined);
        for (const slot of freeSlots) {
          if (cursor < slot.end) {
            const t = cursor < slot.start ? slot.start : cursor;
            return { start: t, end: t, allocatedSegments: [], overflowDates: [], overtimeDates: [], under22hOverflowDates: [], otMsByDate: {} };
          }
        }
        currentDay = addDays(currentDay, 1);
        cursor = currentDay.getTime();
      }
      return { start: readyTime, end: readyTime, allocatedSegments: [], overflowDates: [], overtimeDates: [], under22hOverflowDates: [], otMsByDate: {} };
    }

    for (let day = 0; day < 365 && remaining > 0; day++) {
      const dayWork = this.getDayWorkingIntervals(currentDay, config);
      if (dayWork.length === 0) {
        currentDay = addDays(currentDay, 1);
        cursor = currentDay.getTime();
        continue;
      }

      const dayAvailMs = dayWork.reduce((sum, inv) => sum + Math.max(0, inv.end - inv.start), 0);
      const effectiveDailyCapMs = repDailyMs > 0 ? Math.max(dayAvailMs, repDailyMs) : dayAvailMs;
      const isUnder22h = effectiveDailyCapMs > 0 && effectiveDailyCapMs < UNDER_22H_MS;
      const lastWorkEnd = dayWork[dayWork.length - 1].end;
      const dayEndCap = startOfDay(addDays(currentDay, 1)).getTime() - 1000;
      const initialCursorOnDay = cursor;

      let usedToday = false;
      let allocatedMsToday = 0;
      let isCapacityFullToday = false;
      let otBusyList: { start: number; end: number }[] = busyCombined;

      if (!isMultiMachinePipeline) {
        const alreadyBusyMsOnDay = this.sumIntervalsOverlapMs(busyCombined, dayWork);
        const freeSlots = this.subtractBusyIntervals(dayWork, busyCombined);

        for (const slot of freeSlots) {
          if (cursor >= slot.end) continue;
          const segStart = Math.max(cursor, slot.start);
          const avail = slot.end - segStart;
          if (avail <= 0) continue;
          const take = Math.min(remaining, avail);
          const segEnd = segStart + take;
          allocatedSegments.push({ start: segStart, end: segEnd });
          if (firstStart === null) firstStart = segStart;
          lastEnd = segEnd;
          remaining -= take;
          allocatedMsToday += take;
          cursor = segEnd;
          usedToday = true;
          if (remaining <= 0) break;
        }

        if (remaining > 0) {
          const totalUsedOnDay = alreadyBusyMsOnDay + allocatedMsToday;
          isCapacityFullToday = totalUsedOnDay >= (dayAvailMs - 1000) && (usedToday || initialCursorOnDay < lastWorkEnd);
        }
      } else {
        // Multi-machine pipeline: kiểm tra năng lực thực tế trên từng máy riêng biệt thay vì gộp union chặn chéo các máy
        const remFraction = durationMs > 0 ? Math.min(1, remaining / durationMs) : 0;
        const machineStats = workloads.map(w => {
          const mBusy = occupiedMap.get(`${stageId}::${w.machineKey}`) || [];
          const alreadyBusyMs = this.sumIntervalsOverlapMs(mBusy, dayWork);
          const remCapMs = Math.max(0, dayAvailMs - alreadyBusyMs);
          const needMs = w.timeMs * remFraction;
          const ratio = needMs > 0 ? Math.min(1, remCapMs / needMs) : 1;
          return { ...w, mBusy, alreadyBusyMs, remCapMs, needMs, ratio };
        });

        let fitFractionByCap = 1;
        let bnMachine = machineStats[0];
        machineStats.forEach(ms => {
          if (ms.ratio < fitFractionByCap) {
            fitFractionByCap = ms.ratio;
          }
          if (
            ms.ratio < bnMachine.ratio ||
            (Math.abs(ms.ratio - bnMachine.ratio) < 1e-6 && ms.timeMs > bnMachine.timeMs)
          ) {
            bnMachine = ms;
          }
        });

        otBusyList = bnMachine.mBusy;
        const maxDurationAllowedToday = fitFractionByCap >= 0.9999
          ? remaining
          : Math.max(0, Math.floor(remaining * fitFractionByCap));

        let remainingToAllocToday = maxDurationAllowedToday;
        const freeSlots = this.subtractBusyIntervals(dayWork, bnMachine.mBusy);

        for (const slot of freeSlots) {
          if (remainingToAllocToday <= 0) break;
          if (cursor >= slot.end) continue;
          const segStart = Math.max(cursor, slot.start);
          const avail = slot.end - segStart;
          if (avail <= 0) continue;
          const take = Math.min(remainingToAllocToday, avail);
          const segEnd = segStart + take;
          allocatedSegments.push({ start: segStart, end: segEnd });
          if (firstStart === null) firstStart = segStart;
          lastEnd = segEnd;
          remaining -= take;
          remainingToAllocToday -= take;
          allocatedMsToday += take;
          cursor = segEnd;
          usedToday = true;
        }

        if (remaining > 0) {
          const allocFractionOfWholePO = durationMs > 0 ? (allocatedMsToday / durationMs) : 0;
          const anyMachineReachedFull = machineStats.some(ms => {
            if (ms.timeMs <= 0) return false;
            const totalW = ms.alreadyBusyMs + allocFractionOfWholePO * ms.timeMs;
            return totalW >= (dayAvailMs - 1000);
          });
          const anyMachineAlreadyFullAndBlocked = fitFractionByCap < 0.9999 && machineStats.some(ms => ms.timeMs > 0 && ms.remCapMs <= 1000);
          isCapacityFullToday = (anyMachineReachedFull || anyMachineAlreadyFullAndBlocked) && (usedToday || initialCursorOnDay < lastWorkEnd);
        }
      }

      if (remaining > 0) {
        const dLabel = format(currentDay, 'dd/MM');
        if (isCapacityFullToday && isUnder22h && !under22hOverflowDates.includes(dLabel)) {
          under22hOverflowDates.push(dLabel);
        }

        if (overflowMode === 'OVERTIME_SAME_DAY' && isUnder22h && isCapacityFullToday) {
          if (!overtimeDates.includes(dLabel)) overtimeDates.push(dLabel);
          otMsByDate[dLabel] = (otMsByDate[dLabel] || 0) + remaining;

          const otWindowStart = Math.max(cursor, lastWorkEnd);
          if (otWindowStart < dayEndCap) {
            const otFreeSlots = this.subtractBusyIntervals(
              [{ start: otWindowStart, end: dayEndCap }],
              otBusyList
            );
            for (const slot of otFreeSlots) {
              const segStart = Math.max(otWindowStart, slot.start);
              const avail = slot.end - segStart;
              if (avail <= 0) continue;
              const take = Math.min(remaining, avail);
              const segEnd = segStart + take;
              allocatedSegments.push({ start: segStart, end: segEnd });
              if (firstStart === null) firstStart = segStart;
              lastEnd = segEnd;
              remaining -= take;
              cursor = segEnd;
              if (remaining <= 0) break;
            }
          }

          if (remaining > 0) {
            if (firstStart === null) firstStart = Math.min(lastWorkEnd, dayEndCap);
            lastEnd = dayEndCap;
            const segStartFallback = Math.min(Math.max(otWindowStart, lastWorkEnd), dayEndCap - 1000);
            if (dayEndCap > segStartFallback) {
              allocatedSegments.push({ start: segStartFallback, end: dayEndCap });
            }
            remaining = 0;
          }
          break;
        }

        if (usedToday && isCapacityFullToday && !overflowDates.includes(dLabel)) {
          overflowDates.push(dLabel);
        }
        currentDay = addDays(currentDay, 1);
        cursor = currentDay.getTime();
      }
    }

    if (firstStart === null) {
      firstStart = readyTime;
      lastEnd = readyTime + durationMs;
    } else if (remaining > 0) {
      lastEnd = cursor + remaining;
    }

    return {
      start: firstStart,
      end: lastEnd,
      allocatedSegments,
      overflowDates,
      overtimeDates,
      under22hOverflowDates,
      otMsByDate
    };
  },

  trimSegmentsToDuration(
    segments: { start: number; end: number }[],
    maxDurationMs: number,
    fromEnd: boolean = false
  ): { start: number; end: number }[] {
    if (!segments || segments.length === 0 || maxDurationMs <= 0) return [];
    let remaining = maxDurationMs;
    if (!fromEnd) {
      const out: { start: number; end: number }[] = [];
      for (const seg of segments) {
        if (remaining <= 0) break;
        const len = seg.end - seg.start;
        if (len <= 0) continue;
        if (len <= remaining) {
          out.push({ start: seg.start, end: seg.end });
          remaining -= len;
        } else {
          out.push({ start: seg.start, end: seg.start + remaining });
          remaining = 0;
        }
      }
      return out;
    } else {
      const outRev: { start: number; end: number }[] = [];
      for (let i = segments.length - 1; i >= 0 && remaining > 0; i--) {
        const seg = segments[i];
        const len = seg.end - seg.start;
        if (len <= 0) continue;
        if (len <= remaining) {
          outRev.push({ start: seg.start, end: seg.end });
          remaining -= len;
        } else {
          outRev.push({ start: seg.end - remaining, end: seg.end });
          remaining = 0;
        }
      }
      return outRev.reverse();
    }
  },

  buildOccupiedMachineIntervals(
    excludeMasterPoId?: string,
    ordersArg?: ProductionOrder[],
    contextArg?: {
      shiftConfigs?: ShiftConfig[];
      norms?: ProductivityNorm[];
      partsList?: Part[];
      machineStatuses?: MachineStatusConfig[];
    }
  ): Map<string, { start: number; end: number }[]> {
    const occupiedMap = new Map<string, { start: number; end: number }[]>();
    const orders = ordersArg || this.getProductionOrders();
    const shiftConfigs = contextArg?.shiftConfigs || this.getShiftConfigs();
    const norms = contextArg?.norms || this.getNorms();
    const partsList = contextArg?.partsList || this.getParts();
    const machineStatuses = contextArg?.machineStatuses || this.getMachineStatuses();
    const partsMap = new Map<string, Part>(partsList.map(p => [p.id.trim().toUpperCase(), p]));
    const now = Math.floor(Date.now() / 1000) * 1000;

    const masterStatusMap = new Map<string, string>();
    orders.forEach(o => {
      if (!o.masterPoId) {
        masterStatusMap.set(o.id, o.status);
      }
    });

    const normalizeLookupKey = (s: any): string => {
      if (!s) return '';
      return String(s)
        .replace(/\u00A0/g, ' ')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/g, 'd')
        .replace(/Đ/g, 'd')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '');
    };

    const getSteps = (partId: string, stageId: StageId): ProductivityNorm[] => {
      const sortSteps = (list: ProductivityNorm[]) => [...list].sort((a, b) => (a.stepOrder ?? 0) - (b.stepOrder ?? 0));
      let matches = norms.filter(n => n.stageId === stageId && n.partId === partId);
      if (matches.length > 0) return sortSteps(matches);
      const upper = partId.trim().toUpperCase();
      matches = norms.filter(n => n.stageId === stageId && n.partId.trim().toUpperCase() === upper);
      if (matches.length > 0) return sortSteps(matches);
      const pt = partsMap.get(upper);
      if (pt?.name) {
        const cleanName = normalizeLookupKey(pt.name);
        matches = norms.filter(n => n.stageId === stageId && (
          normalizeLookupKey(n.partId) === cleanName ||
          (n.partName && normalizeLookupKey(n.partName) === cleanName)
        ));
        if (matches.length > 0) return sortSteps(matches);
      }
      const cleanId = normalizeLookupKey(partId);
      return sortSteps(norms.filter(n => n.stageId === stageId && normalizeKeySafe(n.partId) === cleanId));
    };

    const normalizeKeySafe = (s: any) => normalizeLookupKey(s);

    const activeSubOrders = orders
      .filter(po => {
        if (!po.stageId) return false;
        if (po.status === 'COMPLETED' || po.status === 'REJECTED') return false;
        if (excludeMasterPoId && (po.masterPoId === excludeMasterPoId || po.id === excludeMasterPoId)) return false;
        if (po.masterPoId) {
          const masterStatus = masterStatusMap.get(po.masterPoId);
          // Skip sub-POs whose master PO is completed, rejected, or no longer exists
          if (!masterStatus || masterStatus === 'COMPLETED' || masterStatus === 'REJECTED') return false;
        }
        const remainingQty = (po.targetQuantity || 0) - (po.producedQuantity || 0);
        if (remainingQty <= 0) return false;
        if (!po.plannedStartTime || !po.expectedCompletionTime || po.expectedCompletionTime <= po.plannedStartTime) return false;
        if (po.expectedCompletionTime <= now) return false;
        return true;
      })
      .sort((a, b) => (a.plannedStartTime || 0) - (b.plannedStartTime || 0));

    activeSubOrders.forEach(po => {
      const remainingQty = Math.max(0, (po.targetQuantity || 0) - (po.producedQuantity || 0));
      if (remainingQty <= 0) return;

      const steps = getSteps(po.partId, po.stageId!);
      const calc = calculateStageStepDuration(steps, remainingQty, po.stageId, machineStatuses);
      // Do not reserve broken machine without replacement in occupied queue
      if (calc.unresolvedBrokenMachines.length > 0) return;

      const rangeStart = Math.max(po.plannedStartTime!, now);
      const includeOt = po.capacityOverflowMode === 'OVERTIME_SAME_DAY' || Boolean(po.overtimeDates && po.overtimeDates.length > 0);
      const segments = this.clipRangeToWorkingIntervals(rangeStart, po.expectedCompletionTime!, po.stageId!, shiftConfigs, includeOt);
      if (segments.length === 0) return;

      if (calc.blocks.length > 1) {
        const keySecMap = new Map<string, number>();
        const orderedKeys: string[] = [];
        calc.blocks.forEach(b => {
          if (!b.machineKey) return;
          if (!keySecMap.has(b.machineKey)) orderedKeys.push(b.machineKey);
          keySecMap.set(b.machineKey, (keySecMap.get(b.machineKey) || 0) + b.timeSec);
        });
        const allParallel = Boolean(calc.hasOnlyParallelStations);
        orderedKeys.forEach((k, idx) => {
          const blockMs = Math.max(1000, (keySecMap.get(k) || 0) * remainingQty * 1000);
          const trimmed = this.trimSegmentsToDuration(segments, blockMs, !allParallel && idx === orderedKeys.length - 1);
          if (trimmed.length === 0) return;
          const mapKey = `${po.stageId}::${k}`;
          const arr = occupiedMap.get(mapKey) || [];
          arr.push(...trimmed);
          occupiedMap.set(mapKey, arr);
        });
        return;
      }

      const keys = calc.machineKeys.length > 0
        ? calc.machineKeys
        : (po.assignedMachines && po.assignedMachines.length > 0
            ? po.assignedMachines.map(m => normalizeMachineKey(m)).filter(Boolean)
            : [po.stageId === 'LASER' ? '__laser__' : '__default__']);

      const reservedSegments = (steps.length > 0 && calc.durationSec > 0)
        ? this.trimSegmentsToDuration(segments, Math.max(1000, calc.durationSec * 1000), false)
        : segments;
      if (reservedSegments.length === 0) return;

      keys.forEach(k => {
        const mapKey = `${po.stageId}::${k}`;
        const arr = occupiedMap.get(mapKey) || [];
        arr.push(...reservedSegments);
        occupiedMap.set(mapKey, arr);
      });
    });

    return occupiedMap;
  },

  getNextWorkingTime(timestamp: number, stageId: StageId, shiftConfigs: ShiftConfig[]): number {
    const config = shiftConfigs.find(c => c.stageId === stageId);
    if (!config || !config.shifts || config.shifts.length === 0) return timestamp;

    let currentDay = startOfDay(new Date(timestamp));
    let cursor = timestamp;

    for (let day = 0; day < 365; day++) {
      const workingIntervals = this.getDayWorkingIntervals(currentDay, config);
      for (const inv of workingIntervals) {
        if (cursor < inv.end) {
          return cursor < inv.start ? inv.start : cursor;
        }
      }
      currentDay = addDays(currentDay, 1);
      cursor = currentDay.getTime();
    }
    return timestamp;
  },

  getPreviousWorkingTime(timestamp: number, stageId: StageId, shiftConfigs: ShiftConfig[]): number {
    const config = shiftConfigs.find(c => c.stageId === stageId);
    if (!config || !config.shifts || config.shifts.length === 0) return timestamp;

    let currentDay = startOfDay(new Date(timestamp));
    let cursor = timestamp;

    for (let day = 0; day < 365; day++) {
      const workingIntervals = this.getDayWorkingIntervals(currentDay, config);
      for (let i = workingIntervals.length - 1; i >= 0; i--) {
        const inv = workingIntervals[i];
        if (cursor > inv.start) {
          return cursor > inv.end ? inv.end : cursor;
        }
      }
      cursor = currentDay.getTime();
      currentDay = addDays(currentDay, -1);
    }
    return timestamp;
  },

  calculateStartTime(endTime: number, durationMs: number, stageId: StageId, shiftConfigs: ShiftConfig[]): number {
    if (durationMs <= 0) return endTime;
    const config = shiftConfigs.find(c => c.stageId === stageId);
    if (!config || !config.shifts || config.shifts.length === 0) return endTime - durationMs;

    let remaining = durationMs;
    let cursor = this.getPreviousWorkingTime(endTime, stageId, shiftConfigs);
    let currentDay = startOfDay(new Date(cursor));

    for (let day = 0; day < 365 && remaining > 0; day++) {
      const workingIntervals = this.getDayWorkingIntervals(currentDay, config);
      for (let i = workingIntervals.length - 1; i >= 0; i--) {
        const inv = workingIntervals[i];
        if (cursor <= inv.start) continue;
        const endInInv = Math.min(cursor, inv.end);
        const available = endInInv - inv.start;
        if (available >= remaining) {
          return endInInv - remaining;
        }
        remaining -= available;
        cursor = inv.start;
      }
      cursor = currentDay.getTime();
      currentDay = addDays(currentDay, -1);
    }
    return cursor - remaining;
  },

  calculateEndTime(startTime: number, durationMs: number, stageId: StageId, shiftConfigs: ShiftConfig[]): number {
    if (durationMs <= 0) return startTime;
    const config = shiftConfigs.find(c => c.stageId === stageId);
    if (!config || !config.shifts || config.shifts.length === 0) return startTime + durationMs;

    let remaining = durationMs;
    let cursor = this.getNextWorkingTime(startTime, stageId, shiftConfigs);
    let currentDay = startOfDay(new Date(cursor));

    for (let day = 0; day < 365 && remaining > 0; day++) {
      const workingIntervals = this.getDayWorkingIntervals(currentDay, config);
      for (const inv of workingIntervals) {
        if (cursor >= inv.end) continue;
        const startInInv = Math.max(cursor, inv.start);
        const available = inv.end - startInInv;
        if (available >= remaining) {
          return startInInv + remaining;
        }
        remaining -= available;
        cursor = inv.end;
      }
      currentDay = addDays(currentDay, 1);
      cursor = currentDay.getTime();
    }
    return cursor + remaining;
  },

  forceCompleteMasterPO(masterPoId: string) {
    const pos = this.getProductionOrders();
    const masterPo = pos.find(p => p.id === masterPoId);
    if (!masterPo) return;
    
    // Complete master PO
    masterPo.status = 'COMPLETED';
    if (!masterPo.completedAt) masterPo.completedAt = Date.now();
    
    // Complete sub POs that are not already completed
    const subPos = pos.filter(p => p.masterPoId === masterPoId);
    subPos.forEach(sub => {
      sub.status = 'COMPLETED';
      if (!sub.completedAt) sub.completedAt = Date.now();
    });
    
    this.saveProductionOrders(pos);
    persistProductionOrdersToSupabase([masterPo, ...subPos]);
  },

  async forceCompleteOddPO(poId: string) {
    const pos = this.getProductionOrders();
    const targetPo = pos.find(p => p.id === poId);
    if (!targetPo) return;

    const now = Date.now();
    const targetQty = Math.max(0, Number(targetPo.targetQuantity) || 0);
    targetPo.producedQuantity = Math.max(targetPo.producedQuantity || 0, targetQty);
    targetPo.exportedQuantity = Math.max(targetPo.exportedQuantity || 0, targetQty);
    targetPo.status = 'COMPLETED';
    if (!targetPo.completedAt) targetPo.completedAt = now;

    const subPos = pos.filter(p => p.masterPoId === poId);
    subPos.forEach(sub => {
      const subTarget = Math.max(0, Number(sub.targetQuantity) || 0);
      sub.producedQuantity = Math.max(sub.producedQuantity || 0, subTarget);
      sub.exportedQuantity = Math.max(sub.exportedQuantity || 0, subTarget);
      sub.status = 'COMPLETED';
      if (!sub.completedAt) sub.completedAt = now;
    });

    this.saveProductionOrders(pos);
    await persistProductionOrdersToSupabase([targetPo, ...subPos]);
  },

  async repairCompletedOddPOs(): Promise<number> {
    const pos = this.getProductionOrders();
    const updated: ProductionOrder[] = [];

    pos.forEach(po => {
      const isOdd = Boolean(
        po.isOddPO ||
        po.id.startsWith('PO-LE') ||
        (po.note && (po.note.includes('Dư Lẻ') || po.note.includes('Tồn Lẻ')))
      );
      const targetQty = Math.max(0, Number(po.targetQuantity) || 0);
      if (
        isOdd &&
        po.status === 'COMPLETED' &&
        targetQty > 0 &&
        ((po.producedQuantity || 0) < targetQty || (po.exportedQuantity || 0) < targetQty)
      ) {
        po.producedQuantity = Math.max(po.producedQuantity || 0, targetQty);
        po.exportedQuantity = Math.max(po.exportedQuantity || 0, targetQty);
        if (!po.completedAt) po.completedAt = Date.now();
        updated.push(po);
      }
    });

    if (updated.length > 0) {
      this.saveProductionOrders(pos);
      await persistProductionOrdersToSupabase(updated);
    }
    return updated.length;
  },

  async createMasterPO(
    modelId: string, 
    quantity: number, 
    plannedStartTime?: number, 
    customLeadTime?: number, 
    idPrefix: string = "PO", 
    targetStageId?: string, 
    selectedLaserPartIds?: string[], 
    customNote?: string, 
    excelRequiredDate?: number,
    isRMA?: boolean,
    capacityOverflowMode: 'ROLLOVER_NEXT_DAY' | 'OVERTIME_SAME_DAY' = 'ROLLOVER_NEXT_DAY'
  ) {
    if (isRMA && idPrefix === "PO") {
      idPrefix = "PO-RMA";
    }
    const { masterPo, allChildPOs } = this.calculateMasterPOSchedule(
      modelId, 
      quantity, 
      plannedStartTime, 
      customLeadTime, 
      idPrefix, 
      targetStageId, 
      selectedLaserPartIds, 
      customNote, 
      excelRequiredDate,
      undefined,
      undefined,
      isRMA,
      capacityOverflowMode
    );
    if (plannedStartTime) {
      const deadlines = this.getPOTargetDeadlines();
      deadlines[masterPo.id] = plannedStartTime;
      this.savePOTargetDeadlines(deadlines);
    }
    if (capacityOverflowMode === 'OVERTIME_SAME_DAY' || (masterPo.overtimeDates && masterPo.overtimeDates.length > 0) || (masterPo.capacityOverflowDates && masterPo.capacityOverflowDates.length > 0)) {
      const modes = this.getPOOverflowModes();
      modes[masterPo.id] = {
        mode: capacityOverflowMode,
        overflowDates: masterPo.capacityOverflowDates,
        overtimeDates: masterPo.overtimeDates
      };
      allChildPOs.forEach(cp => {
        if (cp.capacityOverflowMode === 'OVERTIME_SAME_DAY' || (cp.overtimeDates && cp.overtimeDates.length > 0) || (cp.capacityOverflowDates && cp.capacityOverflowDates.length > 0)) {
          modes[cp.id] = {
            mode: cp.capacityOverflowMode || capacityOverflowMode,
            overflowDates: cp.capacityOverflowDates,
            overtimeDates: cp.overtimeDates
          };
        }
      });
      this.savePOOverflowModes(modes);
    }
    const pos = this.getProductionOrders();
    const updatedPOs = [masterPo, ...allChildPOs, ...pos];
    // 1. Lưu tức thì vào Cache & LocalStorage (UI hiển thị 0ms lag)
    this.saveProductionOrders(updatedPOs);
    // 2. Đẩy lên Supabase ngầm đồng thời song song với Promise.all & Broadcast
    persistProductionOrdersToSupabase([masterPo, ...allChildPOs]).catch(err => {
      console.warn('[Supabase] persistProductionOrders error:', err);
    });
    return masterPo;
  },

  async createBatchMasterPOs(orders: {
    modelId: string;
    quantity: number;
    expectedCompletionTime?: number;
    customLeadTime?: number;
    idPrefix?: string;
    customNote?: string;
    excelRequiredDate?: number;
  }[]) {
    if (!orders || orders.length === 0) return [];
    const pos = this.getProductionOrders();
    const newMasterPOs: ProductionOrder[] = [];
    const newChildPOs: ProductionOrder[] = [];
    const existingIdSet = new Set(pos.map(p => p.id));
    const shiftConfigs = this.getShiftConfigs();
    const norms = this.getNorms();
    const partsList = this.getParts();
    const machineStatuses = this.getMachineStatuses();
    const runningOccupiedMap = this.buildOccupiedMachineIntervals(undefined, pos, {
      shiftConfigs,
      norms,
      partsList,
      machineStatuses
    });
    const context = {
      shiftConfigs,
      norms,
      partsList,
      modelBom: this.getModelBOM(),
      bomV2: this.getBOMV2(),
      laserNesting: this.getLaserNesting(),
      machineStatuses,
      occupiedMap: runningOccupiedMap
    };
    const deadlines = this.getPOTargetDeadlines();

    for (const item of orders) {
      const { masterPo, allChildPOs } = this.calculateMasterPOSchedule(
        item.modelId,
        item.quantity,
        item.expectedCompletionTime,
        item.customLeadTime,
        item.idPrefix || "PO",
        undefined,
        undefined,
        item.customNote,
        item.excelRequiredDate,
        existingIdSet,
        context
      );
      if (item.expectedCompletionTime) {
        deadlines[masterPo.id] = item.expectedCompletionTime;
      }
      // Reserve child POs into runningOccupiedMap for subsequent items in batch
      allChildPOs.forEach(cp => {
        if (!cp.stageId || !cp.plannedStartTime || !cp.expectedCompletionTime) return;
        if (cp.machineWarning && cp.machineWarning.includes('chưa có máy thay thế')) return;
        const includeOt = cp.capacityOverflowMode === 'OVERTIME_SAME_DAY' || Boolean(cp.overtimeDates && cp.overtimeDates.length > 0);
        const segments = this.clipRangeToWorkingIntervals(cp.plannedStartTime, cp.expectedCompletionTime, cp.stageId, shiftConfigs, includeOt);
        if (segments.length === 0) return;
        const cpQty = Math.max(0, (cp.targetQuantity || 0) - (cp.producedQuantity || 0));
        const cpSteps = norms.filter(n => n.stageId === cp.stageId && n.partId.trim().toUpperCase() === cp.partId.trim().toUpperCase());
        const cpCalc = cpSteps.length > 0 ? calculateStageStepDuration(cpSteps, Math.max(1, cpQty), cp.stageId, machineStatuses) : null;
        if (cpCalc && cpCalc.blocks.length > 1) {
          const keySecMap = new Map<string, number>();
          const orderedKeys: string[] = [];
          cpCalc.blocks.forEach(b => {
            if (!b.machineKey) return;
            if (!keySecMap.has(b.machineKey)) orderedKeys.push(b.machineKey);
            keySecMap.set(b.machineKey, (keySecMap.get(b.machineKey) || 0) + b.timeSec);
          });
          orderedKeys.forEach((k, idx) => {
            const blockMs = Math.max(1000, (keySecMap.get(k) || 0) * Math.max(1, cpQty) * 1000);
            const trimmed = this.trimSegmentsToDuration(segments, blockMs, idx === orderedKeys.length - 1);
            if (trimmed.length === 0) return;
            const mapKey = `${cp.stageId}::${k}`;
            const arr = runningOccupiedMap.get(mapKey) || [];
            arr.push(...trimmed);
            runningOccupiedMap.set(mapKey, arr);
          });
          return;
        }
        const reservedSegments = (cpCalc && cpCalc.durationSec > 0)
          ? this.trimSegmentsToDuration(segments, Math.max(1000, cpCalc.durationSec * 1000), false)
          : segments;
        const keys = (cp.assignedMachines && cp.assignedMachines.length > 0)
          ? cp.assignedMachines.map(m => normalizeMachineKey(m)).filter(Boolean)
          : [cp.stageId === 'LASER' ? '__laser__' : '__default__'];
        keys.forEach(k => {
          const mapKey = `${cp.stageId}::${k}`;
          const arr = runningOccupiedMap.get(mapKey) || [];
          arr.push(...reservedSegments);
          runningOccupiedMap.set(mapKey, arr);
        });
      });

      existingIdSet.add(masterPo.id);
      allChildPOs.forEach(cp => existingIdSet.add(cp.id));
      newMasterPOs.push(masterPo);
      newChildPOs.push(...allChildPOs);
    }

    this.savePOTargetDeadlines(deadlines);
    const updatedPOs = [...newMasterPOs, ...newChildPOs, ...pos];
    // 1. Lưu tức thì vào Cache & LocalStorage (UI hiển thị 0ms lag)
    this.saveProductionOrders(updatedPOs);
    // 2. Đẩy lên Supabase ngầm đồng thời song song với Promise.all & Broadcast
    persistProductionOrdersToSupabase([...newMasterPOs, ...newChildPOs]).catch(err => {
      console.warn('[Supabase] batch persistProductionOrders error:', err);
    });
    return newMasterPOs;
  },

  previewMasterPOSchedule(
    modelId: string,
    quantity: number,
    targetCompletionTime?: number,
    customLeadTime?: number,
    capacityOverflowMode: 'ROLLOVER_NEXT_DAY' | 'OVERTIME_SAME_DAY' = 'ROLLOVER_NEXT_DAY'
  ): {
    plannedStartTime: number;
    expectedCompletionTime: number;
    childMaxEnd: number;
    isLate: boolean;
    blockedByQueue: boolean;
    unblockedPlannedStartTime?: number;
    brokenWarnings: string[];
    redirectedMachines: { from: string; to: string; reason?: string }[];
    capacityOverflowDates: string[];
    overtimeDates: string[];
    under22hOverflowDates: string[];
    hasUnder22hOverflow: boolean;
  } {
    const res = this.calculateMasterPOSchedule(
      modelId,
      quantity,
      targetCompletionTime,
      customLeadTime,
      "PO",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      capacityOverflowMode
    );
    let hasUnder22hOverflow = res.hasUnder22hOverflow;
    let under22hDates = res.under22hOverflowDates;
    if (!hasUnder22hOverflow && capacityOverflowMode === 'OVERTIME_SAME_DAY') {
      const baseline = this.calculateMasterPOSchedule(
        modelId,
        quantity,
        targetCompletionTime,
        customLeadTime,
        "PO",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        'ROLLOVER_NEXT_DAY'
      );
      if (baseline.hasUnder22hOverflow) {
        hasUnder22hOverflow = true;
        under22hDates = baseline.under22hOverflowDates;
      }
    }
    return {
      plannedStartTime: res.masterPo.plannedStartTime || Date.now(),
      expectedCompletionTime: res.masterPo.expectedCompletionTime || Date.now(),
      childMaxEnd: res.childMaxEnd || res.masterPo.expectedCompletionTime || Date.now(),
      isLate: Boolean(res.isLate),
      blockedByQueue: Boolean(res.blockedByQueue),
      unblockedPlannedStartTime: res.unblockedPlannedStartTime,
      brokenWarnings: res.brokenWarnings || [],
      redirectedMachines: res.redirectedMachines || [],
      capacityOverflowDates: res.capacityOverflowDates || [],
      overtimeDates: res.overtimeDates || [],
      under22hOverflowDates: under22hDates || [],
      hasUnder22hOverflow
    };
  },

  previewMasterPOStart(modelId: string, quantity: number, targetCompletionTime?: number, customLeadTime?: number): number {
    return this.previewMasterPOSchedule(modelId, quantity, targetCompletionTime, customLeadTime).plannedStartTime;
  },

  calculateMasterPOSchedule(
    modelId: string, 
    quantity: number, 
    targetCompletionTime?: number, 
    customLeadTime?: number, 
    idPrefix: string = "PO", 
    targetStageId?: string, 
    selectedLaserPartIds?: string[], 
    customNote?: string, 
    excelRequiredDate?: number,
    existingIdSet?: Set<string>,
    context?: {
      shiftConfigs?: ShiftConfig[];
      norms?: ProductivityNorm[];
      partsList?: Part[];
      modelBom?: ModelBOMDefinition[];
      bomV2?: BOMDefinitionV2[];
      laserNesting?: LaserNesting[];
      machineStatuses?: MachineStatusConfig[];
      occupiedMap?: Map<string, { start: number; end: number }[]>;
    },
    isRMA?: boolean,
    capacityOverflowMode: 'ROLLOVER_NEXT_DAY' | 'OVERTIME_SAME_DAY' = 'ROLLOVER_NEXT_DAY'
  ) {
    const isOddPO = Array.isArray(selectedLaserPartIds) && selectedLaserPartIds.length > 0;
    if (isOddPO && idPrefix === "PO") {
      idPrefix = "PO-LE";
    }
    const isRMAOrder = Boolean(isRMA || idPrefix === "PO-RMA" || idPrefix.startsWith("RMA"));
    if (isRMAOrder && idPrefix === "PO") {
      idPrefix = "PO-RMA";
    }
    const pos = existingIdSet ? [] : this.getProductionOrders(); // Still needed for unique ID check if no existingIdSet provided
    const timestamp = Math.floor(Date.now() / 1000) * 1000;
    const shiftConfigs = context?.shiftConfigs || this.getShiftConfigs();
    const baseEndTime = targetCompletionTime || timestamp;
    const dateStr = format(baseEndTime, 'ddMM');
    const modelPrefix = modelId.length > 8 ? modelId.substring(0, 8).toUpperCase() : modelId.toUpperCase();
    const generateUniqueId = (prefix: string, suffix: string = "") => {
      let newId = "";
      do {
        newId = `${prefix}-${Math.random().toString(36).substring(2, 7).toUpperCase()}${suffix}`;
      } while (existingIdSet ? existingIdSet.has(newId) : pos.some(p => p.id === newId));
      if (existingIdSet) existingIdSet.add(newId);
      return newId;
    };

    const masterPoId = generateUniqueId(`${idPrefix}-${modelPrefix}-${dateStr}`);
    const norms = context?.norms || this.getNorms();
    const partsList: Part[] = context?.partsList || this.getParts();
    const partsMap = new Map<string, Part>(partsList.map(p => [p.id.trim().toUpperCase(), p]));
    const findPart = (id: string): Part | undefined => {
      return partsMap.get(id.trim().toUpperCase());
    };

    // Helper tra cứu định mức linh hoạt (theo partId, mã viết hoa, hoặc tên linh kiện / cleanKey)
    const normalizeKey = (s: any): string => {
      if (!s) return '';
      return String(s)
        .replace(/\u00A0/g, ' ')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/g, 'd')
        .replace(/Đ/g, 'd')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '');
    };

    const findNormStepsByPart = (partId: string, stageId: StageId): ProductivityNorm[] => {
      const sortSteps = (list: ProductivityNorm[]) =>
        [...list].sort((a, b) => (a.stepOrder ?? 0) - (b.stepOrder ?? 0));

      // 1. Khớp chính xác partId
      let matches = norms.filter(n => n.stageId === stageId && n.partId === partId);
      if (matches.length > 0) return sortSteps(matches);

      // 2. Khớp không phân biệt hoa thường
      const upperId = partId.trim().toUpperCase();
      matches = norms.filter(n => n.stageId === stageId && n.partId.trim().toUpperCase() === upperId);
      if (matches.length > 0) return sortSteps(matches);

      // 3. Khớp theo Tên linh kiện (nếu partId trong định mức lưu là tên linh kiện hoặc ngược lại)
      const partObj = findPart(partId);
      const partName = partObj?.name;
      if (partName) {
        const lowerPartName = partName.trim().toLowerCase();
        const cleanPartName = normalizeKey(partName);
        matches = norms.filter(n => n.stageId === stageId && (
          n.partId.trim().toLowerCase() === lowerPartName ||
          normalizeKey(n.partId) === cleanPartName ||
          (n.partName && normalizeKey(n.partName) === cleanPartName)
        ));
        if (matches.length > 0) return sortSteps(matches);
      }

      // 4. Khớp theo normalizeKey của partId
      const cleanId = normalizeKey(partId);
      matches = norms.filter(n => n.stageId === stageId && normalizeKey(n.partId) === cleanId);
      return sortSteps(matches);
    };

    const findNormByPart = (partId: string, stageId: StageId): ProductivityNorm | undefined => {
      return findNormStepsByPart(partId, stageId)[0];
    };

    const modelBom = context?.modelBom || this.getModelBOM();
    const bomV2 = context?.bomV2 || this.getBOMV2();

    const requiredParts = new Map<string, { qty: number; minLevel: number; }>();
    const level1Children = new Map<string, string[]>();
    const directChildrenMap = new Map<string, string[]>();
    const parentsMap = new Map<string, string[]>();
    const normUpper = (s?: string) => (s || '').trim().toUpperCase();
    const modelIdUpper = normUpper(modelId);

    const traverseBOM = (currentId: string, currentQty: number, level: number, parentId: string | null) => {
      if (level > 20) return; // infinite loop guard
      if (level > 0 || (idPrefix.startsWith("REPAIR") && level === 0)) {
        const existing = requiredParts.get(currentId);
        if (!existing) {
          requiredParts.set(currentId, { qty: currentQty, minLevel: level });
        } else {
          requiredParts.set(currentId, { qty: existing.qty + currentQty, minLevel: Math.min(existing.minLevel, level) });
        }
        if (level >= 2 && parentId) {
          const children = level1Children.get(parentId) || [];
          if (!children.includes(currentId)) children.push(currentId);
          level1Children.set(parentId, children);
        }
      }
      if (parentId) {
        const parents = parentsMap.get(currentId) || [];
        if (!parents.includes(parentId)) parents.push(parentId);
        parentsMap.set(currentId, parents);
      }
      const curUpper = normUpper(currentId);
      const v1Idx = modelBom.filter(b => normUpper(b.modelId) === curUpper);
      for (const ing of v1Idx) {
        if (level >= 1) {
          const dArr = directChildrenMap.get(currentId) || [];
          if (!dArr.includes(ing.partId)) dArr.push(ing.partId);
          directChildrenMap.set(currentId, dArr);
        }
        traverseBOM(ing.partId, currentQty * ing.quantity, level + 1, (level === 0) ? null : (level === 1 ? currentId : parentId));
      }
      const v2Idx = bomV2.filter(b => normUpper(b.resultPartId) === curUpper && (!b.applicableModel || normUpper(b.applicableModel) === modelIdUpper));
      for (const ing of v2Idx) {
        if (level >= 1) {
          const dArr = directChildrenMap.get(currentId) || [];
          if (!dArr.includes(ing.ingredientPartId)) dArr.push(ing.ingredientPartId);
          directChildrenMap.set(currentId, dArr);
        }
        const nextParentId = (level === 1) ? currentId : (level >= 2 ? parentId : null);
        traverseBOM(ing.ingredientPartId, currentQty * ing.quantity, level + 1, nextParentId);
      }
    };
    traverseBOM(modelId, quantity, 0, null);

    const getAllDescendants = (rootPartId: string): string[] => {
      const result: string[] = [];
      const visited = new Set<string>([rootPartId]);
      const queue: string[] = [
        ...(directChildrenMap.get(rootPartId) || []),
        ...(level1Children.get(rootPartId) || [])
      ];
      while (queue.length > 0) {
        const cid = queue.shift()!;
        if (visited.has(cid)) continue;
        visited.add(cid);
        result.push(cid);
        const nextKids = directChildrenMap.get(cid) || [];
        for (const k of nextKids) {
          if (!visited.has(k)) queue.push(k);
        }
      }
      return result;
    };

    const laserPOs: ProductionOrder[] = [];
    const bendingPOs: ProductionOrder[] = [];
    const weldingPOs: ProductionOrder[] = [];
    const paintingPOs: ProductionOrder[] = [];

    const STAGE_ORDER = ['LASER', 'BENDING', 'WELDING', 'PAINTING'];
    const targetStageIdx = targetStageId ? STAGE_ORDER.indexOf(targetStageId) : 999;

    const addPoToList = (partId: string, info: any, stageId: StageId, list: ProductionOrder[]) => {
      if (STAGE_ORDER.indexOf(stageId) >= targetStageIdx) return;
      const { qty, minLevel: level } = info;
      const part = findPart(partId);
      if (stageId === 'LASER' && part?.skipLaser) return;
      if (stageId === 'BENDING' && part?.skipBending) return;
      if (stageId === 'WELDING' && part?.skipWelding) return;
      if (!isOddPO && stageId === 'PAINTING' && (part?.skipPainting || (level > 1 && !part?.hasPaintingPO))) return;
      if (isOddPO && stageId === 'PAINTING' && part?.skipPainting) return;
      let idSuffix = "";
      if (stageId === 'WELDING') idSuffix = "- H";
      else if (stageId === 'BENDING') idSuffix = "- CD";
      list.push({
        id: generateUniqueId(`${idPrefix}-${modelPrefix}-${dateStr}-${stageId}`, idSuffix),
        masterPoId: masterPoId,
        partId: partId,
        stageId: stageId,
        targetQuantity: qty,
        producedQuantity: 0,
        exportedQuantity: 0,
        status: 'PENDING',
        createdAt: timestamp,
        isRMA: isRMAOrder || undefined,
        note: isRMAOrder ? 'Kế hoạch RMA' : undefined
      });
    };

    requiredParts.forEach((info, partId) => {
      if (isOddPO) {
        if (!selectedLaserPartIds!.includes(partId)) return;
        // PO Tồn Lẻ: Khi tick chọn linh kiện ở Laser, tự động sinh ra Laser, Chấn/dập, Hàn, Sơn
        addPoToList(partId, info, 'LASER', laserPOs);
        addPoToList(partId, info, 'BENDING', bendingPOs);
        addPoToList(partId, info, 'WELDING', weldingPOs);
        addPoToList(partId, info, 'PAINTING', paintingPOs);
        return;
      }

      const { minLevel: level } = info;
      const partIdUpper = normUpper(partId);
      const hasIngredients = bomV2.some(b => normUpper(b.resultPartId) === partIdUpper && (!b.applicableModel || normUpper(b.applicableModel) === modelIdUpper));
      if (!hasIngredients) {
        addPoToList(partId, info, 'LASER', laserPOs);
        addPoToList(partId, info, 'BENDING', bendingPOs);
      }
      if (hasIngredients || level <= 1) {
        addPoToList(partId, info, 'WELDING', weldingPOs);
      }
      const part = findPart(partId);
      if (level <= 1 || part?.hasPaintingPO) {
        addPoToList(partId, info, 'PAINTING', paintingPOs);
      }
    });

    const sortByLevelDesc = (a: ProductionOrder, b: ProductionOrder) => {
      return (requiredParts.get(b.partId)?.minLevel || 0) - (requiredParts.get(a.partId)?.minLevel || 0);
    };

    laserPOs.sort(sortByLevelDesc);
    bendingPOs.sort(sortByLevelDesc);
    weldingPOs.sort(sortByLevelDesc);
    paintingPOs.sort(sortByLevelDesc);

    const laserNesting = context?.laserNesting || this.getLaserNesting();
    const laserHSQDArray = this.getLaserHSQD();

    const findLaserNestingItem = (poPartId: string, targetNestingId?: string): LaserNesting | undefined => {
      const cleanPoPart = normalizeKey(poPartId);
      const partObj = findPart(poPartId);
      const cleanPartName = partObj ? normalizeKey(partObj.name) : '';
      const cleanPartId = partObj ? normalizeKey(partObj.id) : '';

      const isMatch = (ln: LaserNesting) => {
        if (targetNestingId && ln.nestingId !== targetNestingId) return false;
        
        if (ln.applicableModel) {
          const cleanAppModel = normalizeKey(ln.applicableModel);
          const cleanCurrentModel = normalizeKey(modelId);
          if (cleanAppModel && cleanCurrentModel && !cleanAppModel.includes(cleanCurrentModel) && !cleanCurrentModel.includes(cleanAppModel)) {
            return false;
          }
        }

        const cleanLnPart = normalizeKey(ln.partId);
        if (!cleanLnPart) return false;

        if (cleanLnPart === cleanPoPart) return true;
        if (cleanPartId && cleanLnPart === cleanPartId) return true;
        if (cleanPartName && cleanLnPart === cleanPartName) return true;

        if (cleanPartName && cleanPartName.length >= 4 && (cleanLnPart.includes(cleanPartName) || cleanPartName.includes(cleanLnPart))) return true;
        if (cleanPoPart && cleanPoPart.length >= 4 && (cleanLnPart.includes(cleanPoPart) || cleanPoPart.includes(cleanLnPart))) return true;

        return false;
      };

      // 1. First priority: match with applicableModel matching modelId
      let match = laserNesting.find(ln => ln.applicableModel && normalizeKey(ln.applicableModel) === normalizeKey(modelId) && isMatch(ln));
      if (match) return match;

      // 2. Second priority: any matching item in laserNesting
      return laserNesting.find(isMatch);
    };

    const getIndividualLaserSecs = (poPartId: string): number => {
      const norm = findNormByPart(poPartId, 'LASER');
      if (norm && norm.secondsPerUnit > 0) return norm.secondsPerUnit;

      const partObj = findPart(poPartId);
      const cleanPoPart = normalizeKey(poPartId);
      const cleanPartName = partObj ? normalizeKey(partObj.name) : '';

      const hsqdItem = laserHSQDArray.find(h => {
        const cleanH = normalizeKey(h.partId);
        if (cleanH === cleanPoPart) return true;
        if (cleanPartName && cleanH === cleanPartName) return true;
        if (h.partName && normalizeKey(h.partName) === cleanPoPart) return true;
        if (cleanPartName && cleanPartName.length >= 4 && (cleanH.includes(cleanPartName) || cleanPartName.includes(cleanH))) return true;
        return false;
      });

      if (hsqdItem && hsqdItem.hsqd > 0) {
        return hsqdItem.hsqd * 30; // 30s per unit scaled by HSQD
      }

      return 30; // Default estimate 30s per unit so duration is never zero
    };

    const machineStatuses = context?.machineStatuses || this.getMachineStatuses();
    const baseOccupiedMap = context?.occupiedMap || this.buildOccupiedMachineIntervals(undefined, pos.length > 0 ? pos : undefined, {
      shiftConfigs,
      norms,
      partsList,
      machineStatuses
    });

    const runForwardPass = (globalStart: number, ignoreOccupied: boolean = false) => {
      const outChildPOs: ProductionOrder[] = [];
      const partStageFinishTime = new Map<string, Map<StageId, number>>();
      const passOccupied = new Map<string, { start: number; end: number }[]>();
      const passUnder22hDates = new Set<string>();
      const passOtMsByDate: Record<string, number> = {};
      if (!ignoreOccupied) {
        baseOccupiedMap.forEach((arr, key) => {
          passOccupied.set(key, arr.map(item => ({ ...item })));
        });
      }

      const recordFinish = (po: ProductionOrder, time: number) => {
        const key = normUpper(po.partId);
        let stages = partStageFinishTime.get(key);
        if (!stages) {
          stages = new Map<StageId, number>();
          partStageFinishTime.set(key, stages);
        }
        stages.set(po.stageId as StageId, time);
      };
      const getStageTime = (partId: string, stageId: StageId): number | undefined => {
        return partStageFinishTime.get(normUpper(partId))?.get(stageId);
      };
      const getFinishTime = (partId: string, stageId: StageId) => {
        return getStageTime(partId, stageId) || globalStart;
      };

      const scheduleOnMachines = (
        readyTime: number,
        durationMs: number,
        stageId: StageId,
        machineKeys: string[],
        skipReserve: boolean = false,
        machineWorkloads: { machineKey: string; timeSecPerUnit: number }[] = [],
        qtyForWorkloads: number = 1
      ): { start: number; end: number; overflowDates: string[]; overtimeDates: string[] } => {
        const keys = machineKeys.length > 0 ? machineKeys : ['__default__'];
        const machineWorkloadsMs = machineWorkloads.length > 0
          ? machineWorkloads.map(w => ({ machineKey: w.machineKey, timeMs: Math.max(0, w.timeSecPerUnit * Math.max(1, qtyForWorkloads) * 1000) }))
          : undefined;
        const res = this.scheduleTaskWithMachineQueue(
          readyTime,
          durationMs,
          stageId,
          keys,
          shiftConfigs,
          passOccupied,
          capacityOverflowMode,
          machineWorkloadsMs
        );
        res.under22hOverflowDates.forEach(d => passUnder22hDates.add(d));
        Object.keys(res.otMsByDate).forEach(d => {
          passOtMsByDate[d] = (passOtMsByDate[d] || 0) + (res.otMsByDate[d] || 0);
        });
        if (!skipReserve && res.allocatedSegments.length > 0) {
          this.reserveMachineSegments(passOccupied, stageId, res.allocatedSegments, machineWorkloads, qtyForWorkloads, keys);
        }
        return { start: res.start, end: res.end, overflowDates: res.overflowDates, overtimeDates: res.overtimeDates };
      };

      const applyMachineMeta = (
        p: ProductionOrder,
        calc: {
          assignedMachines: string[];
          redirectedMachines: { from: string; to: string; reason?: string }[];
          unresolvedBrokenMachines: { name: string; reason?: string }[];
        },
        overflowDates: string[],
        overtimeDates: string[]
      ) => {
        if (calc.assignedMachines.length > 0) p.assignedMachines = calc.assignedMachines;
        else delete p.assignedMachines;

        if (calc.redirectedMachines.length > 0) p.redirectedMachines = calc.redirectedMachines;
        else delete p.redirectedMachines;

        if (overflowDates.length > 0) p.capacityOverflowDates = overflowDates;
        else delete p.capacityOverflowDates;

        if (overtimeDates.length > 0) p.overtimeDates = overtimeDates;
        else delete p.overtimeDates;

        if (capacityOverflowMode === 'OVERTIME_SAME_DAY') p.capacityOverflowMode = 'OVERTIME_SAME_DAY';
        else delete p.capacityOverflowMode;

        if (calc.unresolvedBrokenMachines.length > 0) {
          const desc = calc.unresolvedBrokenMachines
            .map(u => `${u.name}${u.reason ? ` (${u.reason})` : ''}`)
            .join(', ');
          p.machineWarning = `Máy hư chưa có máy thay thế: ${desc}`;
        } else {
          delete p.machineWarning;
        }
      };

      // 1. LASER (tính theo định mức thời gian & máy từng linh kiện ở tab Laser, Tổ hợp Laser chỉ để xem)
      laserPOs.forEach(po => {
        const p = { ...po };
        const qtyNeeded = Math.max(0, p.targetQuantity - (p.producedQuantity || 0));
        const steps = findNormStepsByPart(p.partId, 'LASER');
        let durationMs = 0;
        let machineKeys: string[] = ['__laser__'];
        let machineWorkloads: { machineKey: string; timeSecPerUnit: number }[] = [];
        let calcMeta: {
          assignedMachines: string[];
          redirectedMachines: { from: string; to: string; reason?: string }[];
          unresolvedBrokenMachines: { name: string; reason?: string }[];
        } = { assignedMachines: [], redirectedMachines: [], unresolvedBrokenMachines: [] };

        if (steps.length > 0) {
          const calc = calculateStageStepDuration(steps, qtyNeeded, 'LASER', machineStatuses);
          durationMs = calc.durationSec * 1000;
          if (calc.machineKeys.length > 0) machineKeys = calc.machineKeys;
          machineWorkloads = calc.machineWorkloads;
          calcMeta = calc;
        } else {
          const secsPerUnit = getIndividualLaserSecs(p.partId);
          durationMs = qtyNeeded * secsPerUnit * 1000;
        }
        const { start, end, overflowDates, overtimeDates } = scheduleOnMachines(
          globalStart,
          durationMs,
          'LASER',
          machineKeys,
          calcMeta.unresolvedBrokenMachines.length > 0,
          machineWorkloads,
          qtyNeeded
        );
        p.plannedStartTime = start;
        p.expectedCompletionTime = end;
        applyMachineMeta(p, calcMeta, overflowDates, overtimeDates);
        recordFinish(p, end);
        outChildPOs.push(p);
      });

      // 2. BENDING (Chấn/Dập - sắp xếp theo thời gian sẵn sàng từ Laser tăng dần để xếp hàng chờ liền mạch)
      const bendingQueue = bendingPOs
        .map(po => ({ po, readyTime: getFinishTime(po.partId, 'LASER') }))
        .sort((a, b) => a.readyTime - b.readyTime || a.po.partId.localeCompare(b.po.partId));

      bendingQueue.forEach(({ po, readyTime }) => {
        const p = { ...po };
        const qtyNeeded = Math.max(0, p.targetQuantity - (p.producedQuantity || 0));
        const steps = findNormStepsByPart(p.partId, 'BENDING');
        const calc = calculateStageStepDuration(steps, qtyNeeded, 'BENDING', machineStatuses);
        const { start, end, overflowDates, overtimeDates } = scheduleOnMachines(
          readyTime,
          calc.durationSec * 1000,
          'BENDING',
          calc.machineKeys,
          calc.unresolvedBrokenMachines.length > 0,
          calc.machineWorkloads,
          qtyNeeded
        );
        p.plannedStartTime = start;
        p.expectedCompletionTime = end;
        applyMachineMeta(p, calc, overflowDates, overtimeDates);
        recordFinish(p, end);
        outChildPOs.push(p);
      });

      // 3. WELDING (Hàn - ưu tiên bán thành phẩm con xong trước, trong cùng cấp xếp theo readyTime tăng dần)
      const remainingWelding = [...weldingPOs];
      const scheduledWeldingIds = new Set<string>();
      while (remainingWelding.length > 0) {
        const readyBatch: { po: ProductionOrder; readyTime: number }[] = [];
        const stillWaiting: ProductionOrder[] = [];

        for (const po of remainingWelding) {
          const deps = getAllDescendants(po.partId);
          const hasPendingWeldDep = deps.some(cid =>
            remainingWelding.some(other => normUpper(other.partId) === normUpper(cid) && !scheduledWeldingIds.has(other.id))
          );
          if (hasPendingWeldDep) {
            stillWaiting.push(po);
          } else {
            const componentsReadyTime = deps.length === 0 ? globalStart : Math.max(...deps.map(cid => {
              const wEnd = getStageTime(cid, 'WELDING');
              if (wEnd !== undefined) return wEnd;
              const bEnd = getStageTime(cid, 'BENDING');
              if (bEnd !== undefined) return bEnd;
              return getFinishTime(cid, 'LASER');
            }));
            const myBendingEnd = getStageTime(po.partId, 'BENDING');
            const myLaserEnd = getStageTime(po.partId, 'LASER');
            const myReadyTime = myBendingEnd !== undefined ? myBendingEnd : (myLaserEnd !== undefined ? myLaserEnd : globalStart);
            readyBatch.push({ po, readyTime: Math.max(componentsReadyTime, myReadyTime) });
          }
        }

        if (readyBatch.length === 0) {
          for (const po of stillWaiting) {
            const myBendingEnd = getStageTime(po.partId, 'BENDING');
            const myLaserEnd = getStageTime(po.partId, 'LASER');
            readyBatch.push({ po, readyTime: myBendingEnd !== undefined ? myBendingEnd : (myLaserEnd !== undefined ? myLaserEnd : globalStart) });
          }
          stillWaiting.length = 0;
        }

        readyBatch.sort((a, b) => a.readyTime - b.readyTime || a.po.partId.localeCompare(b.po.partId));
        for (const { po, readyTime } of readyBatch) {
          const p = { ...po };
          const qtyNeeded = Math.max(0, p.targetQuantity - (p.producedQuantity || 0));
          const steps = findNormStepsByPart(p.partId, 'WELDING');
          const calc = calculateStageStepDuration(steps, qtyNeeded, 'WELDING', machineStatuses);
          const { start, end, overflowDates, overtimeDates } = scheduleOnMachines(
            readyTime,
            calc.durationSec * 1000,
            'WELDING',
            calc.machineKeys,
            calc.unresolvedBrokenMachines.length > 0,
            calc.machineWorkloads,
            qtyNeeded
          );
          p.plannedStartTime = start;
          p.expectedCompletionTime = end;
          applyMachineMeta(p, calc, overflowDates, overtimeDates);
          recordFinish(p, end);
          outChildPOs.push(p);
          scheduledWeldingIds.add(po.id);
        }

        remainingWelding.length = 0;
        remainingWelding.push(...stillWaiting);
      }

      // 4. PAINTING (Sơn - phải chờ xong toàn bộ công đoạn trước của chính linh kiện VÀ toàn bộ linh kiện thành phần BOM trước khi sơn)
      const paintingQueue = paintingPOs
        .map(po => {
          const weldEnd = getStageTime(po.partId, 'WELDING');
          const bendEnd = getStageTime(po.partId, 'BENDING');
          const laserEnd = getStageTime(po.partId, 'LASER');
          const ownReady = weldEnd !== undefined ? weldEnd : (bendEnd !== undefined ? bendEnd : (laserEnd !== undefined ? laserEnd : globalStart));
          const deps = getAllDescendants(po.partId);
          let depReady = deps.length === 0 ? globalStart : Math.max(globalStart, ...deps.map(cid => {
            const cw = getStageTime(cid, 'WELDING');
            if (cw !== undefined) return cw;
            const cb = getStageTime(cid, 'BENDING');
            if (cb !== undefined) return cb;
            const cl = getStageTime(cid, 'LASER');
            return cl !== undefined ? cl : globalStart;
          }));
          if (ownReady === globalStart && depReady === globalStart) {
            partStageFinishTime.forEach((stagesMap, otherKey) => {
              if (otherKey !== normUpper(po.partId) && isSamePartOrVariant(otherKey, po.partId, partsList)) {
                const vw = stagesMap.get('WELDING');
                const vb = stagesMap.get('BENDING');
                const vl = stagesMap.get('LASER');
                const vEnd = vw !== undefined ? vw : (vb !== undefined ? vb : vl);
                if (vEnd !== undefined && vEnd > depReady) depReady = vEnd;
              }
            });
          }
          const readyTime = Math.max(ownReady, depReady);
          return { po, readyTime };
        })
        .sort((a, b) => a.readyTime - b.readyTime || a.po.partId.localeCompare(b.po.partId));

      paintingQueue.forEach(({ po, readyTime }) => {
        const p = { ...po };
        const qtyNeeded = Math.max(0, p.targetQuantity - (p.producedQuantity || 0));
        const steps = findNormStepsByPart(p.partId, 'PAINTING');
        const calc = calculateStageStepDuration(steps, qtyNeeded, 'PAINTING', machineStatuses);
        const { start, end, overflowDates, overtimeDates } = scheduleOnMachines(
          readyTime,
          calc.durationSec * 1000,
          'PAINTING',
          calc.machineKeys,
          calc.unresolvedBrokenMachines.length > 0,
          calc.machineWorkloads,
          qtyNeeded
        );
        p.plannedStartTime = start;
        p.expectedCompletionTime = end;
        applyMachineMeta(p, calc, overflowDates, overtimeDates);
        recordFinish(p, end);
        outChildPOs.push(p);
      });

      const maxEnd = outChildPOs.length > 0
        ? Math.max(...outChildPOs.filter(p => p.expectedCompletionTime).map(p => p.expectedCompletionTime!))
        : globalStart;

      const actualMinStart = outChildPOs.length > 0
        ? Math.min(...outChildPOs.filter(p => p.plannedStartTime).map(p => p.plannedStartTime!))
        : globalStart;

      return {
        outChildPOs,
        maxEnd,
        minStart: actualMinStart,
        under22hOverflowDates: Array.from(passUnder22hDates),
        otMsByDate: passOtMsByDate
      };
    };

    // Backward scheduling constrained >= timestamp:
    // Thời gian mong muốn hoàn thành là mốc kết thúc của PO con cuối cùng (maxEnd) và lùi ngược lại để tính ngày bắt đầu chính xác.
    const solveBackward = (ignoreOccupied: boolean) => {
      const fwd = runForwardPass(timestamp, ignoreOccupied);
      let bestPass = fwd;

      if (targetCompletionTime) {
        const effectiveTarget = targetCompletionTime >= fwd.maxEnd
          ? targetCompletionTime
          : fwd.maxEnd + 1000;
        if (effectiveTarget > timestamp) {
          let low = timestamp;
          let high = effectiveTarget;

          for (let i = 0; i < 36; i++) {
            if (high - low <= 1000) break;
            const mid = low + Math.floor((high - low) / 2);
            const attempt = runForwardPass(mid, ignoreOccupied);
            if (attempt.maxEnd <= effectiveTarget) {
              bestPass = attempt;
              low = mid + 1;
            } else {
              high = mid - 1;
            }
          }

          // Tránh dồn giờ làm việc hành chính của ngày bắt đầu sang tăng ca chỉ vì lùi quá sát cuối ca
          if (capacityOverflowMode === 'OVERTIME_SAME_DAY' && bestPass.minStart > timestamp) {
            const startDayStr = format(new Date(bestPass.minStart), 'dd/MM');
            const curStartOt = bestPass.otMsByDate[startDayStr] || 0;
            if (curStartOt > 0) {
              const dayFloor = Math.max(timestamp, startOfDay(new Date(bestPass.minStart)).getTime());
              if (dayFloor < bestPass.minStart) {
                const floorAttempt = runForwardPass(dayFloor, ignoreOccupied);
                const minOt = floorAttempt.otMsByDate[startDayStr] || 0;
                if (floorAttempt.maxEnd <= effectiveTarget && minOt < curStartOt) {
                  let rLow = dayFloor;
                  let rHigh = bestPass.minStart;
                  let refined = floorAttempt;
                  for (let j = 0; j < 24; j++) {
                    if (rHigh - rLow <= 60000) break;
                    const rMid = rLow + Math.floor((rHigh - rLow) / 2);
                    const rAttempt = runForwardPass(rMid, ignoreOccupied);
                    const rOt = rAttempt.otMsByDate[startDayStr] || 0;
                    if (rAttempt.maxEnd <= effectiveTarget && rOt <= minOt) {
                      refined = rAttempt;
                      rLow = rMid + 1;
                    } else {
                      rHigh = rMid - 1;
                    }
                  }
                  bestPass = refined;
                }
              }
            }
          }
        }
      }
      return {
        fwd,
        bestChildPOs: bestPass.outChildPOs,
        bestStart: bestPass.minStart,
        bestEnd: bestPass.maxEnd,
        under22hOverflowDates: bestPass.under22hOverflowDates
      };
    };

    const { bestChildPOs, bestStart, bestEnd, under22hOverflowDates } = solveBackward(false);
    const isLate = Boolean(targetCompletionTime && bestEnd > targetCompletionTime);

    let blockedByQueue = false;
    let unblockedPlannedStartTime: number | undefined;
    if (isLate && targetCompletionTime) {
      const unblocked = solveBackward(true);
      if (unblocked.bestEnd <= targetCompletionTime) {
        blockedByQueue = true;
        unblockedPlannedStartTime = unblocked.bestStart;
      }
    }

    const brokenSet = new Set<string>();
    const redirectedMap = new Map<string, { from: string; to: string; reason?: string }>();
    const overflowSet = new Set<string>();
    const overtimeSet = new Set<string>();
    const assignedSet = new Set<string>();

    bestChildPOs.forEach(cp => {
      if (cp.machineWarning) brokenSet.add(cp.machineWarning);
      (cp.redirectedMachines || []).forEach(r => redirectedMap.set(`${r.from}->${r.to}`, r));
      (cp.capacityOverflowDates || []).forEach(d => overflowSet.add(d));
      (cp.overtimeDates || []).forEach(d => overtimeSet.add(d));
      (cp.assignedMachines || []).forEach(m => assignedSet.add(m));
    });

    const brokenWarnings = Array.from(brokenSet);
    const redirectedMachines = Array.from(redirectedMap.values());
    const capacityOverflowDates = Array.from(overflowSet);
    const overtimeDates = Array.from(overtimeSet);

    const masterPo: ProductionOrder = {
      id: masterPoId,
      partId: modelId,
      targetQuantity: quantity,
      producedQuantity: 0,
      exportedQuantity: 0,
      status: 'PENDING',
      createdAt: timestamp,
      plannedStartTime: bestStart,
      leadTime: customLeadTime,
      // Giữ nguyên ngày mong muốn hoàn thành do người dùng nhập cho PO tổng, không bị lùi theo PO con
      expectedCompletionTime: targetCompletionTime || bestEnd,
      isOddPO: isOddPO || undefined,
      isRMA: isRMAOrder || undefined,
      note: customNote || (isOddPO ? `PO Dư Lẻ (${selectedLaserPartIds!.length} LK Cắt Laser)` : (isRMAOrder ? 'Kế hoạch RMA' : undefined)),
      excelRequiredDate: excelRequiredDate,
      assignedMachines: assignedSet.size > 0 ? Array.from(assignedSet) : undefined,
      redirectedMachines: redirectedMachines.length > 0 ? redirectedMachines : undefined,
      capacityOverflowDates: capacityOverflowDates.length > 0 ? capacityOverflowDates : undefined,
      capacityOverflowMode: capacityOverflowMode === 'OVERTIME_SAME_DAY' ? 'OVERTIME_SAME_DAY' : undefined,
      overtimeDates: overtimeDates.length > 0 ? overtimeDates : undefined,
      machineWarning: brokenWarnings.length > 0 ? brokenWarnings.join(' | ') : undefined
    };
    return {
      masterPo,
      allChildPOs: bestChildPOs,
      childMaxEnd: bestEnd,
      isLate,
      blockedByQueue,
      unblockedPlannedStartTime,
      targetCompletionTime,
      brokenWarnings,
      redirectedMachines,
      capacityOverflowDates,
      overtimeDates,
      under22hOverflowDates,
      hasUnder22hOverflow: under22hOverflowDates.length > 0
    };
  },

  getModelLaserComponents(modelId: string, quantity: number = 1) {
    const partsList = this.getParts();
    const findPart = (id: string) => {
      const cleanId = id.trim().toUpperCase();
      return partsList.find(p => p.id.trim().toUpperCase() === cleanId);
    };
    const modelBom = this.getModelBOM();
    const bomV2 = this.getBOMV2();

    const requiredParts = new Map<string, { qty: number; minLevel: number; }>();

    const traverseBOM = (currentId: string, currentQty: number, level: number) => {
      if (level > 20) return;
      if (level > 0) {
        const existing = requiredParts.get(currentId);
        if (!existing) {
          requiredParts.set(currentId, { qty: currentQty, minLevel: level });
        } else {
          requiredParts.set(currentId, { qty: existing.qty + currentQty, minLevel: Math.min(existing.minLevel, level) });
        }
      }
      const v1Idx = modelBom.filter(b => b.modelId === currentId);
      for (const ing of v1Idx) {
        traverseBOM(ing.partId, currentQty * ing.quantity, level + 1);
      }
      const v2Idx = bomV2.filter(b => b.resultPartId === currentId && (!b.applicableModel || b.applicableModel === modelId));
      for (const ing of v2Idx) {
        traverseBOM(ing.ingredientPartId, currentQty * ing.quantity, level + 1);
      }
    };
    traverseBOM(modelId, 1, 0);

    const laserComponents: {
      partId: string;
      partName: string;
      ratio: number;
      totalQty: number;
      unit: string;
    }[] = [];

    requiredParts.forEach((info, partId) => {
      const hasIngredients = bomV2.some(b => b.resultPartId === partId && (!b.applicableModel || b.applicableModel === modelId));
      if (!hasIngredients) {
        const part = findPart(partId);
        if (!part?.skipLaser) {
          laserComponents.push({
            partId,
            partName: part?.name || partId,
            ratio: info.qty,
            totalQty: Math.round(info.qty * quantity * 100) / 100,
            unit: part?.unit || 'cái'
          });
        }
      }
    });

    return laserComponents;
  },

  createOddPO(modelId: string, quantity: number, selectedLaserPartIds: string[], targetCompletionTime?: number) {
    const { masterPo, allChildPOs } = this.calculateMasterPOSchedule(
      modelId,
      quantity,
      targetCompletionTime,
      undefined,
      "PO-LE",
      undefined,
      selectedLaserPartIds
    );
    if (targetCompletionTime) {
      const deadlines = this.getPOTargetDeadlines();
      deadlines[masterPo.id] = targetCompletionTime;
      this.savePOTargetDeadlines(deadlines);
    }
    const pos = this.getProductionOrders();
    const updatedPOs = [masterPo, ...allChildPOs, ...pos];
    this.saveProductionOrders(updatedPOs);
    persistProductionOrdersToSupabase([masterPo, ...allChildPOs]);
    return masterPo;
  },

  buildDailyMachineOverloadMap(
    ordersArg?: ProductionOrder[],
    context?: {
      norms?: ProductivityNorm[];
      partsList?: Part[];
      machineStatuses?: MachineStatusConfig[];
      shiftConfigs?: ShiftConfig[];
    }
  ): Map<string, Set<string>> {
    // Trả về map `${stageId}::${machineKey}` -> Set các ngày 'dd/MM' thực sự có tổng tải >= 100% quỹ giờ của máy trong ngày đó
    const overloadMap = new Map<string, Set<string>>();
    const orders = ordersArg || this.getProductionOrders();
    const norms = context?.norms || this.getNorms();
    const partsList = context?.partsList || this.getParts();
    const machineStatuses = context?.machineStatuses || this.getMachineStatuses();
    const shiftConfigs = context?.shiftConfigs || this.getShiftConfigs();
    const partsMap = new Map<string, Part>(partsList.map(p => [p.id.trim().toUpperCase(), p]));

    const masterStatusMap = new Map<string, string>();
    orders.forEach(o => {
      if (!o.masterPoId) masterStatusMap.set(o.id, o.status);
    });

    const normalizeLookup = (s: any): string => {
      if (!s) return '';
      return String(s)
        .replace(/\u00A0/g, ' ')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/g, 'd')
        .replace(/Đ/g, 'd')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '');
    };
    const sortSteps = (list: ProductivityNorm[]) => [...list].sort((a, b) => (a.stepOrder ?? 0) - (b.stepOrder ?? 0));
    const getSteps = (partId: string, stageId: StageId): ProductivityNorm[] => {
      let matches = norms.filter(n => n.stageId === stageId && n.partId === partId);
      if (matches.length > 0) return sortSteps(matches);
      const upper = partId.trim().toUpperCase();
      matches = norms.filter(n => n.stageId === stageId && n.partId.trim().toUpperCase() === upper);
      if (matches.length > 0) return sortSteps(matches);
      const partObj = partsMap.get(upper);
      if (partObj?.name) {
        const cleanName = normalizeLookup(partObj.name);
        matches = norms.filter(n => n.stageId === stageId && (
          normalizeLookup(n.partId) === cleanName ||
          (n.partName && normalizeLookup(n.partName) === cleanName)
        ));
        if (matches.length > 0) return sortSteps(matches);
      }
      const cleanId = normalizeLookup(partId);
      return sortSteps(norms.filter(n => n.stageId === stageId && normalizeLookup(n.partId) === cleanId));
    };

    const occupied = this.buildOccupiedMachineIntervals(undefined, orders, {
      shiftConfigs,
      norms,
      partsList,
      machineStatuses
    });

    // Kiểm tra thêm theo ngày dự kiến (như bảng tải Excel) và theo khung giờ thực tế đã đặt lịch
    const dayUsedSecByMachine = new Map<string, { stageId: StageId; mKey: string; dateObj: Date; ddMM: string; usedSec: number }>();

    occupied.forEach((segs, stageMachineKey) => {
      const sepIdx = stageMachineKey.indexOf('::');
      if (sepIdx === -1) return;
      const stageId = stageMachineKey.slice(0, sepIdx) as StageId;
      const mKey = stageMachineKey.slice(sepIdx + 2);
      const config = shiftConfigs.find(c => c.stageId === stageId);

      // Nhóm các segment theo từng ngày làm việc
      const daysSeen = new Set<number>();
      segs.forEach(s => {
        let cur = startOfDay(new Date(s.start));
        const endDay = startOfDay(new Date(s.end)).getTime();
        for (let g = 0; g < 180 && cur.getTime() <= endDay; g++) {
          daysSeen.add(cur.getTime());
          cur = addDays(cur, 1);
        }
      });

      daysSeen.forEach(dayTs => {
        const dayObj = new Date(dayTs);
        const dayWork = config ? this.getDayWorkingIntervals(dayObj, config) : [];
        if (dayWork.length === 0) return;
        const usedMs = this.sumIntervalsOverlapMs(segs, dayWork);
        const ddMM = format(dayObj, 'dd/MM');
        const k = `${stageId}::${mKey}::${ddMM}`;
        const prev = dayUsedSecByMachine.get(k);
        const secVal = usedMs / 1000;
        if (prev) prev.usedSec += secVal;
        else dayUsedSecByMachine.set(k, { stageId, mKey, dateObj: dayObj, ddMM, usedSec: secVal });
      });
    });

    // Đồng thời kiểm tra cộng dồn sản lượng theo ngày dự kiến (chuẩn Excel KHSX)
    const excelBucketSecByMachine = new Map<string, { stageId: StageId; mKey: string; dateObj: Date; ddMM: string; usedSec: number }>();
    orders.forEach(po => {
      if (!po.stageId || po.status === 'COMPLETED' || po.status === 'REJECTED') return;
      if (po.masterPoId) {
        const ms = masterStatusMap.get(po.masterPoId);
        if (!ms || ms === 'COMPLETED' || ms === 'REJECTED') return;
      }
      const remQty = Math.max(0, (po.targetQuantity || 0) - (po.producedQuantity || 0));
      if (remQty <= 0) return;
      const ts = po.expectedCompletionTime || po.plannedStartTime;
      if (!ts) return;
      const dObj = startOfDay(new Date(ts));
      const ddMM = format(dObj, 'dd/MM');
      const steps = getSteps(po.partId, po.stageId);
      const calc = calculateStageStepDuration(steps, remQty, po.stageId, machineStatuses);
      if (calc.unresolvedBrokenMachines.length > 0) return;
      if (calc.machineWorkloads.length > 0) {
        calc.machineWorkloads.forEach(w => {
          const k = `${po.stageId}::${w.machineKey}::${ddMM}`;
          const prev = excelBucketSecByMachine.get(k);
          const secVal = remQty * w.timeSecPerUnit;
          if (prev) prev.usedSec += secVal;
          else excelBucketSecByMachine.set(k, { stageId: po.stageId!, mKey: w.machineKey, dateObj: dObj, ddMM, usedSec: secVal });
        });
      }
    });

    const markIfFull = (entry: { stageId: StageId; mKey: string; dateObj: Date; ddMM: string; usedSec: number }, thresholdOffsetSec: number) => {
      const avail = this.getMachineDailyAvailableSeconds(entry.stageId, entry.mKey, entry.dateObj, shiftConfigs, machineStatuses);
      if (avail > 0 && entry.usedSec >= avail - thresholdOffsetSec) {
        const smKey = `${entry.stageId}::${entry.mKey}`;
        let set = overloadMap.get(smKey);
        if (!set) {
          set = new Set<string>();
          overloadMap.set(smKey, set);
        }
        set.add(entry.ddMM);
      }
    };

    dayUsedSecByMachine.forEach(e => markIfFull(e, 60));
    excelBucketSecByMachine.forEach(e => markIfFull(e, -1));

    return overloadMap;
  },

  getSubPOMachineDiagnostics(
    po: ProductionOrder,
    context?: {
      norms?: ProductivityNorm[];
      partsList?: Part[];
      machineStatuses?: MachineStatusConfig[];
      dailyOverloadMap?: Map<string, Set<string>>;
    }
  ): {
    assignedMachines: string[];
    redirectedMachines: { from: string; to: string; reason?: string }[];
    unresolvedBrokenMachines: { name: string; reason?: string }[];
    capacityOverflowDates: string[];
    overtimeDates: string[];
  } {
    if (!po.stageId) {
      return {
        assignedMachines: po.assignedMachines || [],
        redirectedMachines: po.redirectedMachines || [],
        unresolvedBrokenMachines: [],
        capacityOverflowDates: po.capacityOverflowDates || [],
        overtimeDates: po.overtimeDates || []
      };
    }

    const norms = context?.norms || this.getNorms();
    const partsList = context?.partsList || this.getParts();
    const machineStatuses = context?.machineStatuses || this.getMachineStatuses();
    const partsMap = new Map<string, Part>(partsList.map(p => [p.id.trim().toUpperCase(), p]));

    const normalizeLookup = (s: any): string => {
      if (!s) return '';
      return String(s)
        .replace(/\u00A0/g, ' ')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/g, 'd')
        .replace(/Đ/g, 'd')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '');
    };

    const sortSteps = (list: ProductivityNorm[]) => [...list].sort((a, b) => (a.stepOrder ?? 0) - (b.stepOrder ?? 0));
    let steps = sortSteps(norms.filter(n => n.stageId === po.stageId && n.partId === po.partId));
    if (steps.length === 0) {
      const upperId = po.partId.trim().toUpperCase();
      steps = sortSteps(norms.filter(n => n.stageId === po.stageId && n.partId.trim().toUpperCase() === upperId));
      if (steps.length === 0) {
        const partObj = partsMap.get(upperId);
        if (partObj?.name) {
          const cleanName = normalizeLookup(partObj.name);
          steps = sortSteps(norms.filter(n => n.stageId === po.stageId && (
            normalizeLookup(n.partId) === cleanName ||
            (n.partName && normalizeLookup(n.partName) === cleanName)
          )));
        }
        if (steps.length === 0) {
          const cleanId = normalizeLookup(po.partId);
          steps = sortSteps(norms.filter(n => n.stageId === po.stageId && normalizeLookup(n.partId) === cleanId));
        }
      }
    }

    const qtyNeeded = Math.max(1, po.targetQuantity - (po.producedQuantity || 0));
    const calc = calculateStageStepDuration(steps, qtyNeeded, po.stageId, machineStatuses);

    let validatedOverflowDates = po.capacityOverflowDates || [];
    if (validatedOverflowDates.length > 0 && context?.dailyOverloadMap) {
      const keysToCheck = calc.machineKeys.length > 0
        ? calc.machineKeys
        : [po.stageId === 'LASER' ? '__laser__' : '__default__'];
      validatedOverflowDates = validatedOverflowDates.filter(dLabel =>
        keysToCheck.some(k => context.dailyOverloadMap!.get(`${po.stageId}::${k}`)?.has(dLabel))
      );
    }

    return {
      assignedMachines: calc.assignedMachines.length > 0 ? calc.assignedMachines : (po.assignedMachines || []),
      redirectedMachines: calc.redirectedMachines,
      unresolvedBrokenMachines: calc.unresolvedBrokenMachines,
      capacityOverflowDates: validatedOverflowDates,
      overtimeDates: po.overtimeDates || []
    };
  },

  async recalculateActivePOsSchedule(
    customShiftConfigs?: ShiftConfig[],
    customMachineStatuses?: MachineStatusConfig[]
  ): Promise<{
    updatedMasters: number;
    updatedSubPOs: number;
    redirectedSubPOs: number;
    unresolvedBrokenSubPOs: number;
    overflowSubPOs: number;
  }> {
    const pos = this.getProductionOrders();
    const shiftConfigs = customShiftConfigs || this.getShiftConfigs();
    const machineStatuses = customMachineStatuses || this.getMachineStatuses();
    const norms = this.getNorms();
    const partsList = this.getParts();
    const modelBom = this.getModelBOM();
    const bomV2 = this.getBOMV2();
    const laserNesting = this.getLaserNesting();
    const laserHSQDArray = this.getLaserHSQD();
    const deadlines = this.getPOTargetDeadlines();

    const partsMap = new Map<string, Part>(partsList.map(p => [p.id.trim().toUpperCase(), p]));
    const findPart = (id: string): Part | undefined => partsMap.get(id.trim().toUpperCase());

    const normalizeLookup = (s: any): string => {
      if (!s) return '';
      return String(s)
        .replace(/\u00A0/g, ' ')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/g, 'd')
        .replace(/Đ/g, 'd')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '');
    };

    const findNormStepsByPart = (partId: string, stageId: StageId): ProductivityNorm[] => {
      const sortSteps = (list: ProductivityNorm[]) => [...list].sort((a, b) => (a.stepOrder ?? 0) - (b.stepOrder ?? 0));
      let matches = norms.filter(n => n.stageId === stageId && n.partId === partId);
      if (matches.length > 0) return sortSteps(matches);
      const upperId = partId.trim().toUpperCase();
      matches = norms.filter(n => n.stageId === stageId && n.partId.trim().toUpperCase() === upperId);
      if (matches.length > 0) return sortSteps(matches);
      const partObj = findPart(partId);
      if (partObj?.name) {
        const cleanName = normalizeLookup(partObj.name);
        matches = norms.filter(n => n.stageId === stageId && (
          normalizeLookup(n.partId) === cleanName ||
          (n.partName && normalizeLookup(n.partName) === cleanName)
        ));
        if (matches.length > 0) return sortSteps(matches);
      }
      const cleanId = normalizeLookup(partId);
      return sortSteps(norms.filter(n => n.stageId === stageId && normalizeLookup(n.partId) === cleanId));
    };

    const getIndividualLaserSecs = (poPartId: string): number => {
      const norm = findNormStepsByPart(poPartId, 'LASER')[0];
      if (norm && norm.secondsPerUnit > 0) return norm.secondsPerUnit;
      const partObj = findPart(poPartId);
      const cleanPoPart = normalizeLookup(poPartId);
      const cleanPartName = partObj ? normalizeLookup(partObj.name) : '';
      const hsqdItem = laserHSQDArray.find(h => {
        const cleanH = normalizeLookup(h.partId);
        if (cleanH === cleanPoPart) return true;
        if (cleanPartName && cleanH === cleanPartName) return true;
        if (h.partName && normalizeLookup(h.partName) === cleanPoPart) return true;
        if (cleanPartName && cleanPartName.length >= 4 && (cleanH.includes(cleanPartName) || cleanPartName.includes(cleanH))) return true;
        return false;
      });
      if (hsqdItem && hsqdItem.hsqd > 0) return hsqdItem.hsqd * 30;
      return 30;
    };

    const childrenByMaster = new Map<string, ProductionOrder[]>();
    pos.forEach(p => {
      if (p.masterPoId) {
        const arr = childrenByMaster.get(p.masterPoId) || [];
        arr.push(p);
        childrenByMaster.set(p.masterPoId, arr);
      }
    });

    const activeMasters = pos
      .filter(p => !p.masterPoId && !p.stageId && p.status !== 'COMPLETED' && p.status !== 'REJECTED')
      .sort((a, b) => {
        const da = deadlines[a.id] || a.excelRequiredDate || a.expectedCompletionTime || a.createdAt;
        const db = deadlines[b.id] || b.excelRequiredDate || b.expectedCompletionTime || b.createdAt;
        return da - db;
      });

    let deadlinesModified = false;
    activeMasters.forEach(m => {
      if (!deadlines[m.id] && (m.excelRequiredDate || m.expectedCompletionTime)) {
        deadlines[m.id] = m.excelRequiredDate || m.expectedCompletionTime!;
        deadlinesModified = true;
      }
    });
    if (deadlinesModified) {
      this.savePOTargetDeadlines(deadlines);
    }

    const runningOccupied = new Map<string, { start: number; end: number }[]>();
    const changedPOs: ProductionOrder[] = [];
    const now = Date.now();
    let updatedMasters = 0;
    let updatedSubPOs = 0;
    let redirectedSubPOs = 0;
    let unresolvedBrokenSubPOs = 0;
    let overflowSubPOs = 0;

    const masterOverflowModes = this.getPOOverflowModes();
    let overflowModesChanged = false;

    for (const master of activeMasters) {
      const children = childrenByMaster.get(master.id) || [];
      if (children.length === 0) continue;

      const masterOverflowMode: 'ROLLOVER_NEXT_DAY' | 'OVERTIME_SAME_DAY' =
        master.capacityOverflowMode || masterOverflowModes[master.id]?.mode || 'ROLLOVER_NEXT_DAY';

      const modelId = master.partId;
      const targetCompletionTime = deadlines[master.id] || master.excelRequiredDate || master.expectedCompletionTime;
      const minFloorStart = Math.max(master.createdAt || now, now);

      const level1Children = new Map<string, string[]>();
      const directChildrenMap = new Map<string, string[]>();
      const normUpperRecalc = (s?: string) => (s || '').trim().toUpperCase();
      const modelIdUpperRecalc = normUpperRecalc(modelId);
      const traverseDep = (currentId: string, level: number, parentId: string | null) => {
        if (level > 20) return;
        if (level >= 2 && parentId) {
          const arr = level1Children.get(parentId) || [];
          if (!arr.includes(currentId)) arr.push(currentId);
          level1Children.set(parentId, arr);
        }
        const curUpper = normUpperRecalc(currentId);
        modelBom.filter(b => normUpperRecalc(b.modelId) === curUpper).forEach(ing => {
          if (level >= 1) {
            const dArr = directChildrenMap.get(currentId) || [];
            if (!dArr.includes(ing.partId)) dArr.push(ing.partId);
            directChildrenMap.set(currentId, dArr);
          }
          traverseDep(ing.partId, level + 1, level === 0 ? null : (level === 1 ? currentId : parentId));
        });
        bomV2.filter(b => normUpperRecalc(b.resultPartId) === curUpper && (!b.applicableModel || normUpperRecalc(b.applicableModel) === modelIdUpperRecalc)).forEach(ing => {
          if (level >= 1) {
            const dArr = directChildrenMap.get(currentId) || [];
            if (!dArr.includes(ing.ingredientPartId)) dArr.push(ing.ingredientPartId);
            directChildrenMap.set(currentId, dArr);
          }
          const nextParent = level === 1 ? currentId : (level >= 2 ? parentId : null);
          traverseDep(ing.ingredientPartId, level + 1, nextParent);
        });
      };
      traverseDep(modelId, 0, null);

      const getAllDescendantsRecalc = (rootPartId: string): string[] => {
        const result: string[] = [];
        const visited = new Set<string>([rootPartId]);
        const queue: string[] = [
          ...(directChildrenMap.get(rootPartId) || []),
          ...(level1Children.get(rootPartId) || [])
        ];
        while (queue.length > 0) {
          const cid = queue.shift()!;
          if (visited.has(cid)) continue;
          visited.add(cid);
          result.push(cid);
          const nextKids = directChildrenMap.get(cid) || [];
          for (const k of nextKids) {
            if (!visited.has(k)) queue.push(k);
          }
        }
        return result;
      };

      const laserChildren = children.filter(c => c.stageId === 'LASER');
      const bendingChildren = children.filter(c => c.stageId === 'BENDING');
      const weldingChildren = children.filter(c => c.stageId === 'WELDING');
      const paintingChildren = children.filter(c => c.stageId === 'PAINTING');

      const findLaserNestingItem = (poPartId: string, targetNestingId?: string): LaserNesting | undefined => {
        const cleanPoPart = normalizeLookup(poPartId);
        const partObj = findPart(poPartId);
        const cleanPartName = partObj ? normalizeLookup(partObj.name) : '';
        const cleanPartId = partObj ? normalizeLookup(partObj.id) : '';
        const isMatch = (ln: LaserNesting) => {
          if (targetNestingId && ln.nestingId !== targetNestingId) return false;
          if (ln.applicableModel) {
            const cleanApp = normalizeLookup(ln.applicableModel);
            const cleanCur = normalizeLookup(modelId);
            if (cleanApp && cleanCur && !cleanApp.includes(cleanCur) && !cleanCur.includes(cleanApp)) return false;
          }
          const cleanLn = normalizeLookup(ln.partId);
          if (!cleanLn) return false;
          if (cleanLn === cleanPoPart || (cleanPartId && cleanLn === cleanPartId) || (cleanPartName && cleanLn === cleanPartName)) return true;
          if (cleanPartName && cleanPartName.length >= 4 && (cleanLn.includes(cleanPartName) || cleanPartName.includes(cleanLn))) return true;
          if (cleanPoPart && cleanPoPart.length >= 4 && (cleanLn.includes(cleanPoPart) || cleanPoPart.includes(cleanLn))) return true;
          return false;
        };
        return laserNesting.find(ln => ln.applicableModel && normalizeLookup(ln.applicableModel) === normalizeLookup(modelId) && isMatch(ln)) || laserNesting.find(isMatch);
      };

      const runExistingForwardPass = (globalStart: number) => {
        const partStageFinishTime = new Map<string, Map<StageId, number>>();
        const passOccupied = new Map<string, { start: number; end: number }[]>();
        runningOccupied.forEach((arr, k) => passOccupied.set(k, arr.map(s => ({ ...s }))));

        const results = new Map<string, {
          plannedStartTime: number;
          expectedCompletionTime: number;
          assignedMachines?: string[];
          redirectedMachines?: { from: string; to: string; reason?: string }[];
          capacityOverflowDates?: string[];
          overtimeDates?: string[];
          machineWarning?: string;
          machineKeys: string[];
          allocatedSegments: { start: number; end: number }[];
          skipReserve: boolean;
        }>();

        const recordFinish = (partId: string, stageId: StageId, time: number) => {
          const key = normUpperRecalc(partId);
          let stages = partStageFinishTime.get(key);
          if (!stages) {
            stages = new Map<StageId, number>();
            partStageFinishTime.set(key, stages);
          }
          stages.set(stageId, time);
        };

        const getStageTime = (partId: string, stageId: StageId): number | undefined => {
          return partStageFinishTime.get(normUpperRecalc(partId))?.get(stageId);
        };

        const getFinish = (partId: string, stageId: StageId) => {
          return getStageTime(partId, stageId) || globalStart;
        };

        const scheduleExistingChild = (
          c: ProductionOrder,
          readyTime: number,
          stageId: StageId
        ) => {
          if (c.status === 'COMPLETED' || c.status === 'REJECTED') {
            const finish = c.completedAt || c.expectedCompletionTime || globalStart;
            recordFinish(c.partId, stageId, finish);
            return;
          }
          const qtyNeeded = Math.max(0, c.targetQuantity - (c.producedQuantity || 0));
          const steps = findNormStepsByPart(c.partId, stageId);
          let durationMs = 0;
          let machineKeys: string[] = stageId === 'LASER' ? ['__laser__'] : ['__default__'];
          let machineWorkloads: { machineKey: string; timeSecPerUnit: number }[] = [];
          let calcMeta: {
            assignedMachines: string[];
            redirectedMachines: { from: string; to: string; reason?: string }[];
            unresolvedBrokenMachines: { name: string; reason?: string }[];
          } = { assignedMachines: [], redirectedMachines: [], unresolvedBrokenMachines: [] };

          if (steps.length > 0) {
            const calc = calculateStageStepDuration(steps, qtyNeeded, stageId, machineStatuses);
            durationMs = calc.durationSec * 1000;
            if (calc.machineKeys.length > 0) machineKeys = calc.machineKeys;
            machineWorkloads = calc.machineWorkloads;
            calcMeta = calc;
          } else if (stageId === 'LASER') {
            durationMs = qtyNeeded * getIndividualLaserSecs(c.partId) * 1000;
          }

          const skipReserve = calcMeta.unresolvedBrokenMachines.length > 0;
          const childMode = c.capacityOverflowMode || masterOverflowMode;
          const machineWorkloadsMs = machineWorkloads.length > 0
            ? machineWorkloads.map(w => ({ machineKey: w.machineKey, timeMs: Math.max(0, w.timeSecPerUnit * Math.max(1, qtyNeeded) * 1000) }))
            : undefined;
          const res = this.scheduleTaskWithMachineQueue(readyTime, durationMs, stageId, machineKeys, shiftConfigs, passOccupied, childMode, machineWorkloadsMs);
          if (!skipReserve && res.allocatedSegments.length > 0) {
            this.reserveMachineSegments(passOccupied, stageId, res.allocatedSegments, machineWorkloads, qtyNeeded, machineKeys);
          }

          const warning = calcMeta.unresolvedBrokenMachines.length > 0
            ? `Máy hư chưa có máy thay thế: ${calcMeta.unresolvedBrokenMachines.map(u => `${u.name}${u.reason ? ` (${u.reason})` : ''}`).join(', ')}`
            : undefined;

          results.set(c.id, {
            plannedStartTime: res.start,
            expectedCompletionTime: res.end,
            assignedMachines: calcMeta.assignedMachines.length > 0 ? calcMeta.assignedMachines : undefined,
            redirectedMachines: calcMeta.redirectedMachines.length > 0 ? calcMeta.redirectedMachines : undefined,
            capacityOverflowDates: res.overflowDates.length > 0 ? res.overflowDates : undefined,
            overtimeDates: res.overtimeDates.length > 0 ? res.overtimeDates : undefined,
            machineWarning: warning,
            machineKeys,
            allocatedSegments: res.allocatedSegments,
            skipReserve
          });
          recordFinish(c.partId, stageId, res.end);
        };

        // 1. LASER (tính theo định mức thời gian & máy từng linh kiện ở tab Laser, Tổ hợp Laser chỉ để xem)
        laserChildren.forEach(c => scheduleExistingChild(c, globalStart, 'LASER'));

        // 2. BENDING
        [...bendingChildren]
          .map(c => ({ c, readyTime: getFinish(c.partId, 'LASER') }))
          .sort((a, b) => a.readyTime - b.readyTime || a.c.partId.localeCompare(b.c.partId))
          .forEach(({ c, readyTime }) => {
            scheduleExistingChild(c, readyTime, 'BENDING');
          });

        // 3. WELDING (ưu tiên bán thành phẩm xong trước, trong cùng nhóm xếp theo readyTime tăng dần)
        const remWeld = [...weldingChildren];
        const doneWeldIds = new Set<string>();
        while (remWeld.length > 0) {
          const batch: { c: ProductionOrder; readyTime: number }[] = [];
          const waiting: ProductionOrder[] = [];
          for (const c of remWeld) {
            const deps = getAllDescendantsRecalc(c.partId);
            const hasPending = deps.some(cid =>
              remWeld.some(other => normUpperRecalc(other.partId) === normUpperRecalc(cid) && !doneWeldIds.has(other.id))
            );
            if (hasPending) {
              waiting.push(c);
            } else {
              const compReady = deps.length === 0 ? globalStart : Math.max(...deps.map(cid => {
                const wEnd = getStageTime(cid, 'WELDING');
                if (wEnd !== undefined) return wEnd;
                const bEnd = getStageTime(cid, 'BENDING');
                if (bEnd !== undefined) return bEnd;
                return getFinish(cid, 'LASER');
              }));
              const myBend = getStageTime(c.partId, 'BENDING');
              const myLaser = getStageTime(c.partId, 'LASER');
              const myReady = myBend !== undefined ? myBend : (myLaser !== undefined ? myLaser : globalStart);
              batch.push({ c, readyTime: Math.max(compReady, myReady) });
            }
          }
          if (batch.length === 0) {
            for (const c of waiting) {
              const myBend = getStageTime(c.partId, 'BENDING');
              const myLaser = getStageTime(c.partId, 'LASER');
              batch.push({ c, readyTime: myBend !== undefined ? myBend : (myLaser !== undefined ? myLaser : globalStart) });
            }
            waiting.length = 0;
          }
          batch.sort((a, b) => a.readyTime - b.readyTime || a.c.partId.localeCompare(b.c.partId));
          batch.forEach(({ c, readyTime }) => {
            scheduleExistingChild(c, readyTime, 'WELDING');
            doneWeldIds.add(c.id);
          });
          remWeld.length = 0;
          remWeld.push(...waiting);
        }

        // 4. PAINTING (phải chờ xong công đoạn trước của chính linh kiện VÀ toàn bộ linh kiện thành phần BOM)
        [...paintingChildren]
          .map(c => {
            const w = getStageTime(c.partId, 'WELDING');
            const b = getStageTime(c.partId, 'BENDING');
            const l = getStageTime(c.partId, 'LASER');
            const ownReady = w !== undefined ? w : (b !== undefined ? b : (l !== undefined ? l : globalStart));
            const deps = getAllDescendantsRecalc(c.partId);
            let depReady = deps.length === 0 ? globalStart : Math.max(globalStart, ...deps.map(cid => {
              const cw = getStageTime(cid, 'WELDING');
              if (cw !== undefined) return cw;
              const cb = getStageTime(cid, 'BENDING');
              if (cb !== undefined) return cb;
              const cl = getStageTime(cid, 'LASER');
              return cl !== undefined ? cl : globalStart;
            }));
            if (ownReady === globalStart && depReady === globalStart) {
              partStageFinishTime.forEach((stagesMap, otherKey) => {
                if (otherKey !== normUpperRecalc(c.partId) && isSamePartOrVariant(otherKey, c.partId, partsList)) {
                  const vw = stagesMap.get('WELDING');
                  const vb = stagesMap.get('BENDING');
                  const vl = stagesMap.get('LASER');
                  const vEnd = vw !== undefined ? vw : (vb !== undefined ? vb : vl);
                  if (vEnd !== undefined && vEnd > depReady) depReady = vEnd;
                }
              });
            }
            return { c, readyTime: Math.max(ownReady, depReady) };
          })
          .sort((a, b) => a.readyTime - b.readyTime || a.c.partId.localeCompare(b.c.partId))
          .forEach(({ c, readyTime }) => {
            scheduleExistingChild(c, readyTime, 'PAINTING');
          });

        const activeEnds = Array.from(results.values()).map(r => r.expectedCompletionTime);
        const activeStarts = Array.from(results.values()).map(r => r.plannedStartTime);
        const allEnds = [...activeEnds, ...children.filter(c => c.status === 'COMPLETED' && c.expectedCompletionTime).map(c => c.expectedCompletionTime!)];
        const allStarts = [...activeStarts, ...children.filter(c => c.status === 'COMPLETED' && c.plannedStartTime).map(c => c.plannedStartTime!)];

        return {
          results,
          maxEnd: allEnds.length > 0 ? Math.max(...allEnds) : globalStart,
          minStart: allStarts.length > 0 ? Math.min(...allStarts) : globalStart
        };
      };

      const fwd = runExistingForwardPass(minFloorStart);
      let best = fwd;

      if (targetCompletionTime) {
        const effectiveTarget = targetCompletionTime >= fwd.maxEnd
          ? targetCompletionTime
          : fwd.maxEnd + 5000;
        if (effectiveTarget > minFloorStart) {
          let low = minFloorStart;
          let high = effectiveTarget;
          for (let i = 0; i < 24; i++) {
            if (high - low < 15000) break;
            const mid = low + Math.floor((high - low) / 2);
            const attempt = runExistingForwardPass(mid);
            if (attempt.maxEnd <= effectiveTarget) {
              best = attempt;
              low = mid + 1;
            } else {
              high = mid - 1;
            }
          }
        }
      }

      const masterAssigned = new Set<string>();
      const masterRedirected = new Map<string, { from: string; to: string; reason?: string }>();
      const masterOverflow = new Set<string>();
      const masterOvertime = new Set<string>();
      const masterWarnings = new Set<string>();

      children.forEach(c => {
        const res = best.results.get(c.id);
        if (!res) return;
        c.plannedStartTime = res.plannedStartTime;
        c.expectedCompletionTime = res.expectedCompletionTime;
        if (masterOverflowMode === 'OVERTIME_SAME_DAY') c.capacityOverflowMode = 'OVERTIME_SAME_DAY';
        else delete c.capacityOverflowMode;
        if (res.assignedMachines) {
          c.assignedMachines = res.assignedMachines;
          res.assignedMachines.forEach(m => masterAssigned.add(m));
        } else {
          delete c.assignedMachines;
        }
        if (res.redirectedMachines) {
          c.redirectedMachines = res.redirectedMachines;
          res.redirectedMachines.forEach(r => masterRedirected.set(`${r.from}->${r.to}`, r));
          redirectedSubPOs++;
        } else {
          delete c.redirectedMachines;
        }
        if (res.capacityOverflowDates) {
          c.capacityOverflowDates = res.capacityOverflowDates;
          res.capacityOverflowDates.forEach(d => masterOverflow.add(d));
          overflowSubPOs++;
        } else {
          delete c.capacityOverflowDates;
        }
        if (res.overtimeDates) {
          c.overtimeDates = res.overtimeDates;
          res.overtimeDates.forEach(d => masterOvertime.add(d));
        } else {
          delete c.overtimeDates;
        }
        if (res.machineWarning) {
          c.machineWarning = res.machineWarning;
          masterWarnings.add(res.machineWarning);
          unresolvedBrokenSubPOs++;
        } else {
          delete c.machineWarning;
        }

        if (!res.skipReserve && res.allocatedSegments.length > 0 && c.stageId) {
          res.machineKeys.forEach(k => {
            const mapKey = `${c.stageId}::${k}`;
            const arr = runningOccupied.get(mapKey) || [];
            arr.push(...res.allocatedSegments);
            runningOccupied.set(mapKey, arr);
          });
        }

        if (masterOverflowMode === 'OVERTIME_SAME_DAY' || c.capacityOverflowDates || c.overtimeDates) {
          masterOverflowModes[c.id] = {
            mode: masterOverflowMode,
            overflowDates: c.capacityOverflowDates,
            overtimeDates: c.overtimeDates
          };
          overflowModesChanged = true;
        }

        updatedSubPOs++;
        changedPOs.push(c);
      });

      master.plannedStartTime = best.minStart;
      master.expectedCompletionTime = targetCompletionTime || best.maxEnd;
      master.assignedMachines = masterAssigned.size > 0 ? Array.from(masterAssigned) : undefined;
      master.redirectedMachines = masterRedirected.size > 0 ? Array.from(masterRedirected.values()) : undefined;
      master.capacityOverflowDates = masterOverflow.size > 0 ? Array.from(masterOverflow) : undefined;
      master.overtimeDates = masterOvertime.size > 0 ? Array.from(masterOvertime) : undefined;
      master.capacityOverflowMode = masterOverflowMode === 'OVERTIME_SAME_DAY' ? 'OVERTIME_SAME_DAY' : undefined;
      master.machineWarning = masterWarnings.size > 0 ? Array.from(masterWarnings).join(' | ') : undefined;

      if (masterOverflowMode === 'OVERTIME_SAME_DAY' || master.capacityOverflowDates || master.overtimeDates) {
        masterOverflowModes[master.id] = {
          mode: masterOverflowMode,
          overflowDates: master.capacityOverflowDates,
          overtimeDates: master.overtimeDates
        };
        overflowModesChanged = true;
      }

      updatedMasters++;
      changedPOs.push(master);
    }

    if (overflowModesChanged) {
      this.savePOOverflowModes(masterOverflowModes);
    }

    if (changedPOs.length > 0) {
      this.saveProductionOrders(pos);
      await persistProductionOrdersToSupabase(changedPOs).catch(err => {
        console.warn('[Supabase] recalculateActivePOsSchedule error:', err);
      });
    }

    return {
      updatedMasters,
      updatedSubPOs,
      redirectedSubPOs,
      unresolvedBrokenSubPOs,
      overflowSubPOs
    };
  },

  createSingleOddPO(
    partId: string, 
    stageId: StageId, 
    quantity: number, 
    creator?: { username: string; fullName: string; role?: string; canApprove?: boolean }
  ): ProductionOrder {
    const pos = this.getProductionOrders();
    const dateStr = format(Date.now(), 'ddMM');
    const cleanPart = partId.length > 8 ? partId.substring(0, 8).toUpperCase() : partId.toUpperCase();
    const generateUniqueId = () => {
      let newId = "";
      do {
        newId = `PO-LE-${stageId}-${cleanPart}-${dateStr}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
      } while (pos.some(p => p.id === newId));
      return newId;
    };
    const stageName = STAGES.find(s => s.id === stageId)?.name || stageId;
    const canApprove = creator?.role === 'ADMIN' || creator?.canApprove === true;
    const initialStatus = canApprove ? 'PENDING' : 'PENDING_APPROVAL';

    const newPo: ProductionOrder = {
      id: generateUniqueId(),
      partId: partId,
      stageId: stageId,
      targetQuantity: quantity,
      producedQuantity: 0,
      exportedQuantity: 0,
      status: initialStatus,
      createdAt: Date.now(),
      isOddPO: true,
      note: `PO Dư Lẻ (${stageName})${canApprove ? '' : ' - Chờ Admin phê duyệt'}`,
      createdBy: creator?.username,
      createdByName: creator?.fullName,
      approvedBy: canApprove ? creator?.username : undefined,
      approvedByName: canApprove ? creator?.fullName : undefined,
      approvedAt: canApprove ? Date.now() : undefined,
    };
    this.saveProductionOrders([newPo, ...pos]);
    persistProductionOrdersToSupabase([newPo]);
    return newPo;
  },

  approveOddPO(id: string, approver: { username: string; fullName: string }): { success: boolean; po?: ProductionOrder; error?: string } {
    const pos = this.getProductionOrders();
    const index = pos.findIndex(p => p.id === id);
    if (index === -1) return { success: false, error: 'Không tìm thấy PO cần duyệt' };

    pos[index] = {
      ...pos[index],
      status: 'PENDING',
      approvedBy: approver.username,
      approvedByName: approver.fullName,
      approvedAt: Date.now(),
      note: (pos[index].note || '').replace(' - Chờ Admin phê duyệt', '') + ' (Đã duyệt)'
    };
    this.saveProductionOrders(pos);
    persistProductionOrdersToSupabase([pos[index]]);
    return { success: true, po: pos[index] };
  },

  rejectOddPO(id: string): { success: boolean; error?: string } {
    const pos = this.getProductionOrders();
    const index = pos.findIndex(p => p.id === id);
    if (index === -1) return { success: false, error: 'Không tìm thấy PO' };

    pos[index] = {
      ...pos[index],
      status: 'REJECTED',
      note: (pos[index].note || '') + ' (Đã từ chối)'
    };
    this.saveProductionOrders(pos);
    persistProductionOrdersToSupabase([pos[index]]);
    return { success: true };
  },

  getDeletedPOBackups(): DeletedPOBackup[] {
    return getCached(STORAGE_KEYS.DELETED_PO_BACKUPS, () => {
      try {
        const data = localStorage.getItem(STORAGE_KEYS.DELETED_PO_BACKUPS);
        if (data) return JSON.parse(data);
      } catch {}
      return [];
    });
  },

  saveDeletedPOBackups(backups: DeletedPOBackup[]): void {
    localStorage.setItem(STORAGE_KEYS.DELETED_PO_BACKUPS, JSON.stringify(backups));
    cache[STORAGE_KEYS.DELETED_PO_BACKUPS] = backups;
    queueConfigPersist(STORAGE_KEYS.DELETED_PO_BACKUPS, backups);
  },

  addDeletedPOBackup(backup: DeletedPOBackup): void {
    const list = this.getDeletedPOBackups();
    const updated = [backup, ...list.filter(b => b.id !== backup.id)].slice(0, 100);
    this.saveDeletedPOBackups(updated);
  },

  deletePO(id: string, deletedBy?: string): { success: boolean; backedUp: boolean } {
    const pos = this.getProductionOrders();
    const target = pos.find(p => p.id === id);
    if (!target) return { success: false, backedUp: false };

    // Tìm tất cả các PO con thuộc master PO này (nếu có)
    const children = pos.filter(p => p.masterPoId === id);

    // 1. NON-DESTRUCTIVE BACKUP: Tự động sao lưu toàn bộ thông tin PO trước khi xóa để hỗ trợ Rollback
    try {
      const backup: DeletedPOBackup = {
        id: 'del_po_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
        timestamp: Date.now(),
        deletedAtStr: format(new Date(), 'HH:mm:ss dd/MM/yyyy'),
        deletedBy: deletedBy || 'Admin',
        masterPo: { ...target },
        childPos: children.map(c => ({ ...c })),
        isOddPO: !!target.isOddPO
      };
      this.addDeletedPOBackup(backup);
    } catch (err) {
      console.error('[PO Rollback] Lỗi khi tạo backup PO trước khi xóa:', err);
    }

    // 2. Xóa khỏi danh sách PO hoạt động & dọn metadata overflow mode
    const filtered = pos.filter(p => p.id !== id && p.masterPoId !== id);
    try {
      const modes = this.getPOOverflowModes();
      let modesDirty = false;
      if (modes[id]) { delete modes[id]; modesDirty = true; }
      children.forEach(c => { if (modes[c.id]) { delete modes[c.id]; modesDirty = true; } });
      if (modesDirty) this.savePOOverflowModes(modes);
    } catch {}
    this.saveProductionOrders(filtered);
    deletePOFromSupabase(id);

    return { success: true, backedUp: true };
  },

  restoreDeletedPO(backupId: string): { success: boolean; restoredCount: number; message: string } {
    const backups = this.getDeletedPOBackups();
    const bIndex = backups.findIndex(b => b.id === backupId);
    if (bIndex === -1) {
      return { success: false, restoredCount: 0, message: 'Không tìm thấy bản sao lưu PO này trong thùng rác!' };
    }

    const backup = backups[bIndex];
    const pos = this.getProductionOrders();
    const ordersToRestore: ProductionOrder[] = [backup.masterPo, ...(backup.childPos || [])];

    const existingIds = new Set(pos.map(p => p.id));
    const newOrdersToAdd: ProductionOrder[] = [];

    for (const order of ordersToRestore) {
      if (!existingIds.has(order.id)) {
        newOrdersToAdd.push(order);
        existingIds.add(order.id);
      }
    }

    const newPos = [...pos, ...newOrdersToAdd];
    this.saveProductionOrders(newPos);
    persistProductionOrdersToSupabase(newOrdersToAdd);

    // Xóa khỏi danh sách sao lưu sau khi đã khôi phục thành công
    backups.splice(bIndex, 1);
    this.saveDeletedPOBackups(backups);

    return {
      success: true,
      restoredCount: newOrdersToAdd.length,
      message: `Đã khôi phục thành công PO ${backup.masterPo.id} và ${backup.childPos?.length || 0} công đoạn con!`
    };
  },

  restoreAllDeletedPOs(): { success: boolean; restoredCount: number; message: string } {
    const backups = this.getDeletedPOBackups();
    if (backups.length === 0) {
      return { success: false, restoredCount: 0, message: 'Thùng rác trống, không có PO nào cần khôi phục!' };
    }

    const pos = this.getProductionOrders();
    const existingIds = new Set(pos.map(p => p.id));
    const newOrdersToAdd: ProductionOrder[] = [];

    for (const backup of backups) {
      const ordersToRestore: ProductionOrder[] = [backup.masterPo, ...(backup.childPos || [])];
      for (const order of ordersToRestore) {
        if (!existingIds.has(order.id)) {
          newOrdersToAdd.push(order);
          existingIds.add(order.id);
        }
      }
    }

    const newPos = [...pos, ...newOrdersToAdd];
    this.saveProductionOrders(newPos);
    persistProductionOrdersToSupabase(newOrdersToAdd);

    // Làm sạch thùng rác
    this.saveDeletedPOBackups([]);

    return {
      success: true,
      restoredCount: newOrdersToAdd.length,
      message: `Đã khôi phục toàn bộ ${backups.length} lệnh sản xuất từ thùng rác (${newOrdersToAdd.length} PO con/tổng)!`
    };
  },

  clearDeletedPOBackups(): void {
    this.saveDeletedPOBackups([]);
  },

  getPOSnapshots(): POSnapshot[] {
    return getCached(STORAGE_KEYS.PO_SNAPSHOTS, () => {
      try {
        const data = localStorage.getItem(STORAGE_KEYS.PO_SNAPSHOTS);
        if (data) return JSON.parse(data);
      } catch {}
      return [];
    });
  },

  savePOSnapshots(snapshots: POSnapshot[]): void {
    localStorage.setItem(STORAGE_KEYS.PO_SNAPSHOTS, JSON.stringify(snapshots));
    cache[STORAGE_KEYS.PO_SNAPSHOTS] = snapshots;
    queueConfigPersist(STORAGE_KEYS.PO_SNAPSHOTS, snapshots);
  },

  takePOSnapshot(label?: string, creator?: string): POSnapshot {
    const pos = this.getProductionOrders();
    const snapshot: POSnapshot = {
      id: 'snap_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
      timestamp: Date.now(),
      createdAtStr: format(new Date(), 'HH:mm:ss dd/MM/yyyy'),
      label: label || `Bản chụp ${pos.length} lệnh sản xuất`,
      creator: creator || 'Hệ thống',
      poCount: pos.length,
      orders: JSON.parse(JSON.stringify(pos))
    };
    const list = this.getPOSnapshots();
    const updated = [snapshot, ...list].slice(0, 20);
    this.savePOSnapshots(updated);
    return snapshot;
  },

  rollbackPOSnapshot(snapshotId: string): { success: boolean; message: string } {
    const snapshots = this.getPOSnapshots();
    const snap = snapshots.find(s => s.id === snapshotId);
    if (!snap) return { success: false, message: 'Không tìm thấy bản chụp dữ liệu này!' };

    // Tự động chụp trạng thái hiện tại trước khi khôi phục
    this.takePOSnapshot(`Tự động lưu trước khi Rollback về [${snap.label}]`);

    this.saveProductionOrders(snap.orders);
    persistProductionOrdersToSupabase(snap.orders);
    return { success: true, message: `Đã rollback về bản chụp "${snap.label}" (${snap.poCount} PO) thành công!` };
  },

  clearStageInventory(stageId: StageId, location: 'IN' | 'OUT') {
    const inventory = this.getInventory();
    const newInventory = inventory.filter(item => !(item.stageId === stageId && item.location === location));
    this.saveInventory(newInventory);
    clearStageInventoryFromSupabase(stageId, location);
  },

  updateSubPoQty(id: string, qty: number) {
    const pos = this.getProductionOrders();
    const targetPo = pos.find(p => p.id === id);
    if (!targetPo) return;

    // Only update the specific target PO, not all related POs
    targetPo.targetQuantity = qty;
    
    // Recalculate status
    const isProduced = targetPo.producedQuantity >= targetPo.targetQuantity;
    const isExported = (targetPo.exportedQuantity || 0) >= targetPo.targetQuantity;
    
    // If it was already completed but now target is higher, put back to IN_PROGRESS. 
    // If it wasn't completed but now meets target, complete it.
    if (isProduced && isExported) {
      targetPo.status = 'COMPLETED';
      if (!targetPo.completedAt) targetPo.completedAt = Date.now();
    } else {
      targetPo.status = (targetPo.producedQuantity > 0 || (targetPo.exportedQuantity && targetPo.exportedQuantity > 0)) ? 'IN_PROGRESS' : 'PENDING';
      targetPo.completedAt = undefined;
    }

    this.saveProductionOrders(pos);
    persistProductionOrdersToSupabase([targetPo]);
  },

  async updateSubPoTime(id: string, newExpectedTime: number) {
    const pos = this.getProductionOrders();
    const targetPo = pos.find(p => p.id === id);
    if (!targetPo) return;

    const isMasterPo = !targetPo.masterPoId && !targetPo.stageId;
    if (isMasterPo) {
      targetPo.expectedCompletionTime = newExpectedTime;
      const deadlines = this.getPOTargetDeadlines();
      deadlines[targetPo.id] = newExpectedTime;
      this.savePOTargetDeadlines(deadlines);
    } else {
      if (targetPo.expectedCompletionTime && targetPo.plannedStartTime) {
        const timeDiff = newExpectedTime - targetPo.expectedCompletionTime;
        targetPo.plannedStartTime += timeDiff;
      } else if (!targetPo.plannedStartTime) {
        targetPo.plannedStartTime = newExpectedTime - (targetPo.leadTime ? targetPo.leadTime * 1000 : 0);
      }
      targetPo.expectedCompletionTime = newExpectedTime;
      delete targetPo.capacityOverflowDates;
    }

    this.saveProductionOrders(pos);
    await persistProductionOrdersToSupabase([targetPo]);
  },

  async updateBatchSubPoTime(updates: { id: string; expectedCompletionTime: number }[]) {
    if (!updates || updates.length === 0) return;
    const pos = this.getProductionOrders();
    const updateMap = new Map(updates.map(u => [u.id, u.expectedCompletionTime]));
    const updatedList: ProductionOrder[] = [];

    pos.forEach(targetPo => {
      const newExpectedTime = updateMap.get(targetPo.id);
      if (newExpectedTime === undefined || isNaN(newExpectedTime)) return;

      if (targetPo.expectedCompletionTime && targetPo.plannedStartTime) {
        const timeDiff = newExpectedTime - targetPo.expectedCompletionTime;
        targetPo.plannedStartTime += timeDiff;
      } else if (!targetPo.plannedStartTime) {
        targetPo.plannedStartTime = newExpectedTime - (targetPo.leadTime ? targetPo.leadTime * 1000 : 0);
      }
      targetPo.expectedCompletionTime = newExpectedTime;
      delete targetPo.capacityOverflowDates;
      updatedList.push(targetPo);
    });

    if (updatedList.length > 0) {
      this.saveProductionOrders(pos);
      await persistProductionOrdersToSupabase(updatedList);
    }
  },

  async updateSubPoProgress(id: string, producedQuantity: number, exportedQuantity: number) {
    const pos = this.getProductionOrders();
    const targetPo = pos.find(p => p.id === id);
    if (!targetPo) return;

    const cleanProduced = Math.max(0, Math.round(Number(producedQuantity) || 0));
    const cleanExported = Math.max(0, Math.round(Number(exportedQuantity) || 0));

    targetPo.producedQuantity = cleanProduced;
    targetPo.exportedQuantity = cleanExported;

    const isProduced = targetPo.producedQuantity >= targetPo.targetQuantity;
    const isExported = (targetPo.exportedQuantity || 0) >= targetPo.targetQuantity;

    if (isProduced && isExported) {
      targetPo.status = 'COMPLETED';
      if (!targetPo.completedAt) targetPo.completedAt = Date.now();
    } else {
      targetPo.status = (targetPo.producedQuantity > 0 || (targetPo.exportedQuantity && targetPo.exportedQuantity > 0))
        ? 'IN_PROGRESS'
        : 'PENDING';
      targetPo.completedAt = undefined;
    }

    let masterPo: ProductionOrder | undefined;
    if (targetPo.masterPoId) {
      masterPo = pos.find(p => p.id === targetPo.masterPoId);
      if (masterPo && masterPo.status !== 'PAUSED') {
        const subs = pos.filter(p => p.masterPoId === masterPo!.id);
        if (subs.length > 0) {
          const allCompleted = subs.every(s => s.status === 'COMPLETED');
          const hasStarted = subs.some(s => s.status === 'IN_PROGRESS' || s.status === 'COMPLETED' || s.producedQuantity > 0 || (s.exportedQuantity || 0) > 0);
          if (allCompleted) {
            masterPo.status = 'COMPLETED';
            if (!masterPo.completedAt) masterPo.completedAt = Date.now();
          } else if (hasStarted) {
            masterPo.status = 'IN_PROGRESS';
            masterPo.completedAt = undefined;
          } else {
            masterPo.status = 'PENDING';
            masterPo.completedAt = undefined;
          }
        }
      }
    }

    this.saveProductionOrders(pos);
    await persistProductionOrdersToSupabase(masterPo ? [targetPo, masterPo] : [targetPo]);
  },

  reconcileProductionOrders(): { updatedCount: number; changedPOs: ProductionOrder[] } {
    const pos = this.getProductionOrders();
    const txs = this.getTransactions();
    const parts = this.getParts();
    if (!pos || pos.length === 0 || !txs || txs.length === 0) return { updatedCount: 0, changedPOs: [] };

    const changedPOs: ProductionOrder[] = [];
    let updatedTxs = false;

    // Group POs by stageId for fast O(1) lookup
    const posByStage = new Map<string, ProductionOrder[]>();
    for (const p of pos) {
      if (p.stageId) {
        let list = posByStage.get(p.stageId);
        if (!list) {
          list = [];
          posByStage.set(p.stageId, list);
        }
        list.push(p);
      }
    }
    // Sort each stage's candidate PO list in strict FIFO order
    posByStage.forEach(list => {
      list.sort((a, b) => (a.plannedStartTime || a.createdAt || 0) - (b.plannedStartTime || b.createdAt || 0));
    });

    // 1. Link unlinked transactions that represent completed output or export
    for (const t of txs) {
      if (!t.poId && t.stageId) {
        const isProd = (t.type === 'STAGE_OUT' && t.location === 'IN') || (t.type === 'STAGE_IN' && t.location === 'OUT');
        const isExp = (t.type === 'STAGE_OUT' && t.location === 'OUT');
        if (isProd || isExp) {
          const stagePos = posByStage.get(t.stageId) || [];
          const matchPo = stagePos.find(p => 
            p.status !== 'COMPLETED' && 
            p.status !== 'PENDING_APPROVAL' && 
            p.status !== 'REJECTED' &&
            (isPartMatchingPO(t.partId, p.partId, parts) || (t.partName && isPartMatchingPO(t.partName, p.partId, parts)))
          ) || stagePos.find(p => 
            isPartMatchingPO(t.partId, p.partId, parts) || (t.partName && isPartMatchingPO(t.partName, p.partId, parts))
          );

          if (matchPo) {
            t.poId = matchPo.id;
            updatedTxs = true;
          }
        }
      }
    }

    if (updatedTxs) {
      this.saveTransactions(txs);
    }

    // 2. Pre-aggregate transactions by poId in ONE SINGLE PASS O(T)
    const prodByPoId = new Map<string, number>();
    const expByPoId = new Map<string, number>();

    for (const t of txs) {
      if (t.poId) {
        if ((t.type === 'STAGE_OUT' && t.location === 'IN') || (t.type === 'STAGE_IN' && t.location === 'OUT')) {
          prodByPoId.set(t.poId, (prodByPoId.get(t.poId) || 0) + (t.quantity || 0));
        } else if (t.type === 'STAGE_OUT' && t.location === 'OUT') {
          expByPoId.set(t.poId, (expByPoId.get(t.poId) || 0) + (t.quantity || 0));
        }
      }
    }

    // 3. Accumulate actual produced and exported quantities for each sub-PO in ONE PASS O(P)
    pos.forEach(po => {
      if (!po.stageId) return;

      const prodFromTxs = prodByPoId.get(po.id) || 0;
      const expFromTxs = expByPoId.get(po.id) || 0;

      const targetProduced = Math.max(po.producedQuantity || 0, prodFromTxs);
      const targetExported = Math.max(po.exportedQuantity || 0, expFromTxs);

      let changed = false;
      if (targetProduced !== po.producedQuantity) {
        po.producedQuantity = targetProduced;
        changed = true;
      }
      if (targetExported !== (po.exportedQuantity || 0)) {
        po.exportedQuantity = targetExported;
        changed = true;
      }

      const isTargetReached = po.targetQuantity > 0 && po.producedQuantity >= po.targetQuantity;
      const isExportReached = po.targetQuantity > 0 && (po.exportedQuantity || 0) >= po.targetQuantity;

      if (isTargetReached && isExportReached) {
        if (po.status !== 'COMPLETED') {
          po.status = 'COMPLETED';
          if (!po.completedAt) po.completedAt = Date.now();
          changed = true;
        }
      } else if (po.producedQuantity > 0 || (po.exportedQuantity && po.exportedQuantity > 0)) {
        if (po.status === 'PENDING') {
          po.status = 'IN_PROGRESS';
          changed = true;
        }
      }

      if (changed) {
        changedPOs.push(po);
      }
    });

    // 4. Reconcile Master POs
    const masterPOs = pos.filter(p => !p.stageId || !p.masterPoId);
    masterPOs.forEach(master => {
      const subs = pos.filter(p => p.masterPoId === master.id);
      if (subs.length > 0) {
        const allCompleted = subs.every(s => s.status === 'COMPLETED');
        const hasStarted = subs.some(s => s.status === 'IN_PROGRESS' || s.producedQuantity > 0 || (s.exportedQuantity && s.exportedQuantity > 0));
        let newStatus = master.status;
        if (allCompleted) {
          newStatus = 'COMPLETED';
        } else if (hasStarted) {
          newStatus = 'IN_PROGRESS';
        }
        if (newStatus !== master.status) {
          master.status = newStatus;
          if (newStatus === 'COMPLETED' && !master.completedAt) master.completedAt = Date.now();
          changedPOs.push(master);
        }
      }
    });

    if (changedPOs.length > 0) {
      this.saveProductionOrders(pos);
      persistProductionOrdersToSupabase(changedPOs);
    }

    return { updatedCount: changedPOs.length, changedPOs };
  },

  getStorageStats() {
    const parts = this.getParts();
    const pos = this.getProductionOrders();
    const inventory = this.getInventory();
    const transactions = this.getTransactions();
    const labels = this.getLabels();
    const bom = this.getBOM();
    const bomV2 = this.getBOMV2();
    const modelBom = this.getModelBOM();
    const norms = this.getNorms();
    const laserNesting = this.getLaserNesting();
    const shiftConfigs = this.getShiftConfigs();
    const transformations = this.getTransformations();
    const glazingPlans = this.getGlazingPlans();

    let totalBytes = 0;
    let totalKeys = 0;
    if (typeof window !== 'undefined' && window.localStorage) {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && (key.startsWith('wip_') || Object.values(STORAGE_KEYS).includes(key) || key === 'wip_labels')) {
          totalKeys++;
          const val = localStorage.getItem(key) || '';
          totalBytes += (key.length + val.length) * 2;
        }
      }
    }

    return {
      partsCount: parts.length,
      posCount: pos.length,
      inventoryCount: inventory.length,
      transactionsCount: transactions.length,
      labelsCount: labels.length,
      bomCount: bom.length,
      bomV2Count: bomV2.length,
      modelBomCount: modelBom.length,
      normsCount: norms.length,
      laserNestingCount: laserNesting.length,
      shiftConfigsCount: shiftConfigs.length,
      transformationsCount: transformations.length,
      glazingPlansCount: glazingPlans.length,
      totalKeys,
      totalBytes,
      sizeFormatted: totalBytes > 1024 * 1024 
        ? `${(totalBytes / (1024 * 1024)).toFixed(2)} MB` 
        : `${(totalBytes / 1024).toFixed(1)} KB`
    };
  },

  exportBackupData() {
    const stats = this.getStorageStats();
    const storageDump: Record<string, any> = {};

    if (typeof window !== 'undefined' && window.localStorage) {
      // 1. Gather all known STORAGE_KEYS
      Object.values(STORAGE_KEYS).forEach(k => {
        const val = localStorage.getItem(k);
        if (val !== null) {
          try {
            storageDump[k] = JSON.parse(val);
          } catch {
            storageDump[k] = val;
          }
        }
      });

      // 2. Gather wip_labels and any other dynamic wip_ keys
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && (k.startsWith('wip_') || k === 'wip_labels')) {
          if (!(k in storageDump)) {
            const val = localStorage.getItem(k);
            if (val !== null) {
              try {
                storageDump[k] = JSON.parse(val);
              } catch {
                storageDump[k] = val;
              }
            }
          }
        }
      }
    }

    return {
      app: 'WIP_TRACKING_SYSTEM',
      version: '1.0',
      exportedAt: new Date().toISOString(),
      exportDateFormatted: format(new Date(), 'dd/MM/yyyy HH:mm:ss'),
      summary: stats,
      storage: storageDump
    };
  },

  downloadBackupFile(customFilename?: string): string {
    const backup = this.exportBackupData();
    const dateStr = format(new Date(), 'yyyyMMdd_HHmmss');
    const filename = customFilename || `WIP_LocalStorage_Backup_${dateStr}.json`;
    const jsonStr = JSON.stringify(backup, null, 2);
    const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', filename);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    return filename;
  },

  validateBackupJson(rawStringOrObject: any): { 
    valid: boolean; 
    error?: string; 
    storageData?: Record<string, any>; 
    metadata?: any;
    stats?: any;
  } {
    let parsed: any;
    if (typeof rawStringOrObject === 'string') {
      try {
        parsed = JSON.parse(rawStringOrObject);
      } catch (err: any) {
        return { valid: false, error: 'Tệp không phải định dạng JSON hợp lệ: ' + (err?.message || '') };
      }
    } else {
      parsed = rawStringOrObject;
    }

    if (!parsed || typeof parsed !== 'object') {
      return { valid: false, error: 'Dữ liệu JSON rỗng hoặc không đúng cấu trúc đối tượng' };
    }

    let storageData: Record<string, any> = {};
    let metadata: any = null;

    if (parsed.storage && typeof parsed.storage === 'object') {
      storageData = parsed.storage;
      metadata = {
        app: parsed.app,
        version: parsed.version,
        exportedAt: parsed.exportedAt,
        exportDateFormatted: parsed.exportDateFormatted,
        summary: parsed.summary
      };
    } else if (parsed.data && typeof parsed.data === 'object') {
      storageData = parsed.data;
      metadata = { exportedAt: parsed.exportedAt };
    } else {
      storageData = parsed;
    }

    const keys = Object.keys(storageData);
    const hasWipKeys = keys.some(k => k.startsWith('wip_') || Object.values(STORAGE_KEYS).includes(k) || k === 'wip_labels');

    if (!hasWipKeys) {
      return { 
        valid: false, 
        error: 'Không tìm thấy dữ liệu hợp lệ của hệ thống WIP (không có khóa dữ liệu wip_* nào trong file).' 
      };
    }

    const partsCount = Array.isArray(storageData[STORAGE_KEYS.PARTS]) ? storageData[STORAGE_KEYS.PARTS].length : 0;
    const posCount = Array.isArray(storageData[STORAGE_KEYS.PRODUCTION_ORDERS]) ? storageData[STORAGE_KEYS.PRODUCTION_ORDERS].length : 0;
    const inventoryCount = Array.isArray(storageData[STORAGE_KEYS.INVENTORY]) ? storageData[STORAGE_KEYS.INVENTORY].length : 0;
    const transactionsCount = Array.isArray(storageData[STORAGE_KEYS.TRANSACTIONS]) ? storageData[STORAGE_KEYS.TRANSACTIONS].length : 0;
    const labelsCount = Array.isArray(storageData['wip_labels']) ? storageData['wip_labels'].length : 0;

    return {
      valid: true,
      storageData,
      metadata,
      stats: {
        totalKeys: keys.length,
        partsCount,
        posCount,
        inventoryCount,
        transactionsCount,
        labelsCount
      }
    };
  },

  importBackupData(storageData: Record<string, any>, mode: 'overwrite' | 'merge' = 'overwrite'): {
    success: boolean;
    keysRestored: number;
    message: string;
  } {
    if (typeof window === 'undefined' || !window.localStorage) {
      return { success: false, keysRestored: 0, message: 'Trình duyệt không hỗ trợ LocalStorage.' };
    }

    try {
      const priorityOrder = [
        STORAGE_KEYS.PARTS,
        STORAGE_KEYS.INVENTORY,
        STORAGE_KEYS.PRODUCTION_ORDERS,
        STORAGE_KEYS.BOM,
        STORAGE_KEYS.BOM_V2,
        STORAGE_KEYS.MODEL_BOM,
        STORAGE_KEYS.NORMS,
        STORAGE_KEYS.SHIFT_CONFIGS,
        STORAGE_KEYS.MACHINE_STATUSES,
        STORAGE_KEYS.PO_TARGET_DEADLINES,
        STORAGE_KEYS.PO_OVERFLOW_MODES,
        STORAGE_KEYS.LABEL_SETTINGS,
        STORAGE_KEYS.TRANSFORMATIONS,
        STORAGE_KEYS.LASER_NESTING,
        STORAGE_KEYS.GLAZING_PLANS,
        STORAGE_KEYS.GLAZING_PLAN_NORMS,
        STORAGE_KEYS.TRANSACTIONS,
        'wip_labels'
      ];

      const sortKeyPriority = (a: string, b: string) => {
        const idxA = priorityOrder.indexOf(a as any);
        const idxB = priorityOrder.indexOf(b as any);
        const pA = idxA === -1 ? 99 : idxA;
        const pB = idxB === -1 ? 99 : idxB;
        return pA - pB;
      };

      if (mode === 'overwrite') {
        const keysToRemove: string[] = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && (k.startsWith('wip_') || Object.values(STORAGE_KEYS).includes(k) || k === 'wip_labels')) {
            keysToRemove.push(k);
          }
        }
        keysToRemove.forEach(k => localStorage.removeItem(k));

        let restoredCount = 0;
        const sortedEntries = Object.entries(storageData).sort(([a], [b]) => sortKeyPriority(a, b));

        for (const [key, value] of sortedEntries) {
          if (key.startsWith('wip_') || Object.values(STORAGE_KEYS).includes(key) || key === 'wip_labels') {
            try {
              const strVal = typeof value === 'string' ? value : JSON.stringify(value);
              localStorage.setItem(key, strVal);
              restoredCount++;
            } catch (err: any) {
              // If quota exceeded on large log/history arrays, trim to recent items
              if (Array.isArray(value) && value.length > 500) {
                try {
                  const trimmed = value.slice(-2000);
                  localStorage.setItem(key, JSON.stringify(trimmed));
                  restoredCount++;
                } catch {
                  console.warn(`Could not save key ${key} due to storage limits.`);
                }
              } else {
                console.warn(`Could not save key ${key}:`, err);
              }
            }
          }
        }

        clearCache();
        return {
          success: true,
          keysRestored: restoredCount,
          message: `Đã khôi phục thành công ${restoredCount} danh mục dữ liệu (Ghi đè hoàn toàn).`
        };
      } else {
        // Merge mode
        let restoredCount = 0;
        const sortedEntries = Object.entries(storageData).sort(([a], [b]) => sortKeyPriority(a, b));

        sortedEntries.forEach(([key, incomingVal]) => {
          if (!key.startsWith('wip_') && !Object.values(STORAGE_KEYS).includes(key) && key !== 'wip_labels') {
            return;
          }

          const existingRaw = localStorage.getItem(key);
          if (!existingRaw) {
            try {
              const strVal = typeof incomingVal === 'string' ? incomingVal : JSON.stringify(incomingVal);
              localStorage.setItem(key, strVal);
              restoredCount++;
            } catch {}
            return;
          }

          try {
            const existingVal = JSON.parse(existingRaw);
            let incomingParsed = incomingVal;
            if (typeof incomingVal === 'string') {
              try { incomingParsed = JSON.parse(incomingVal); } catch {}
            }

            if (Array.isArray(existingVal) && Array.isArray(incomingParsed)) {
              if (key === STORAGE_KEYS.PARTS) {
                const map = new Map<string, any>();
                existingVal.forEach(p => p && p.id && map.set(p.id, p));
                incomingParsed.forEach(p => p && p.id && map.set(p.id, p));
                localStorage.setItem(key, JSON.stringify(Array.from(map.values())));
              } else if (key === STORAGE_KEYS.PRODUCTION_ORDERS) {
                const map = new Map<string, any>();
                existingVal.forEach(p => p && p.id && map.set(p.id, p));
                incomingParsed.forEach(p => p && p.id && map.set(p.id, p));
                localStorage.setItem(key, JSON.stringify(Array.from(map.values())));
              } else if (key === STORAGE_KEYS.INVENTORY) {
                const map = new Map<string, any>();
                existingVal.forEach(item => {
                  const k = `${item.partId}_${item.stageId}_${item.location || 'IN'}`;
                  map.set(k, item);
                });
                incomingParsed.forEach(item => {
                  const k = `${item.partId}_${item.stageId}_${item.location || 'IN'}`;
                  map.set(k, item);
                });
                localStorage.setItem(key, JSON.stringify(Array.from(map.values())));
              } else if (key === STORAGE_KEYS.TRANSACTIONS || key === 'wip_labels') {
                const map = new Map<string, any>();
                existingVal.forEach(item => item && item.id && map.set(item.id, item));
                incomingParsed.forEach(item => item && item.id && map.set(item.id, item));
                localStorage.setItem(key, JSON.stringify(Array.from(map.values())));
              } else if (key === STORAGE_KEYS.BOM) {
                const map = new Map<string, any>();
                existingVal.forEach(item => item && item.childPartId && map.set(item.childPartId, item));
                incomingParsed.forEach(item => item && item.childPartId && map.set(item.childPartId, item));
                localStorage.setItem(key, JSON.stringify(Array.from(map.values())));
              } else if (key === STORAGE_KEYS.BOM_V2) {
                const map = new Map<string, any>();
                existingVal.forEach(item => item && map.set(`${item.parentPartId}_${item.childPartId}`, item));
                incomingParsed.forEach(item => item && map.set(`${item.parentPartId}_${item.childPartId}`, item));
                localStorage.setItem(key, JSON.stringify(Array.from(map.values())));
              } else if (key === STORAGE_KEYS.MODEL_BOM) {
                const map = new Map<string, any>();
                existingVal.forEach(item => item && map.set(`${item.modelId}_${item.childPartId}`, item));
                incomingParsed.forEach(item => item && map.set(`${item.modelId}_${item.childPartId}`, item));
                localStorage.setItem(key, JSON.stringify(Array.from(map.values())));
              } else if (key === STORAGE_KEYS.NORMS) {
                const map = new Map<string, any>();
                existingVal.forEach(item => item && map.set(`${item.stageId}_${item.partId}_${item.stepOrder || 1}_${item.operationName || ''}_${item.machineName || ''}`, item));
                incomingParsed.forEach(item => item && map.set(`${item.stageId}_${item.partId}_${item.stepOrder || 1}_${item.operationName || ''}_${item.machineName || ''}`, item));
                localStorage.setItem(key, JSON.stringify(Array.from(map.values())));
              } else if (key === STORAGE_KEYS.MACHINE_STATUSES) {
                const map = new Map<string, any>();
                existingVal.forEach(item => item && map.set(item.id || `${item.stageId}::${item.machineKey}`, item));
                incomingParsed.forEach(item => item && map.set(item.id || `${item.stageId}::${item.machineKey}`, item));
                localStorage.setItem(key, JSON.stringify(Array.from(map.values())));
              } else {
                const combined = [...existingVal, ...incomingParsed];
                localStorage.setItem(key, JSON.stringify(combined));
              }
              restoredCount++;
            } else if (typeof existingVal === 'object' && typeof incomingParsed === 'object' && existingVal && incomingParsed) {
              const merged = { ...existingVal, ...incomingParsed };
              localStorage.setItem(key, JSON.stringify(merged));
              restoredCount++;
            } else {
              const strVal = typeof incomingVal === 'string' ? incomingVal : JSON.stringify(incomingVal);
              localStorage.setItem(key, strVal);
              restoredCount++;
            }
          } catch {
            try {
              const strVal = typeof incomingVal === 'string' ? incomingVal : JSON.stringify(incomingVal);
              localStorage.setItem(key, strVal);
              restoredCount++;
            } catch {}
          }
        });

        clearCache();
        return {
          success: true,
          keysRestored: restoredCount,
          message: `Đã hợp nhất thành công ${restoredCount} danh mục dữ liệu.`
        };
      }
    } catch (err: any) {
      return {
        success: false,
        keysRestored: 0,
        message: 'Lỗi khi nạp dữ liệu vào LocalStorage: ' + (err?.message || '')
      };
    }
  },

  async autoCleanupOldData(): Promise<{ labelsRemoved: number; posRemoved: number; txsRemoved: number }> {
    const now = Date.now();
    const labelCutoff = now - LABEL_RETENTION_MS; // 3 days
    const thirtyFiveDaysCutoff = now - 35 * 24 * 60 * 60 * 1000; // 35 days

    let labelsRemoved = 0;
    let posRemoved = 0;
    let txsRemoved = 0;

    // 1. Cleanup labels (keep only within 3 days)
    try {
      const rawLabels = localStorage.getItem('wip_labels');
      if (rawLabels) {
        const parsedLabels = JSON.parse(rawLabels);
        if (Array.isArray(parsedLabels)) {
          const validLabels = parsedLabels.filter((l: any) => l && l.timestamp && l.timestamp >= labelCutoff);
          labelsRemoved = parsedLabels.length - validLabels.length;
          if (labelsRemoved > 0) {
            localStorage.setItem('wip_labels', JSON.stringify(validLabels));
            cache['wip_labels'] = validLabels;
          }
        }
      }
    } catch {}

    // 2. Cleanup transactions / scan logs (purge raw wip_transactions from localStorage to maintain <50KB storage limit)
    try {
      localStorage.removeItem(STORAGE_KEYS.TRANSACTIONS);
      localStorage.removeItem('wip_transactions');
      if (cache[STORAGE_KEYS.TRANSACTIONS]) {
        const validTxs = cache[STORAGE_KEYS.TRANSACTIONS].filter((t: any) => t && t.timestamp && t.timestamp >= thirtyFiveDaysCutoff);
        txsRemoved = cache[STORAGE_KEYS.TRANSACTIONS].length - validTxs.length;
        cache[STORAGE_KEYS.TRANSACTIONS] = validTxs;
        this.rebuild35DaySummary(validTxs);
      }
    } catch {}

    // 3. Cleanup Production Orders (delete completed POs older than 35 days, preserve incomplete POs)
    try {
      const rawPos = localStorage.getItem(STORAGE_KEYS.PRODUCTION_ORDERS);
      if (rawPos) {
        const parsedPos: ProductionOrder[] = JSON.parse(rawPos);
        if (Array.isArray(parsedPos)) {
          const validPos = this.filterExpiredCompletedPOs(parsedPos);
          posRemoved = parsedPos.length - validPos.length;
          if (posRemoved > 0) {
            localStorage.setItem(STORAGE_KEYS.PRODUCTION_ORDERS, JSON.stringify(validPos));
            cache[STORAGE_KEYS.PRODUCTION_ORDERS] = validPos;
          }
        }
      }
    } catch {}

    // 4. Directly cleanup old data on Supabase database using 3-day label retention & 35-day transaction retention
    if (isSupabaseConfigured) {
      try {
        await Promise.allSettled([
          supabase.from('wip_transactions').delete().lt('timestamp', thirtyFiveDaysCutoff),
          supabase.from('qr_labels').delete().lt('timestamp', labelCutoff),
          supabase.from('production_orders')
            .delete()
            .eq('status', 'COMPLETED')
            .lt('completed_at', thirtyFiveDaysCutoff)
        ]);
      } catch (err: any) {
        console.warn('[Supabase] DB cleanup error:', err?.message || err);
      }
    }

    return { labelsRemoved, posRemoved, txsRemoved };
  },

  getSyncStatus() {
    return {
      connected: isSupabaseConfigured && !syncError,
      syncing: isSyncing,
      lastSynced: lastSyncTime,
      error: syncError
    };
  },

  onSyncChange(listener: (status: { connected: boolean; syncing: boolean; lastSynced: number | null; error: string | null }) => void): () => void {
    syncListeners.add(listener);
    // Call immediately with current status
    listener(this.getSyncStatus());
    return () => {
      syncListeners.delete(listener);
    };
  },

  async flushAllPending(): Promise<void> {
    await Promise.allSettled([
      flushPendingConfigSaves(),
      flushPendingTransactions(),
      flushPendingLabels(),
      flushPendingInventorySaves()
    ]);
  },

  hasLocalData(): boolean {
    try {
      const pos = localStorage.getItem(STORAGE_KEYS.PRODUCTION_ORDERS);
      const inv = localStorage.getItem(STORAGE_KEYS.INVENTORY);
      const parts = localStorage.getItem(STORAGE_KEYS.PARTS);
      if (pos && pos.trim() !== '[]' && pos.trim() !== '') return true;
      if (inv && inv.trim() !== '[]' && inv.trim() !== '') return true;
      if (parts && parts.trim() !== '[]' && parts.trim() !== '') return true;
      return false;
    } catch {
      return false;
    }
  },

  /**
   * Initializes data from Supabase online into memory cache
   * EVENT-DRIVEN / ZERO-POLLING:
   * - App mount / F5: Queries ONLY 1 row (data_reset_version).
   * - If version matches & LocalStorage has data: 0 cloud queries, renders from LocalStorage immediately.
   * - If version mismatch: clears LocalStorage, sets new version, PULLs clean data.
   * - If LocalStorage empty: PULLs clean data once.
   * - When force === true (User clicks "Làm mới / Đồng bộ"): PULLs all tables.
   */
  async init(force: boolean = false): Promise<boolean> {
    if (!isSupabaseConfigured) return false;
    const now = Date.now();
    if (!force && hasInitialRemoteSync && now - lastRemoteInitTime < REMOTE_INIT_COOLDOWN_MS) {
      return true;
    }
    lastRemoteInitTime = now;
    isSyncing = true;
    syncError = null;
    notifySyncChange();

    try {
      // 0. KIỂM TRA CỜ RESET HỆ THỐNG & ĐỒNG BỘ DANH SÁCH TÀI KHOẢN (1 TRUY VẤN NHẸ TRONG system_configs)
      let resetOccurred = false;
      const { data: startupCfgRows, error: resetErr } = await supabase
        .from('system_configs')
        .select('key, value')
        .in('key', [STORAGE_KEYS.DATA_RESET_VERSION, STORAGE_KEYS.USERS]);

      const resetRow = !resetErr && Array.isArray(startupCfgRows)
        ? startupCfgRows.find((r: any) => r.key === STORAGE_KEYS.DATA_RESET_VERSION)
        : null;
      const remoteUsersRow = !resetErr && Array.isArray(startupCfgRows)
        ? startupCfgRows.find((r: any) => r.key === STORAGE_KEYS.USERS)
        : null;

      if (!resetErr && resetRow && resetRow.value !== undefined && resetRow.value !== null) {
        let remoteResetVersion = typeof resetRow.value === 'string'
          ? resetRow.value
          : (typeof resetRow.value === 'object' && resetRow.value.version
              ? String(resetRow.value.version)
              : JSON.stringify(resetRow.value));
        remoteResetVersion = remoteResetVersion.replace(/^"|"$/g, '').trim();

        const localResetVersion = localStorage.getItem(STORAGE_KEYS.DATA_RESET_VERSION);

        if (!localResetVersion || localResetVersion !== remoteResetVersion) {
          console.warn(`[Supabase Reset Flag] Cờ reset thay đổi! Remote: "${remoteResetVersion}" !== Local: "${localResetVersion}". Tiến hành xóa sạch localStorage...`);
          resetOccurred = true;

          // Hủy bỏ mọi hàng đợi lưu pending để TUYỆT ĐỐI KHÔNG đẩy dữ liệu cũ lên Cloud
          pendingConfigSaves.clear();
          pendingTxs = [];
          pendingLabels = [];
          pendingInventorySaves.clear();
          if (configSaveTimer) { clearTimeout(configSaveTimer); configSaveTimer = null; }
          if (txSaveTimer) { clearTimeout(txSaveTimer); txSaveTimer = null; }
          if (labelSaveTimer) { clearTimeout(labelSaveTimer); labelSaveTimer = null; }
          if (inventorySaveTimer) { clearTimeout(inventorySaveTimer); inventorySaveTimer = null; }

          // Xóa sạch LocalStorage trên máy trạm
          localStorage.clear();
          clearCache();

          // Lưu lại cờ phiên bản reset mới
          localStorage.setItem(STORAGE_KEYS.DATA_RESET_VERSION, remoteResetVersion);
        }
      }

      // Đồng bộ danh sách tài khoản từ Supabase và đảm bảo đủ 8 tài khoản mặc định hệ thống
      if (!resetErr) {
        const remoteUsersRaw = remoteUsersRow?.value;
        const parsedRemoteUsers: UserAccount[] | null = Array.isArray(remoteUsersRaw)
          ? remoteUsersRaw
          : (typeof remoteUsersRaw === 'string' ? (() => { try { return JSON.parse(remoteUsersRaw); } catch { return null; } })() : null);
        if (parsedRemoteUsers && parsedRemoteUsers.length > 0) {
          const { users: mergedUsers, changed } = ensureDefaultSystemUsers(parsedRemoteUsers);
          cache[STORAGE_KEYS.USERS] = mergedUsers;
          try { localStorage.setItem(STORAGE_KEYS.USERS, JSON.stringify(mergedUsers)); } catch {}
          if (changed) persistUsersToSupabaseNow(mergedUsers);
        } else {
          const localOrDefaultUsers = this.getUsers();
          persistUsersToSupabaseNow(localOrDefaultUsers);
        }
      }

      // Chỉ PULL dữ liệu khi người dùng bấm nút Đồng bộ (force = true), có Reset Cloud hoặc máy chưa có dữ liệu LocalStorage
      const hasData = this.hasLocalData();
      const shouldPull = force || resetOccurred || !hasData;

      if (!shouldPull) {
        this.ensureLaserDualMachineNorms();
        isRemoteHydrated = true;
        lastSyncTime = Date.now();
        isSyncing = false;
        syncError = null;
        notifySyncChange();
        return true;
      }

      // Tải song song tối ưu băng thông Egress: chỉ đồng bộ wip_inventory, danh mục tăng dần và giao dịch PHÁT SINH HÔM NAY (+07:00)
      const todayStr = getLocalTodayDateStr();
      const todayBounds = getVNDateRangeBounds(todayStr, todayStr);
      const todayStartMs = todayBounds.startMs;
      const cutoff3d = Date.now() - LABEL_RETENTION_MS;

      const isIncrementalConfigFetch = Boolean(!resetOccurred && lastIncrementalConfigIso && hasData);
      const configFetchStartedAtIso = new Date(Date.now() - 60000).toISOString();

      // 1. Fetch system_configs (chỉ tải toàn bộ lần đầu; các lần bấm tiếp theo chỉ lấy mục có updated_at mới hơn)
      const fetchConfigs = isIncrementalConfigFetch
        ? supabase.from('system_configs').select('key, value').gte('updated_at', lastIncrementalConfigIso!)
        : supabase.from('system_configs').select('key, value');

      // 2. Fetch active production_orders theo trang (không dùng count (*) gây tốn log Supabase)
      const fetchPOs = (async () => {
        const poPageSize = 1000;
        const rows: any[] = [];
        let from = 0;
        while (true) {
          const { data, error } = await supabase
            .from('production_orders')
            .select('id, master_po_id, part_id, stage_id, target_quantity, produced_quantity, exported_quantity, status, created_at, completed_at, planned_start_time, lead_time, expected_completion_time, note, is_odd_po, excel_required_date')
            .order('created_at', { ascending: false })
            .range(from, from + poPageSize - 1);
          if (error || !data || data.length === 0) break;
          rows.push(...data);
          if (data.length < poPageSize) break;
          from += poPageSize;
        }
        return rows;
      })();

      // 3. Fetch wip_inventory theo trang (tồn kho hiện hành)
      const fetchInv = (async () => {
        try {
          const invPageSize = 1000;
          const rows: any[] = [];
          let from = 0;
          while (true) {
            const { data, error } = await supabase
              .from('wip_inventory')
              .select('part_id, original_part_id, stage_id, location, quantity, updated_at')
              .range(from, from + invPageSize - 1);
            if (error || !data || data.length === 0) break;
            rows.push(...data);
            if (data.length < invPageSize) break;
            from += invPageSize;
          }
          return rows;
        } catch (e) {
          console.error('[Supabase] Error fetching wip_inventory:', e);
          return [];
        }
      })();

      // 4. Fetch wip_transactions CHỈ TRONG NGÀY HÔM NAY (từ 00:00:00 +07:00) hoặc tăng dần từ lần đồng bộ trước
      const isIncrementalTxFetch = Boolean(!resetOccurred && todayTransactionsSynced && lastIncrementalTxSyncMs && lastIncrementalTxSyncMs >= todayStartMs);
      const txSinceMs = isIncrementalTxFetch
        ? Math.max(todayStartMs, lastIncrementalTxSyncMs! - 10000)
        : todayStartMs;
      const txSyncStartedAt = Date.now();

      const fetchTxs = (async () => {
        try {
          const txPageSize = 1000;
          const rows: any[] = [];
          let from = 0;
          while (true) {
            const { data, error } = await supabase
              .from('wip_transactions')
              .select('id, type, part_id, part_name, original_part_id, quantity, stage_id, location, timestamp, qr_data, source_stage_id, target_stage_id, po_id, plan_id, printed, defect_reason, defect_category, kpi_recorded')
              .gte('timestamp', txSinceMs)
              .order('timestamp', { ascending: false })
              .range(from, from + txPageSize - 1);
            if (error || !data || data.length === 0) break;
            rows.push(...data);
            if (data.length < txPageSize) break;
            from += txPageSize;
            if (from >= 25000) break;
          }
          return rows;
        } catch (e) {
          console.error('[Supabase] Error fetching wip_transactions:', e);
          return [];
        }
      })();

      // 5. Fetch glazing_plans
      const fetchGlazing = supabase
        .from('glazing_plans')
        .select('id, model_id, target_quantity, target_completion_time, planned_start_time, expected_completion_time, created_at, status, produced_quantities, note, excel_required_date')
        .order('created_at', { ascending: false });

      // 6. Fetch qr_labels (tăng dần nếu đã đồng bộ trong phiên, tối đa 3 ngày)
      const isIncrementalQrFetch = Boolean(!resetOccurred && lastIncrementalQrMs && lastIncrementalQrMs > cutoff3d);
      const qrSinceMs = isIncrementalQrFetch ? Math.max(cutoff3d, lastIncrementalQrMs! - 10000) : cutoff3d;
      const qrSyncStartedAt = Date.now();
      const fetchQr = supabase
        .from('qr_labels')
        .select('id, part_id, stage_id, quantity, timestamp, qr_data, metadata')
        .gte('timestamp', qrSinceMs)
        .order('timestamp', { ascending: false });

      const [configRes, poRows, invRows, txRows, gpRes, qrRes] = await Promise.all([
        fetchConfigs,
        fetchPOs,
        fetchInv,
        fetchTxs,
        fetchGlazing,
        fetchQr
      ]);

      if (configRes.error) {
        if (configRes.error.code === 'PGRST205' || configRes.error.message?.includes('not found') || configRes.error.message?.includes('does not exist')) {
          syncError = 'Chưa tìm thấy bảng dữ liệu trên Supabase. Vui lòng chạy mã lệnh trong file supabase_schema.sql trên Supabase SQL Editor.';
          isSyncing = false;
          notifySyncChange();
          return false;
        }
        throw configRes.error;
      }

      lastIncrementalConfigIso = configFetchStartedAtIso;

      if (configRes.data && configRes.data.length > 0) {
        configRes.data.forEach((row: any) => {
          if (row && row.key) {
            if (row.key === STORAGE_KEYS.USERS) {
              const rawUsers = Array.isArray(row.value)
                ? row.value
                : (typeof row.value === 'string' ? (() => { try { return JSON.parse(row.value); } catch { return null; } })() : null);
              const { users: mergedUsers, changed } = ensureDefaultSystemUsers(rawUsers);
              cache[STORAGE_KEYS.USERS] = mergedUsers;
              try { localStorage.setItem(STORAGE_KEYS.USERS, JSON.stringify(mergedUsers)); } catch {}
              if (changed) persistUsersToSupabaseNow(mergedUsers);
            } else {
              cache[row.key] = row.value;
              try {
                localStorage.setItem(row.key, typeof row.value === 'string' ? row.value : JSON.stringify(row.value));
              } catch {}
            }
          }
        });
      }
      // Chỉ khởi tạo 8 tài khoản mặc định nếu là lần kéo toàn bộ và Supabase chưa có wip_users
      if (!isIncrementalConfigFetch && !configRes.data?.some((r: any) => r.key === STORAGE_KEYS.USERS)) {
        const defaultUsers = this.getUsers();
        persistUsersToSupabaseNow(defaultUsers);
      }
      // Đồng bộ 1 lần định mức Laser cũ (1 máy) sang chạy song song 2 máy (Máy laser 1, Máy laser 2)
      this.ensureLaserDualMachineNorms();

      if (poRows && poRows.length > 0) {
        const remotePos: ProductionOrder[] = poRows.map((r: any) => ({
          id: r.id,
          masterPoId: r.master_po_id || undefined,
          partId: r.part_id,
          stageId: r.stage_id || undefined,
          targetQuantity: Number(r.target_quantity) || 0,
          producedQuantity: Number(r.produced_quantity) || 0,
          exportedQuantity: Number(r.exported_quantity) || 0,
          status: r.status,
          createdAt: Number(r.created_at) || Date.now(),
          completedAt: r.completed_at ? Number(r.completed_at) : undefined,
          plannedStartTime: r.planned_start_time ? Number(r.planned_start_time) : undefined,
          leadTime: r.lead_time ? Number(r.lead_time) : undefined,
          expectedCompletionTime: r.expected_completion_time ? Number(r.expected_completion_time) : undefined,
          note: r.note || undefined,
          isOddPO: Boolean(r.is_odd_po),
          excelRequiredDate: r.excel_required_date ? Number(r.excel_required_date) : undefined
        }));

        const validPos = this.filterExpiredCompletedPOs(remotePos);
        cache[STORAGE_KEYS.PRODUCTION_ORDERS] = validPos;
        try {
          localStorage.setItem(STORAGE_KEYS.PRODUCTION_ORDERS, JSON.stringify(validPos));
        } catch {}
      }

      if (invRows && invRows.length >= 0) {
        const inv: InventoryItem[] = invRows.map((r: any) => ({
          partId: r.part_id,
          originalPartId: r.original_part_id || undefined,
          stageId: r.stage_id,
          location: r.location,
          quantity: Number(r.quantity) || 0,
          lastUpdated: r.updated_at ? new Date(r.updated_at).getTime() : undefined
        }));
        cache[STORAGE_KEYS.INVENTORY] = inv;
        try {
          localStorage.setItem(STORAGE_KEYS.INVENTORY, JSON.stringify(inv));
        } catch {}
      }

      if (txRows && txRows.length >= 0) {
        const fetchedTxs: Transaction[] = txRows.map((r: any) => ({
          id: r.id,
          type: r.type,
          partId: r.part_id,
          partName: r.part_name || undefined,
          originalPartId: r.original_part_id || undefined,
          quantity: Number(r.quantity) || 0,
          stageId: r.stage_id,
          location: r.location || undefined,
          timestamp: Number(r.timestamp),
          qrData: r.qr_data || undefined,
          sourceStageId: r.source_stage_id || undefined,
          targetStageId: r.target_stage_id || undefined,
          poId: r.po_id || undefined,
          planId: r.plan_id || undefined,
          printed: Boolean(r.printed),
          defectReason: r.defect_reason || undefined,
          defectCategory: r.defect_category || undefined,
          kpiRecorded: Boolean(r.kpi_recorded)
        }));

        let finalTodayTxs = fetchedTxs;
        if (isIncrementalTxFetch) {
          const mergedMap = new Map<string, Transaction>();
          const prevTxs: Transaction[] = Array.isArray(cache[STORAGE_KEYS.TRANSACTIONS]) ? cache[STORAGE_KEYS.TRANSACTIONS] : [];
          prevTxs.forEach(t => {
            if (t && t.timestamp >= todayStartMs) {
              mergedMap.set(t.id, t);
            }
          });
          fetchedTxs.forEach(t => mergedMap.set(t.id, t));
          finalTodayTxs = Array.from(mergedMap.values()).sort((a, b) => b.timestamp - a.timestamp);
        }

        cache[STORAGE_KEYS.TRANSACTIONS] = finalTodayTxs;
        lastIncrementalTxSyncMs = txSyncStartedAt;
        todayTransactionsSynced = true;
        clearReportCache(undefined, false);
        try {
          localStorage.removeItem(STORAGE_KEYS.TRANSACTIONS);
          localStorage.removeItem('wip_transactions');
        } catch {}
        this.rebuild35DaySummary(finalTodayTxs);
      }

      if (!gpRes.error && gpRes.data) {
        const plans: import('./types').GlazingPlan[] = gpRes.data.map((r: any) => {
          const rawProduced = r.produced_quantities || {};
          let printedQuantities: Record<string, number> = {};
          if (r.printed_quantities && typeof r.printed_quantities === 'object') {
            printedQuantities = { ...r.printed_quantities };
          } else if (rawProduced.__printed && typeof rawProduced.__printed === 'object') {
            printedQuantities = { ...rawProduced.__printed };
          }

          const producedQuantities: Record<string, number> = {};
          Object.entries(rawProduced).forEach(([k, v]) => {
            if (k !== '__printed' && typeof v === 'number') {
              producedQuantities[k] = v;
            }
          });

          return {
            id: r.id,
            modelId: r.model_id,
            targetQuantity: Number(r.target_quantity) || 0,
            targetCompletionTime: Number(r.target_completion_time),
            plannedStartTime: r.planned_start_time ? Number(r.planned_start_time) : undefined,
            expectedCompletionTime: r.expected_completion_time ? Number(r.expected_completion_time) : undefined,
            createdAt: Number(r.created_at),
            status: r.status,
            producedQuantities,
            printedQuantities,
            note: r.note || undefined,
            excelRequiredDate: r.excel_required_date ? Number(r.excel_required_date) : undefined
          };
        });
        cache[STORAGE_KEYS.GLAZING_PLANS] = plans;
        try {
          localStorage.setItem(STORAGE_KEYS.GLAZING_PLANS, JSON.stringify(plans));
        } catch {}
      }

      if (!qrRes.error && qrRes.data) {
        // Collect printed flags from wip_transactions and local memory
        const printedIds = new Set<string>();
        if (txRows && txRows.length > 0) {
          txRows.forEach((r: any) => {
            if (r.printed) printedIds.add(r.id);
          });
        }
        const currentLabels = this.getLabels();
        currentLabels.forEach(l => {
          if (l.printed) printedIds.add(l.id);
        });

        const fetchedLabels: Transaction[] = qrRes.data.map((r: any) => {
          let item: Transaction;
          if (r.metadata && typeof r.metadata === 'object' && r.metadata.id) {
            item = { ...r.metadata };
          } else {
            item = {
              id: r.id,
              type: 'STAGE_OUT',
              partId: r.part_id || '',
              quantity: Number(r.quantity) || 0,
              stageId: r.stage_id || 'LASER',
              timestamp: Number(r.timestamp),
              qrData: r.qr_data || undefined
            };
          }
          if (r.metadata?.printed === true || printedIds.has(item.id)) {
            item.printed = true;
          }
          if (r.metadata?.scanned === true || Boolean(r.metadata?.scannedAt)) {
            item.scanned = true;
            if (r.metadata?.scannedAt) item.scannedAt = Number(r.metadata.scannedAt);
            if (r.metadata?.scannedByStage) item.scannedByStage = r.metadata.scannedByStage;
            if (r.metadata?.scannedTxId) item.scannedTxId = r.metadata.scannedTxId;
          }
          return item;
        });

        let finalLabels = fetchedLabels;
        if (isIncrementalQrFetch) {
          const lMap = new Map<string, Transaction>();
          currentLabels.forEach(l => {
            if (l && l.timestamp >= cutoff3d) lMap.set(l.id, l);
          });
          fetchedLabels.forEach(l => lMap.set(l.id, l));
          finalLabels = Array.from(lMap.values()).sort((a, b) => b.timestamp - a.timestamp);
        }
        lastIncrementalQrMs = qrSyncStartedAt;

        cache['wip_labels'] = finalLabels;
        try {
          localStorage.setItem('wip_labels', JSON.stringify(finalLabels));
        } catch {
          try {
            localStorage.setItem('wip_labels', JSON.stringify(finalLabels.slice(0, 300)));
          } catch {}
        }
      }

      // Cập nhật trạng thái hoàn thành PULL (Cloud là nguồn chân lý duy nhất)
      hasInitialRemoteSync = true;
      isRemoteHydrated = true;
      lastSyncTime = Date.now();
      isSyncing = false;
      syncError = null;
      notifySyncChange();
      return true;
    } catch (err: any) {
      isSyncing = false;
      syncError = err?.message || 'Lỗi kết nối Supabase';
      notifySyncChange();
      quietWarn('init', 'Init error:', err);
      return false;
    }
  },

  hydrateFromCloud(force: boolean = false): Promise<boolean> {
    return this.init(force);
  },

  async refreshFromSupabase(): Promise<boolean> {
    clearCache();
    return await this.init(true);
  },

  /**
   * Kéo dữ liệu mới nhất từ wip_inventory và wip_transactions (CHỈ TRONG NGÀY HÔM NAY +07:00) từ Supabase về cập nhật tồn kho chi tiết
   */
  async pullInventoryAndTransactionsFromSupabase(): Promise<{ inventoryCount: number; txCount: number }> {
    if (!isSupabaseConfigured) {
      throw new Error('Supabase chưa được cấu hình.');
    }

    isSyncing = true;
    notifySyncChange();

    try {
      const todayStr = getLocalTodayDateStr();
      const todayBounds = getVNDateRangeBounds(todayStr, todayStr);
      const todayStartMs = todayBounds.startMs;

      // 1. Fetch wip_inventory theo trang
      const rawInvRows: any[] = [];
      let invFrom = 0;
      while (true) {
        const { data, error } = await supabase
          .from('wip_inventory')
          .select('part_id, original_part_id, stage_id, location, quantity, updated_at')
          .range(invFrom, invFrom + 999);
        if (error) throw error;
        if (!data || data.length === 0) break;
        rawInvRows.push(...data);
        if (data.length < 1000) break;
        invFrom += 1000;
      }
      const inv: InventoryItem[] = rawInvRows.map((r: any) => ({
        partId: r.part_id,
        originalPartId: r.original_part_id || undefined,
        stageId: r.stage_id,
        location: r.location,
        quantity: Number(r.quantity) || 0,
        lastUpdated: r.updated_at ? new Date(r.updated_at).getTime() : undefined
      }));
      cache[STORAGE_KEYS.INVENTORY] = inv;
      try {
        localStorage.setItem(STORAGE_KEYS.INVENTORY, JSON.stringify(inv));
      } catch {}

      // 2. Fetch wip_transactions CHỈ TRONG NGÀY HÔM NAY (+07:00)
      const rawTxRows: any[] = [];
      let txFrom = 0;
      while (true) {
        const { data, error } = await supabase
          .from('wip_transactions')
          .select('id, type, part_id, part_name, original_part_id, quantity, stage_id, location, timestamp, qr_data, source_stage_id, target_stage_id, po_id, plan_id, printed, defect_reason, defect_category, kpi_recorded')
          .gte('timestamp', todayStartMs)
          .order('timestamp', { ascending: false })
          .range(txFrom, txFrom + 999);
        if (error) throw error;
        if (!data || data.length === 0) break;
        rawTxRows.push(...data);
        if (data.length < 1000) break;
        txFrom += 1000;
      }
      const txs: Transaction[] = rawTxRows.map((r: any) => ({
        id: r.id,
        type: r.type,
        partId: r.part_id,
        partName: r.part_name || undefined,
        originalPartId: r.original_part_id || undefined,
        quantity: Number(r.quantity) || 0,
        stageId: r.stage_id,
        location: r.location || undefined,
        timestamp: Number(r.timestamp),
        qrData: r.qr_data || undefined,
        sourceStageId: r.source_stage_id || undefined,
        targetStageId: r.target_stage_id || undefined,
        poId: r.po_id || undefined,
        planId: r.plan_id || undefined,
        printed: Boolean(r.printed),
        defectReason: r.defect_reason || undefined,
        defectCategory: r.defect_category || undefined,
        kpiRecorded: Boolean(r.kpi_recorded)
      }));
      cache[STORAGE_KEYS.TRANSACTIONS] = txs;
      lastIncrementalTxSyncMs = Date.now();
      todayTransactionsSynced = true;
      clearReportCache(undefined, false);
      try {
        localStorage.removeItem(STORAGE_KEYS.TRANSACTIONS);
        localStorage.removeItem('wip_transactions');
      } catch {}
      this.rebuild35DaySummary(txs);

      lastSyncTime = Date.now();
      isRemoteHydrated = true;
      isSyncing = false;
      syncError = null;
      notifySyncChange();

      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('wip_data_updated'));
      }

      return { inventoryCount: inv.length, txCount: txs.length };
    } catch (err: any) {
      isSyncing = false;
      syncError = err?.message || 'Lỗi khi kéo dữ liệu tồn kho';
      notifySyncChange();
      throw err;
    }
  },

  /**
   * Upload all local cache data to Supabase (Batch Upsert in chunks)
   */
  async syncLocalToSupabase(): Promise<{ success: boolean; message: string; details?: any }> {
    if (!isSupabaseConfigured) {
      return { success: false, message: 'Chưa cấu hình SUPABASE_URL hoặc SUPABASE_ANON_KEY' };
    }

    isRemoteHydrated = true;
    isSyncing = true;
    notifySyncChange();

    try {
      // 1. Sync system_configs
      const configKeys = [
        STORAGE_KEYS.PARTS,
        STORAGE_KEYS.BOM,
        STORAGE_KEYS.BOM_V2,
        STORAGE_KEYS.MODEL_BOM,
        STORAGE_KEYS.NORMS,
        STORAGE_KEYS.LASER_NESTING,
        STORAGE_KEYS.SHIFT_CONFIGS,
        STORAGE_KEYS.MACHINE_STATUSES,
        STORAGE_KEYS.PO_TARGET_DEADLINES,
        STORAGE_KEYS.PO_OVERFLOW_MODES,
        STORAGE_KEYS.LABEL_SETTINGS,
        STORAGE_KEYS.TRANSFORMATIONS,
        STORAGE_KEYS.GLAZING_CONFIGS,
        STORAGE_KEYS.GLAZING_OUT_CONFIGS,
        STORAGE_KEYS.QUICK_PRINT_PARTS,
        STORAGE_KEYS.GLAZING_PLAN_NORMS,
        STORAGE_KEYS.STAGE_PLANNED_WORKERS,
        STORAGE_KEYS.BENDING_WELDING_HSQD,
        STORAGE_KEYS.LASER_HSQD,
        STORAGE_KEYS.GLAZING_STAGE_HSQD,
        STORAGE_KEYS.PAINTING_HSQD,
        STORAGE_KEYS.PEOPLE_PER_DAY,
        STORAGE_KEYS.MANDAYS_PER_DAY,
        STORAGE_KEYS.EXPORT_WEEK_NAME,
        STORAGE_KEYS.HOURLY_PEOPLE_LASER,
        STORAGE_KEYS.HOURLY_PEOPLE_PAINTING,
        STORAGE_KEYS.HOURLY_PEOPLE_GLAZING,
        STORAGE_KEYS.HOURLY_PEOPLE_BENDING,
        STORAGE_KEYS.HOURLY_PEOPLE_WELDING,
        STORAGE_KEYS.USERS,
      ];

      const configRows: { key: string; value: any }[] = [];
      configKeys.forEach(k => {
        const val = cache[k] !== undefined ? cache[k] : (() => {
          const raw = localStorage.getItem(k);
          if (!raw) return null;
          try { return JSON.parse(raw); } catch { return raw; }
        })();
        if (val !== null && val !== undefined) {
          configRows.push({ key: k, value: val });
        }
      });

      if (configRows.length > 0) {
        const { error: cfgErr } = await supabase.from('system_configs').upsert(configRows, { onConflict: 'key' });
        if (cfgErr) throw cfgErr;
      }

      // 2. Sync Production Orders in batch chunks
      const pos = this.getProductionOrders();
      if (pos.length > 0) {
        await persistProductionOrdersToSupabase(pos);
      }

      // 3. Sync Inventory
      const inventory = this.getInventory();
      if (inventory.length > 0) {
        await persistInventoryToSupabase(inventory);
      }

      // 4. Sync Transactions (last 35 days)
      const txs = this.getTransactions();
      if (txs.length > 0) {
        await persistTransactionsToSupabase(txs);
      }

      // 5. Sync Glazing Plans
      const plans = this.getGlazingPlans();
      if (plans.length > 0) {
        await persistGlazingPlansToSupabase(plans);
      }

      // 6. Sync QR Labels
      const labels = this.getLabels();
      if (labels.length > 0) {
        await persistLabelsToSupabase(labels);
      }

      lastSyncTime = Date.now();
      isSyncing = false;
      syncError = null;
      notifySyncChange();

      return {
        success: true,
        message: `Đã đồng bộ thành công lên Supabase: ${pos.length} lệnh sản xuất, ${inventory.length} mục tồn kho, ${txs.length} giao dịch, ${plans.length} kế hoạch dán kính, ${configRows.length} cấu hình hệ thống.`
      };
    } catch (err: any) {
      isSyncing = false;
      syncError = err?.message || 'Lỗi khi đẩy dữ liệu lên Supabase';
      notifySyncChange();
      return {
        success: false,
        message: `Không thể đồng bộ lên Supabase: ${err?.message || err}`,
        details: err
      };
    }
  },

  initGlobalSync() {
    // Realtime giữa các trạm đã được tắt theo yêu cầu.
    // Dữ liệu chỉ đồng bộ khi người dùng bấm nút "Đồng bộ dữ liệu máy chủ".
  },

  mergeIncomingOrders(incoming: ProductionOrder[]) {
    if (!incoming || incoming.length === 0) return;
    const current = this.getProductionOrders();
    const currentMap = new Map<string, ProductionOrder>(current.map(p => [p.id, p]));
    let hasChanges = false;

    for (const inc of incoming) {
      const existing = currentMap.get(inc.id);
      if (!existing) {
        currentMap.set(inc.id, inc);
        hasChanges = true;
      } else if (
        existing.producedQuantity !== inc.producedQuantity ||
        existing.exportedQuantity !== inc.exportedQuantity ||
        existing.status !== inc.status ||
        existing.targetQuantity !== inc.targetQuantity
      ) {
        currentMap.set(inc.id, { ...existing, ...inc });
        hasChanges = true;
      }
    }

    if (hasChanges) {
      const merged = Array.from(currentMap.values());
      this.saveProductionOrders(merged);
    }
  },

  removeLocalPO(poId: string) {
    const current = this.getProductionOrders();
    const filtered = current.filter(p => p.id !== poId && p.masterPoId !== poId);
    if (filtered.length !== current.length) {
      this.saveProductionOrders(filtered);
    }
  },

  clearCache() {
    clearCache();
  },

  async resetAllData() {
    const existingUsers = this.getUsers();
    const currentUser = this.getCurrentUser();
    clearCache();
    const newVersion = `reset_${Date.now()}`;
    if (typeof window !== 'undefined' && window.localStorage) {
      localStorage.clear();
      localStorage.setItem(STORAGE_KEYS.DATA_RESET_VERSION, newVersion);
      const { users: preservedUsers } = ensureDefaultSystemUsers(existingUsers);
      localStorage.setItem(STORAGE_KEYS.USERS, JSON.stringify(preservedUsers));
      cache[STORAGE_KEYS.USERS] = preservedUsers;
      if (currentUser) {
        this.setCurrentUser(currentUser, true);
      }
    }

    if (isSupabaseConfigured) {
      try {
        const preservedUsers = cache[STORAGE_KEYS.USERS] || DEFAULT_SYSTEM_USERS;
        await Promise.allSettled([
          supabase.from('system_configs').upsert([
            {
              key: 'data_reset_version',
              value: newVersion,
              updated_at: new Date().toISOString()
            },
            {
              key: STORAGE_KEYS.USERS,
              value: preservedUsers,
              updated_at: new Date().toISOString()
            }
          ], { onConflict: 'key' }),
          supabase.from('production_orders').delete().neq('id', ''),
          supabase.from('wip_inventory').delete().neq('id', ''),
          supabase.from('wip_transactions').delete().neq('id', ''),
          supabase.from('glazing_plans').delete().neq('id', ''),
          supabase.from('qr_labels').delete().neq('id', '')
        ]);
      } catch (e) {
        console.warn('[Supabase] resetAllData error:', e);
      }
    }
  },
};

