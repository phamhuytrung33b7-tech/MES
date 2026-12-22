import * as XLSX from 'xlsx-js-style';
import { format, addDays, isSameDay, startOfDay, endOfDay } from 'date-fns';
import { ProductionOrder, Part, InventoryItem, ModelBOMDefinition, BOMDefinitionV2, StageId, GlazingPlan, GlazingPlanNorm, ProductivityNorm } from './types';
import { storageService, calculateStageStepDuration, formatHoursMinutes, normalizeMachineKey, normalizeMachineDisplay } from './storage';

export interface ExportPlanOptions {
  reportDateStr?: string; // YYYY-MM-DD
  selectedStages?: StageId[];
  glazingPlans?: GlazingPlan[];
  glazingPlanNorms?: GlazingPlanNorm[];
}

interface ModelStagePart {
  partId: string;
  partName: string;
  norm: number;
}

interface CellPlanMeta {
  isCoveredFull?: boolean;
  isPartialDeducted?: boolean;
  isCapacityRollover?: boolean;
  isCapacityOverload?: boolean;
  isBrokenMachine?: boolean;
  displayVal?: string;
  originalQty?: number;
  usedInv?: number;
  remainingNeeded?: number;
  isPastDate?: boolean;
  isTodayDate?: boolean;
}

export const exportDetailedProductionPlan = (
  orders: ProductionOrder[],
  parts: Part[],
  inventory: InventoryItem[],
  modelBom: ModelBOMDefinition[],
  bomV2: BOMDefinitionV2[],
  options: ExportPlanOptions = {}
) => {
  const reportDateStr = options.reportDateStr || format(new Date(), 'yyyy-MM-dd');
  const [rY, rM, rD] = reportDateStr.split('-').map(Number);
  const baseDate = new Date(rY, rM - 1, rD, 0, 0, 0, 0);

  // Time window: 3 days prior to reportDate and 30 days after (approx 1 month)
  const startDate = startOfDay(addDays(baseDate, -3));
  const endDate = endOfDay(addDays(baseDate, 30));
  const startMs = startDate.getTime();
  const endMs = endDate.getTime();

  const dayDates: Date[] = [];
  let curr = new Date(startDate);
  while (curr <= endDate) {
    dayDates.push(new Date(curr));
    curr = addDays(curr, 1);
  }

  const wb = XLSX.utils.book_new();

  const stagesToExport: { id: StageId; sheetName: string; titleName: string }[] = [
    { id: 'LASER', sheetName: 'KHSX Laser', titleName: 'KẾ HOẠCH SẢN XUẤT NHÓM LASER' },
    { id: 'BENDING', sheetName: 'KHSX Chấn Dập', titleName: 'KẾ HOẠCH SẢN XUẤT NHÓM CHẤN DẬP' },
    { id: 'WELDING', sheetName: 'KHSX Hàn', titleName: 'KẾ HOẠCH SẢN XUẤT NHÓM HÀN' },
    { id: 'PAINTING', sheetName: 'KHSX Sơn', titleName: 'KẾ HOẠCH SẢN XUẤT NHÓM SƠN' },
    { id: 'GLAZING', sheetName: 'KHSX Dán Kính', titleName: 'KẾ HOẠCH SẢN XUẤT NHÓM DÁN KÍNH' },
  ];

  const filteredStages = options.selectedStages && options.selectedStages.length > 0
    ? stagesToExport.filter(s => options.selectedStages?.includes(s.id))
    : stagesToExport;

  const borderStyle = {
    top: { style: 'thin', color: { rgb: '000000' } },
    bottom: { style: 'thin', color: { rgb: '000000' } },
    left: { style: 'thin', color: { rgb: '000000' } },
    right: { style: 'thin', color: { rgb: '000000' } }
  };

  const partsMap = new Map(parts.map(p => [p.id.trim().toUpperCase(), p]));
  const findPart = (id: string) => partsMap.get(id.trim().toUpperCase());

  // Helper to extract stage parts for a model
  const getStagePartsForModel = (modelId: string, stageId: StageId): ModelStagePart[] => {
    const requiredParts = new Map<string, { qty: number; minLevel: number }>();
    
    const traverse = (currentId: string, currentQty: number, level: number) => {
      if (level > 20) return;
      if (level > 0) {
        const existing = requiredParts.get(currentId);
        if (!existing) {
          requiredParts.set(currentId, { qty: currentQty, minLevel: level });
        } else {
          requiredParts.set(currentId, { qty: existing.qty + currentQty, minLevel: Math.min(existing.minLevel, level) });
        }
      }
      const v1 = modelBom.filter(b => b.modelId === currentId);
      for (const ing of v1) {
        traverse(ing.partId, currentQty * ing.quantity, level + 1);
      }
      const v2 = bomV2.filter(b => b.resultPartId === currentId && (!b.applicableModel || b.applicableModel === modelId));
      for (const ing of v2) {
        traverse(ing.ingredientPartId, currentQty * ing.quantity, level + 1);
      }
    };

    traverse(modelId, 1, 0);

    const partsList: ModelStagePart[] = [];
    const seenPartIds = new Set<string>();

    requiredParts.forEach((info, partId) => {
      const part = findPart(partId);
      const hasIngredients = bomV2.some(b => b.resultPartId === partId && (!b.applicableModel || b.applicableModel === modelId));
      
      let isForStage = false;
      if (stageId === 'LASER') {
        if (!hasIngredients && !part?.skipLaser) isForStage = true;
      } else if (stageId === 'BENDING') {
        if (!hasIngredients && !part?.skipBending) isForStage = true;
      } else if (stageId === 'WELDING') {
        if ((hasIngredients || info.minLevel <= 1) && !part?.skipWelding) isForStage = true;
      } else if (stageId === 'PAINTING') {
        if ((info.minLevel <= 1 || part?.hasPaintingPO) && !part?.skipPainting) isForStage = true;
      } else if (stageId === 'GLAZING') {
        if (info.minLevel <= 1) isForStage = true;
      }

      if (isForStage && !seenPartIds.has(partId)) {
        seenPartIds.add(partId);
        partsList.push({
          partId,
          partName: part?.name || partId,
          norm: info.qty
        });
      }
    });

    // Supplement from sub-POs if model has POs with sub-orders for this stage
    const masterPosForModel = orders.filter(o => !o.masterPoId && o.partId === modelId);
    masterPosForModel.forEach(master => {
      const subOrders = orders.filter(so => so.masterPoId === master.id && so.stageId === stageId);
      subOrders.forEach(sub => {
        if (!seenPartIds.has(sub.partId)) {
          seenPartIds.add(sub.partId);
          const computedNorm = master.targetQuantity > 0 ? Math.round((sub.targetQuantity / master.targetQuantity) * 100) / 100 : 1;
          partsList.push({
            partId: sub.partId,
            partName: findPart(sub.partId)?.name || sub.partId,
            norm: computedNorm || 1
          });
        }
      });
    });

    return partsList;
  };

  const getPoDateStr = (po: ProductionOrder): string => {
    const ts = po.expectedCompletionTime || po.plannedStartTime || po.completedAt || po.createdAt;
    return format(new Date(ts), 'yyyy-MM-dd');
  };

  // 1. Tải hệ số quy đổi (HSQĐ) cho từng công đoạn
  // Sheet Cắt Laser: lấy từ tab HSQĐ Laser
  const laserHSQD = storageService.getLaserHSQD();
  const laserHSQDMap = new Map<string, number>();
  laserHSQD.forEach(n => {
    if (n.hsqd > 0) {
      if (n.partId) laserHSQDMap.set(n.partId.trim().toUpperCase(), n.hsqd);
      if (n.partName) laserHSQDMap.set(n.partName.trim().toUpperCase(), n.hsqd);
    }
  });

  // Sheet Chấn/Dập và Hàn: lấy từ tab HSQĐ Chấn/Hàn
  const bwHSQD = storageService.getBendingWeldingHSQD();
  const bwHSQDMap = new Map<string, number>();
  bwHSQD.forEach(n => {
    if (n.hsqd > 0) {
      if (n.partId) bwHSQDMap.set(n.partId.trim().toUpperCase(), n.hsqd);
      if (n.partName) bwHSQDMap.set(n.partName.trim().toUpperCase(), n.hsqd);
    }
  });

  // Helper chuẩn hóa mã và tên linh kiện để so khớp chính xác
  const normKey = (s: string): string => {
    if (!s) return '';
    return s.normalize('NFC').toUpperCase().replace(/[\s\-_]+/g, ' ').trim();
  };
  const cleanKey = (s: string): string => {
    if (!s) return '';
    return s
      .normalize('NFC')
      .toUpperCase()
      .replace(/^PNT-OUT-/i, '')
      .replace(/^PAINT-OUT-/i, '')
      .replace(/\s*-\s*(SƠN|SON|S|BD|CT|H|CD|GLZ|OUT|IN)$/i, '')
      .replace(/\s*\((BD|CT|H|CD|SƠN|SON|S)\)$/i, '')
      .replace(/[\s\-_]+/g, ' ')
      .trim();
  };

  // Sheet Sơn: lấy CHÍNH XÁC từ tab định mức năng suất "HSQĐ SƠN" (storageService.getPaintingHSQD() - Ảnh 3)
  const paintingHSQD = storageService.getPaintingHSQD();
  const paintingHSQDMap = new Map<string, number>();
  paintingHSQD.forEach(item => {
    if (item && item.hsqd > 0) {
      const val = item.hsqd;
      if (item.partId) {
        const rawId = item.partId.trim().toUpperCase();
        paintingHSQDMap.set(rawId, val);
        const nk = normKey(item.partId);
        if (nk) paintingHSQDMap.set(nk, val);
        const ck = cleanKey(item.partId);
        if (ck) paintingHSQDMap.set(ck, val);

        const pt = parts.find(p => p.id.toUpperCase() === rawId || normKey(p.id) === nk);
        if (pt && pt.name) {
          paintingHSQDMap.set(pt.name.trim().toUpperCase(), val);
          paintingHSQDMap.set(normKey(pt.name), val);
          paintingHSQDMap.set(cleanKey(pt.name), val);
        }
      }
      if (item.partName) {
        const rawName = item.partName.trim().toUpperCase();
        paintingHSQDMap.set(rawName, val);
        const nk = normKey(item.partName);
        if (nk) paintingHSQDMap.set(nk, val);
        const ck = cleanKey(item.partName);
        if (ck) paintingHSQDMap.set(ck, val);

        const pt = parts.find(p => p.name && (p.name.toUpperCase() === rawName || normKey(p.name) === nk));
        if (pt) {
          paintingHSQDMap.set(pt.id.trim().toUpperCase(), val);
          paintingHSQDMap.set(normKey(pt.id), val);
          paintingHSQDMap.set(cleanKey(pt.id), val);
        }
      }
    }
  });

  // Sheet Dán Kính: lấy từ tab định mức chữ "HSQĐ dán kính 2" (storageService.getGlazingStageHSQD())
  const glazingStageHSQD = storageService.getGlazingStageHSQD();
  const glazingStageHSQDMap = new Map<string, number>();
  glazingStageHSQD.forEach(n => {
    if (n.hsqd > 0) {
      if (n.partId) glazingStageHSQDMap.set(n.partId.trim().toUpperCase(), n.hsqd);
      if (n.partName) glazingStageHSQDMap.set(n.partName.trim().toUpperCase(), n.hsqd);
    }
  });

  // Dự phòng thêm nếu có định mức dán kính cũ
  const glazingNorms = storageService.getNorms().filter(n => n.stageId === 'GLAZING');
  const glazingNormsMap = new Map<string, number>();
  glazingNorms.forEach(n => {
    if (n.partId && n.secondsPerUnit > 0) {
      glazingNormsMap.set(n.partId.trim().toUpperCase(), n.secondsPerUnit);
    }
  });

  // Dự phòng DCLR
  const dclrNorms = storageService.getNorms().filter(n => n.stageId === 'DCLR');
  const dclrNormsMap = new Map<string, number>();
  dclrNorms.forEach(n => {
    if (n.partId && n.secondsPerUnit > 0) {
      dclrNormsMap.set(n.partId.trim().toUpperCase(), n.secondsPerUnit);
    }
  });

  const getStageHSQD = (partId: string, partName: string, stageId: StageId, modelId?: string): number => {
    const pId = (partId || '').trim().toUpperCase();
    const pName = (partName || '').trim().toUpperCase();

    if (stageId === 'LASER') {
      if (laserHSQDMap.has(pId)) return laserHSQDMap.get(pId)!;
      if (laserHSQDMap.has(pName)) return laserHSQDMap.get(pName)!;
      const pt = parts.find(p => p.id.toUpperCase() === pId || p.name.toUpperCase() === pName);
      if (pt) {
        if (laserHSQDMap.has(pt.id.toUpperCase())) return laserHSQDMap.get(pt.id.toUpperCase())!;
        if (laserHSQDMap.has(pt.name.toUpperCase())) return laserHSQDMap.get(pt.name.toUpperCase())!;
      }
      return 1;
    }

    if (stageId === 'BENDING' || stageId === 'WELDING') {
      if (bwHSQDMap.has(pId)) return bwHSQDMap.get(pId)!;
      if (bwHSQDMap.has(pName)) return bwHSQDMap.get(pName)!;
      const pt = parts.find(p => p.id.toUpperCase() === pId || p.name.toUpperCase() === pName);
      if (pt) {
        if (bwHSQDMap.has(pt.id.toUpperCase())) return bwHSQDMap.get(pt.id.toUpperCase())!;
        if (bwHSQDMap.has(pt.name.toUpperCase())) return bwHSQDMap.get(pt.name.toUpperCase())!;
      }
      return 1;
    }

    if (stageId === 'GLAZING') {
      // 1. Ưu tiên tra cứu từ tab "HSQĐ Dán Kính 2" (storageService.getGlazingStageHSQD())
      if (glazingStageHSQDMap.has(pId)) return glazingStageHSQDMap.get(pId)!;
      if (glazingStageHSQDMap.has(pName)) return glazingStageHSQDMap.get(pName)!;

      const cleanId = pId.replace(/^GLZ-OUT-/i, '').replace(/\s*-\s*DÁN KÍNH$/i, '').trim().toUpperCase();
      if (cleanId && glazingStageHSQDMap.has(cleanId)) return glazingStageHSQDMap.get(cleanId)!;

      const pt = parts.find(p => p.id.toUpperCase() === pId || p.name.toUpperCase() === pName || (cleanId && (p.id.toUpperCase() === cleanId || p.name.toUpperCase() === cleanId)));
      if (pt) {
        if (glazingStageHSQDMap.has(pt.id.toUpperCase())) return glazingStageHSQDMap.get(pt.id.toUpperCase())!;
        if (glazingStageHSQDMap.has(pt.name.toUpperCase())) return glazingStageHSQDMap.get(pt.name.toUpperCase())!;
      }

      for (const item of glazingStageHSQD) {
        if (item.partId && item.hsqd > 0) {
          if (item.partId.toUpperCase().trim() === pId || (cleanId && item.partId.toUpperCase().trim() === cleanId)) {
            return item.hsqd;
          }
          if (item.partName && (item.partName.toUpperCase().trim() === pName || item.partName.toUpperCase().trim() === cleanId)) {
            return item.hsqd;
          }
        }
      }

      if (modelId) {
        const mId = modelId.trim().toUpperCase();
        if (glazingStageHSQDMap.has(mId)) return glazingStageHSQDMap.get(mId)!;
        const mPart = parts.find(p => p.id.toUpperCase() === mId || p.name.toUpperCase() === mId);
        if (mPart) {
          if (glazingStageHSQDMap.has(mPart.id.toUpperCase())) return glazingStageHSQDMap.get(mPart.id.toUpperCase())!;
          if (glazingStageHSQDMap.has(mPart.name.toUpperCase())) return glazingStageHSQDMap.get(mPart.name.toUpperCase())!;
        }
      }

      // Dự phòng nếu có trong glazingNorms (tab Dán Kính cũ)
      if (glazingNormsMap.has(pId)) return glazingNormsMap.get(pId)!;
      if (glazingNormsMap.has(pName)) return glazingNormsMap.get(pName)!;
      if (cleanId && glazingNormsMap.has(cleanId)) return glazingNormsMap.get(cleanId)!;
      if (pt) {
        if (glazingNormsMap.has(pt.id.toUpperCase())) return glazingNormsMap.get(pt.id.toUpperCase())!;
        if (glazingNormsMap.has(pt.name.toUpperCase())) return glazingNormsMap.get(pt.name.toUpperCase())!;
      }

      // Dự phòng nếu có trong dclrNorms
      if (dclrNormsMap.has(pId)) return dclrNormsMap.get(pId)!;
      if (dclrNormsMap.has(pName)) return dclrNormsMap.get(pName)!;
      if (cleanId && dclrNormsMap.has(cleanId)) return dclrNormsMap.get(cleanId)!;
      if (pt) {
        if (dclrNormsMap.has(pt.id.toUpperCase())) return dclrNormsMap.get(pt.id.toUpperCase())!;
        if (dclrNormsMap.has(pt.name.toUpperCase())) return dclrNormsMap.get(pt.name.toUpperCase())!;
      }

      return 1;
    }

    // PAINTING: Lấy HSQĐ CHÍNH XÁC từ chức năng định mức năng suất tab "HSQĐ SƠN" (storageService.getPaintingHSQD() - Ảnh 3)
    if (stageId === 'PAINTING') {
      // 1. Tra cứu trực tiếp theo partId
      if (pId && paintingHSQDMap.has(pId)) return paintingHSQDMap.get(pId)!;
      const nkPid = normKey(pId);
      if (nkPid && paintingHSQDMap.has(nkPid)) return paintingHSQDMap.get(nkPid)!;
      const ckPid = cleanKey(pId);
      if (ckPid && paintingHSQDMap.has(ckPid)) return paintingHSQDMap.get(ckPid)!;

      // 2. Tra cứu trực tiếp theo partName
      if (pName && paintingHSQDMap.has(pName)) return paintingHSQDMap.get(pName)!;
      const nkPname = normKey(pName);
      if (nkPname && paintingHSQDMap.has(nkPname)) return paintingHSQDMap.get(nkPname)!;
      const ckPname = cleanKey(pName);
      if (ckPname && paintingHSQDMap.has(ckPname)) return paintingHSQDMap.get(ckPname)!;

      // 3. Tra chéo qua danh mục parts
      const pt = parts.find(p => 
        p.id.toUpperCase() === pId || 
        (p.name && p.name.toUpperCase() === pName) ||
        (ckPid && (cleanKey(p.id) === ckPid || (p.name && cleanKey(p.name) === ckPid))) ||
        (ckPname && (cleanKey(p.id) === ckPname || (p.name && cleanKey(p.name) === ckPname)))
      );
      if (pt) {
        if (paintingHSQDMap.has(pt.id.toUpperCase())) return paintingHSQDMap.get(pt.id.toUpperCase())!;
        if (paintingHSQDMap.has(normKey(pt.id))) return paintingHSQDMap.get(normKey(pt.id))!;
        if (paintingHSQDMap.has(cleanKey(pt.id))) return paintingHSQDMap.get(cleanKey(pt.id))!;
        if (pt.name) {
          if (paintingHSQDMap.has(pt.name.toUpperCase())) return paintingHSQDMap.get(pt.name.toUpperCase())!;
          if (paintingHSQDMap.has(normKey(pt.name))) return paintingHSQDMap.get(normKey(pt.name))!;
          if (paintingHSQDMap.has(cleanKey(pt.name))) return paintingHSQDMap.get(cleanKey(pt.name))!;
        }
      }

      // 4. Duyệt mảng gốc của paintingHSQD để so khớp mềm
      for (const item of paintingHSQD) {
        if (item.hsqd > 0) {
          const itemId = (item.partId || '').trim().toUpperCase();
          const itemName = (item.partName || '').trim().toUpperCase();
          if (itemId && (itemId === pId || cleanKey(itemId) === ckPid || itemId === pName || cleanKey(itemId) === ckPname)) {
            return item.hsqd;
          }
          if (itemName && (itemName === pName || cleanKey(itemName) === ckPname || itemName === pId || cleanKey(itemName) === ckPid)) {
            return item.hsqd;
          }
        }
      }

      // 5. Nếu là Model thành phẩm
      if (modelId) {
        const mId = modelId.trim().toUpperCase();
        if (paintingHSQDMap.has(mId)) return paintingHSQDMap.get(mId)!;
        const nkMid = normKey(mId);
        if (nkMid && paintingHSQDMap.has(nkMid)) return paintingHSQDMap.get(nkMid)!;
        const mPart = parts.find(p => p.id.toUpperCase() === mId || (p.name && p.name.toUpperCase() === mId));
        if (mPart) {
          if (paintingHSQDMap.has(mPart.id.toUpperCase())) return paintingHSQDMap.get(mPart.id.toUpperCase())!;
          if (mPart.name && paintingHSQDMap.has(mPart.name.toUpperCase())) return paintingHSQDMap.get(mPart.name.toUpperCase())!;
        }
      }

      // 6. Dự phòng DCLR (nếu có cài đặt ở DCLR)
      if (dclrNormsMap.has(pId)) return dclrNormsMap.get(pId)!;
      if (dclrNormsMap.has(pName)) return dclrNormsMap.get(pName)!;
      if (ckPid && dclrNormsMap.has(ckPid)) return dclrNormsMap.get(ckPid)!;

      return 1;
    }

    return 1;
  };

  // Tải cấu hình ca làm việc, định mức bước máy & trạng thái máy hư
  const allShiftConfigs = storageService.getShiftConfigs();
  const allMachineNorms = storageService.getNorms();
  const allMachineStatuses = storageService.getMachineStatuses();

  const normalizeStepLookup = (s: any): string => {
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

  const findNormStepsForExport = (partId: string, partName: string, stageId: StageId): ProductivityNorm[] => {
    const sortSteps = (list: ProductivityNorm[]) => [...list].sort((a, b) => (a.stepOrder ?? 0) - (b.stepOrder ?? 0));
    let matches = allMachineNorms.filter(n => n.stageId === stageId && n.partId === partId);
    if (matches.length > 0) return sortSteps(matches);
    const upperId = (partId || '').trim().toUpperCase();
    matches = allMachineNorms.filter(n => n.stageId === stageId && n.partId.trim().toUpperCase() === upperId);
    if (matches.length > 0) return sortSteps(matches);
    const cleanName = normalizeStepLookup(partName);
    if (cleanName) {
      matches = allMachineNorms.filter(n => n.stageId === stageId && (
        normalizeStepLookup(n.partId) === cleanName ||
        (n.partName && normalizeStepLookup(n.partName) === cleanName)
      ));
      if (matches.length > 0) return sortSteps(matches);
    }
    const cleanId = normalizeStepLookup(partId);
    if (cleanId) {
      return sortSteps(allMachineNorms.filter(n => n.stageId === stageId && normalizeStepLookup(n.partId) === cleanId));
    }
    return [];
  };

  filteredStages.forEach(stageInfo => {
    const stageShiftConfig = allShiftConfigs.find(c => c.stageId === stageInfo.id);
    const discoveredMachines = storageService
      .getDiscoveredMachines(allMachineNorms, allMachineStatuses)
      .filter(m => m.stageId === stageInfo.id);

    // Track per-machine daily used seconds: key = `${machineKey}::${dateStr}`
    const machineDailyUsedSec = new Map<string, number>();
    const machineDailyDisplay = new Map<string, string>();
    discoveredMachines.forEach(m => machineDailyDisplay.set(m.machineKey, m.machineName));

    const getMachineRemainingSec = (mKey: string, dObj: Date): number => {
      const dStr = format(dObj, 'yyyy-MM-dd');
      const avail = storageService.getMachineDailyAvailableSeconds(stageInfo.id, mKey, dObj, allShiftConfigs, allMachineStatuses);
      if (avail <= 0) return 0;
      const used = machineDailyUsedSec.get(`${mKey}::${dStr}`) || 0;
      return Math.max(0, avail - used);
    };

    const addMachineUsedSec = (mKey: string, mDisplay: string, dObj: Date, sec: number) => {
      if (sec <= 0) return;
      const dStr = format(dObj, 'yyyy-MM-dd');
      const k = `${mKey}::${dStr}`;
      machineDailyUsedSec.set(k, (machineDailyUsedSec.get(k) || 0) + sec);
      if (!machineDailyDisplay.has(mKey)) machineDailyDisplay.set(mKey, mDisplay || mKey);
    };

    const capacityEvents: {
      type: 'BROKEN' | 'REDIRECT' | 'ROLLOVER' | 'OVERLOAD' | 'OVERTIME';
      model: string;
      partName: string;
      machine: string;
      fromDate: string;
      toDate: string;
      qty: number;
      detail: string;
    }[] = [];
    const seenEventKeys = new Set<string>();
    interface StagePlanUnit {
      planId: string;
      modelId: string;
      modelDisplayName: string;
      planQty: number;
      modelDisplayLabel: string;
      orderDate: number;
      subPOs: ProductionOrder[];
      capacityOverflowMode?: 'ROLLOVER_NEXT_DAY' | 'OVERTIME_SAME_DAY';
      glazingDateStr?: string;
      glazingComponents?: { partId: string; partName: string; norm: number }[];
      glazingProducedQuantities?: Record<string, number>;
    }

    const stagePlanUnits: StagePlanUnit[] = [];

    // Xác định kho nhận tồn: Cắt Laser, Sơn, Dán Kính nhận kho OUT; Chấn/Dập và Hàn nhận kho IN
    const targetLoc: 'IN' | 'OUT' = (stageInfo.id === 'BENDING' || stageInfo.id === 'WELDING') ? 'IN' : 'OUT';

    const findInventoryForPart = (partId: string, partName: string) => {
      const cleanPartId = partId.trim().toUpperCase();
      const cleanPartName = partName.trim().toUpperCase();
      return inventory
        .filter(i => {
          if (i.stageId !== stageInfo.id || i.location !== targetLoc) return false;
          const iPartId = i.partId?.trim().toUpperCase() || '';
          return iPartId === cleanPartId || iPartId === cleanPartName || (cleanPartId.startsWith('GLZ-OUT-') && iPartId === cleanPartId.replace('GLZ-OUT-', ''));
        })
        .reduce((sum, item) => sum + item.quantity, 0);
    };

    // Global tracking of remaining inventory per part at this stage (consumed chronologically by KHSX priority)
    const remainingInventoryMap = new Map<string, number>();
    parts.forEach(p => {
      const lineInv = findInventoryForPart(p.id, p.name || p.id);
      remainingInventoryMap.set(p.id, lineInv);
    });

    if (stageInfo.id === 'GLAZING') {
      // 1. Lấy các kế hoạch dán kính chưa hoàn thành (bỏ qua kế hoạch đã COMPLETED)
      const allGlzPlans = (options.glazingPlans && options.glazingPlans.length > 0) 
        ? options.glazingPlans 
        : storageService.getGlazingPlans();
      const allGlzNorms = (options.glazingPlanNorms && options.glazingPlanNorms.length > 0)
        ? options.glazingPlanNorms
        : storageService.getGlazingPlanNorms();

      allGlzPlans
        .filter(glz => glz.status !== 'COMPLETED')
        .forEach(glz => {
          // Hạn của kế hoạch dán kính (ưu tiên expectedCompletionTime do người dùng sửa)
          let dueTs = 0;
          const rawTime = glz.expectedCompletionTime || glz.targetCompletionTime;
          if (typeof rawTime === 'number' && rawTime > 0) {
            dueTs = rawTime;
          } else if (rawTime) {
            dueTs = new Date(rawTime).getTime();
          }
          if (!dueTs || isNaN(dueTs)) {
            dueTs = glz.targetCompletionTime || glz.plannedStartTime || glz.createdAt;
          }

          if (dueTs >= startMs && dueTs <= endMs) {
            const modelName = findPart(glz.modelId)?.name || glz.modelId;
            const planQty = glz.targetQuantity;
            const modelDisplayLabel = `${modelName} (${planQty})`;
            const dueDateStr = format(new Date(dueTs), 'yyyy-MM-dd');

            // Lấy danh sách linh kiện dán kính của model này (định mức số lượng là 1 chi tiết/máy)
            const modelIdClean = glz.modelId?.trim().toLowerCase();
            const modelNameClean = modelName?.trim().toLowerCase();

            let components = allGlzNorms
              .filter(n => n.appliedModel?.trim().toLowerCase() === modelIdClean || n.modelName?.trim().toLowerCase() === modelNameClean || n.id?.trim().toLowerCase() === modelIdClean)
              .map(n => ({
                partId: n.id,
                partName: n.partName || findPart(n.id)?.name || n.id,
                norm: 1 // Định mức số lượng chi tiết/máy là 1
              }));

            if (components.length === 0) {
              const bomComponents = getStagePartsForModel(glz.modelId, 'GLAZING');
              if (bomComponents.length > 0) {
                components = bomComponents.map(b => ({ ...b, norm: 1 }));
              } else {
                components = [{
                  partId: glz.modelId,
                  partName: modelName,
                  norm: 1
                }];
              }
            }

            const producedMap = glz.producedQuantities || {};

            stagePlanUnits.push({
              planId: glz.id,
              modelId: glz.modelId,
              modelDisplayName: modelName,
              planQty,
              modelDisplayLabel,
              orderDate: dueTs,
              subPOs: [],
              glazingDateStr: dueDateStr,
              glazingComponents: components,
              glazingProducedQuantities: producedMap
            });
          }
        });
    } else {
      // 2. Master POs chưa hoàn thành có sub-POs chưa hoàn thành ở công đoạn này
      const masterPOs = orders.filter(o => !o.masterPoId && o.status !== 'COMPLETED' && !o.id.startsWith('REPAIR'));
      masterPOs.forEach(master => {
        const subOrders = orders.filter(so =>
          so.masterPoId === master.id &&
          so.stageId === stageInfo.id &&
          so.status !== 'COMPLETED' &&
          (so.producedQuantity || 0) < so.targetQuantity
        );
        const masterTs = master.expectedCompletionTime || master.plannedStartTime || master.createdAt;
        
        const hasSubInWindow = subOrders.some(so => {
          const ts = so.expectedCompletionTime || so.plannedStartTime || so.createdAt;
          return ts >= startMs && ts <= endMs;
        });
        const isMasterInWindow = masterTs >= startMs && masterTs <= endMs;

        if (hasSubInWindow || (subOrders.length > 0 && isMasterInWindow)) {
          const modelName = findPart(master.partId)?.name || master.partId;
          const planQty = master.targetQuantity;
          const modelDisplayLabel = `${modelName} (${planQty})`;
          const orderDate = masterTs;
          const hasSubOvertime = subOrders.some(s => s.capacityOverflowMode === 'OVERTIME_SAME_DAY' || Boolean(s.overtimeDates && s.overtimeDates.length > 0));
          const unitMode: 'ROLLOVER_NEXT_DAY' | 'OVERTIME_SAME_DAY' | undefined =
            master.capacityOverflowMode === 'OVERTIME_SAME_DAY' || hasSubOvertime
              ? 'OVERTIME_SAME_DAY'
              : master.capacityOverflowMode;
          stagePlanUnits.push({
            planId: master.id,
            modelId: master.partId,
            modelDisplayName: modelName,
            planQty,
            modelDisplayLabel,
            orderDate,
            subPOs: subOrders,
            capacityOverflowMode: unitMode
          });
        }
      });

      // 3. Standalone POs chưa hoàn thành tạo trực tiếp cho công đoạn này
      const standalonePOs = orders.filter(o =>
        !o.masterPoId &&
        o.stageId === stageInfo.id &&
        o.status !== 'COMPLETED' &&
        (o.producedQuantity || 0) < o.targetQuantity
      );
      standalonePOs.forEach(po => {
        const ts = po.expectedCompletionTime || po.plannedStartTime || po.createdAt;
        if (ts >= startMs && ts <= endMs) {
          if (!stagePlanUnits.some(u => u.planId === po.id)) {
            const modelName = findPart(po.partId)?.name || po.partId;
            const planQty = po.targetQuantity;
            const unitMode: 'ROLLOVER_NEXT_DAY' | 'OVERTIME_SAME_DAY' | undefined =
              po.capacityOverflowMode === 'OVERTIME_SAME_DAY' || Boolean(po.overtimeDates && po.overtimeDates.length > 0)
                ? 'OVERTIME_SAME_DAY'
                : po.capacityOverflowMode;
            stagePlanUnits.push({
              planId: po.id,
              modelId: po.partId,
              modelDisplayName: modelName,
              planQty,
              modelDisplayLabel: `${modelName} (${planQty})`,
              orderDate: ts,
              subPOs: [po],
              capacityOverflowMode: unitMode
            });
          }
        }
      });
    }

    // Sort KHSX units chronologically (earliest plan first)
    stagePlanUnits.sort((a, b) => a.orderDate - b.orderDate);

    // Chuẩn bị dữ liệu các dòng chi tiết linh kiện trước để tính toán các dòng tổng kết
    interface PlanRowItem {
      rowData: any[];
      metaList: { colIdx: number; meta: CellPlanMeta }[];
    }

    interface PlanUnitGroup {
      modelDisplayLabel: string;
      partCount: number;
      rows: PlanRowItem[];
    }

    const planUnitGroups: PlanUnitGroup[] = [];
    const colSumUnconverted = new Array(dayDates.length).fill(0);
    const colSumConverted = new Array(dayDates.length).fill(0);

    interface PreparedPartContext {
      part: { partId: string; partName: string; norm: number };
      pIdx: number;
      hsqdVal: number;
      totalLineInv: number;
      rawNeedPerDay: number[];
      invCoveredPerDay: number[];
      netToProducePerDay: number[];
      machineDemandBlocks: { machineKey: string; machineDisplay: string; timeSec: number }[];
      stepCalc: ReturnType<typeof calculateStageStepDuration>;
    }

    interface PreparedUnitContext {
      planUnit: StagePlanUnit;
      stagePartsCount: number;
      preparedParts: PreparedPartContext[];
    }

    const preparedUnits: PreparedUnitContext[] = [];

    // PASS 1: Thu thập nhu cầu còn lại chưa hoàn thành và trừ tồn line
    stagePlanUnits.forEach(planUnit => {
      let stageParts: { partId: string; partName: string; norm: number }[] = [];
      
      if (planUnit.glazingComponents && planUnit.glazingComponents.length > 0) {
        stageParts = [...planUnit.glazingComponents];
      } else {
        stageParts = getStagePartsForModel(planUnit.modelId, stageInfo.id);

        const existingPartIds = new Set(stageParts.map(p => p.partId));
        planUnit.subPOs.forEach(sub => {
          if (!existingPartIds.has(sub.partId)) {
            existingPartIds.add(sub.partId);
            const computedNorm = planUnit.planQty > 0 ? Math.round((sub.targetQuantity / planUnit.planQty) * 100) / 100 : 1;
            stageParts.push({
              partId: sub.partId,
              partName: findPart(sub.partId)?.name || sub.partId,
              norm: computedNorm || 1
            });
          }
        });

        if (stageParts.length === 0) {
          stageParts.push({
            partId: planUnit.modelId,
            partName: planUnit.modelDisplayName,
            norm: 1
          });
        }
      }

      const preparedParts: PreparedPartContext[] = [];

      stageParts.forEach((p, pIdx) => {
        const hsqdVal = getStageHSQD(p.partId, p.partName, stageInfo.id, planUnit.modelId);
        const totalLineInv = findInventoryForPart(p.partId, p.partName);

        const rawNeedPerDay = new Array<number>(dayDates.length).fill(0);
        const invCoveredPerDay = new Array<number>(dayDates.length).fill(0);
        const netToProducePerDay = new Array<number>(dayDates.length).fill(0);

        const normSteps = findNormStepsForExport(p.partId, p.partName, stageInfo.id);
        const stepCalc = calculateStageStepDuration(normSteps, 1, stageInfo.id, allMachineStatuses);

        const machineDemandMap = new Map<string, { machineKey: string; machineDisplay: string; timeSec: number }>();
        stepCalc.blocks.forEach(b => {
          if (!b.machineKey) return;
          const prev = machineDemandMap.get(b.machineKey);
          if (prev) {
            prev.timeSec += b.timeSec;
          } else {
            machineDemandMap.set(b.machineKey, {
              machineKey: b.machineKey,
              machineDisplay: b.machineDisplay || normalizeMachineDisplay(b.machineKey),
              timeSec: b.timeSec
            });
          }
        });
        const machineDemandBlocks = Array.from(machineDemandMap.values());

        dayDates.forEach((d, dIdx) => {
          const dStr = format(d, 'yyyy-MM-dd');
          let dayKhsxQty = 0;

          if (planUnit.glazingDateStr) {
            if (planUnit.glazingDateStr === dStr) {
              const totalTarget = Math.round(p.norm * planUnit.planQty);
              const doneQty = Math.max(0, planUnit.glazingProducedQuantities?.[p.partId] || 0);
              dayKhsxQty = Math.max(0, totalTarget - doneQty);
            }
          } else {
            const cleanPId = p.partId.trim().toUpperCase();
            const cleanPName = (p.partName || '').trim().toUpperCase();
            const matchingSubPOs = planUnit.subPOs.filter(sub => {
              const subId = (sub.partId || '').trim().toUpperCase();
              if (subId !== cleanPId && subId !== cleanPName) return false;
              const poDate = getPoDateStr(sub);
              return poDate === dStr;
            });

            if (matchingSubPOs.length > 0) {
              matchingSubPOs.forEach(sub => {
                if (sub.status === 'COMPLETED') return;
                const produced = Math.max(0, sub.producedQuantity || 0);
                const remQty = Math.max(0, sub.targetQuantity - produced);
                dayKhsxQty += remQty;
              });
            } else if (planUnit.subPOs.length === 0 && format(new Date(planUnit.orderDate), 'yyyy-MM-dd') === dStr) {
              dayKhsxQty = Math.max(0, Math.round(p.norm * planUnit.planQty));
            }
          }

          rawNeedPerDay[dIdx] = dayKhsxQty;
          if (dayKhsxQty > 0) {
            let remInventory = remainingInventoryMap.get(p.partId) || 0;
            if (remInventory >= dayKhsxQty) {
              remInventory -= dayKhsxQty;
              remainingInventoryMap.set(p.partId, remInventory);
              invCoveredPerDay[dIdx] = dayKhsxQty;
              netToProducePerDay[dIdx] = 0;
            } else if (remInventory > 0) {
              invCoveredPerDay[dIdx] = remInventory;
              netToProducePerDay[dIdx] = dayKhsxQty - remInventory;
              remainingInventoryMap.set(p.partId, 0);
            } else {
              invCoveredPerDay[dIdx] = 0;
              netToProducePerDay[dIdx] = dayKhsxQty;
            }
          }
        });

        preparedParts.push({
          part: p,
          pIdx,
          hsqdVal,
          totalLineInv,
          rawNeedPerDay,
          invCoveredPerDay,
          netToProducePerDay,
          machineDemandBlocks,
          stepCalc
        });
      });

      preparedUnits.push({
        planUnit,
        stagePartsCount: stageParts.length,
        preparedParts
      });
    });

    // PASS 2: Phân bổ sản lượng còn lại theo năng lực máy khả dụng & dựng dữ liệu từng dòng
    preparedUnits.forEach(({ planUnit, stagePartsCount, preparedParts }) => {
      const groupRows: PlanRowItem[] = [];

      preparedParts.forEach(ctx => {
        const {
          part: p,
          pIdx,
          hsqdVal,
          totalLineInv,
          invCoveredPerDay,
          netToProducePerDay,
          machineDemandBlocks,
          stepCalc
        } = ctx;

        const rowData: any[] = [];
        rowData.push(pIdx === 0 ? planUnit.modelDisplayLabel : '');
        rowData.push(p.partName);
        rowData.push(p.norm);
        rowData.push(hsqdVal > 0 ? hsqdVal : 1);
        rowData.push(totalLineInv > 0 ? totalLineInv : '');

        const metaList: { colIdx: number; meta: CellPlanMeta }[] = [];

        // Bước 2: Phân bổ sản xuất thực tế theo năng lực khả dụng của máy từng ngày & đẩy phần vượt sang ngày làm việc kế tiếp
        const allocatedProdPerDay = new Array<number>(dayDates.length).fill(0);
        const isRolloverCell = new Array<boolean>(dayDates.length).fill(false);
        const isOverloadCell = new Array<boolean>(dayDates.length).fill(false);
        const isBrokenCell = new Array<boolean>(dayDates.length).fill(false);

        if (stepCalc.redirectedMachines.length > 0 && netToProducePerDay.some(q => q > 0)) {
          stepCalc.redirectedMachines.forEach(r => {
            const evKey = `REDIRECT|${planUnit.modelDisplayLabel}|${p.partName}|${r.from}|${r.to}`;
            if (!seenEventKeys.has(evKey)) {
              seenEventKeys.add(evKey);
              capacityEvents.push({
                type: 'REDIRECT',
                model: planUnit.modelDisplayLabel,
                partName: p.partName,
                machine: `${r.from} -> ${r.to}`,
                fromDate: '-',
                toDate: '-',
                qty: netToProducePerDay.reduce((a, b) => a + b, 0),
                detail: `Chuyển tự động từ máy hư ${r.from} sang ${r.to}${r.reason ? ` (${r.reason})` : ''}`
              });
            }
          });
        }

        dayDates.forEach((d, dIdx) => {
          let remToAlloc = netToProducePerDay[dIdx];
          if (remToAlloc <= 0) return;

          const dStr = format(d, 'dd/MM/yyyy');

          // Trường hợp có máy hư chưa chọn máy thay thế -> cảnh báo nổi bật và giữ nguyên trên ngày dự kiến
          if (stepCalc.unresolvedBrokenMachines.length > 0) {
            allocatedProdPerDay[dIdx] += remToAlloc;
            isBrokenCell[dIdx] = true;
            stepCalc.unresolvedBrokenMachines.forEach(ub => {
              const evKey = `BROKEN|${planUnit.modelDisplayLabel}|${p.partName}|${ub.name}|${dStr}`;
              if (!seenEventKeys.has(evKey)) {
                seenEventKeys.add(evKey);
                capacityEvents.push({
                  type: 'BROKEN',
                  model: planUnit.modelDisplayLabel,
                  partName: p.partName,
                  machine: ub.name,
                  fromDate: dStr,
                  toDate: 'Chưa xếp máy',
                  qty: remToAlloc,
                  detail: `Máy ${ub.name} đang HƯ chưa có máy thay thế${ub.reason ? ` (${ub.reason})` : ''}`
                });
              }
            });
            return;
          }

          // Không có định mức máy/bước (vd: Dán Kính hoặc LK chưa gán máy) -> chỉ kiểm tra Chủ Nhật nếu stage có config
          if (machineDemandBlocks.length === 0) {
            let targetIdx = dIdx;
            while (targetIdx < dayDates.length) {
              const targetDate = dayDates[targetIdx];
              const stageAvail = stageShiftConfig
                ? storageService.getStageDailyAvailableSeconds(targetDate, stageInfo.id, allShiftConfigs)
                : 8 * 3600;
              if (stageAvail > 0) {
                allocatedProdPerDay[targetIdx] += remToAlloc;
                if (targetIdx > dIdx) {
                  isRolloverCell[targetIdx] = true;
                  capacityEvents.push({
                    type: 'ROLLOVER',
                    model: planUnit.modelDisplayLabel,
                    partName: p.partName,
                    machine: stageInfo.sheetName,
                    fromDate: dStr,
                    toDate: format(targetDate, 'dd/MM/yyyy'),
                    qty: remToAlloc,
                    detail: `Ngày ${dStr} nghỉ / không có ca làm việc -> dời sang ${format(targetDate, 'dd/MM/yyyy')}`
                  });
                }
                remToAlloc = 0;
                break;
              }
              targetIdx++;
            }
            if (remToAlloc > 0) {
              allocatedProdPerDay[dIdx] += remToAlloc;
              isOverloadCell[dIdx] = true;
            }
            return;
          }

          // Có định mức từng bước theo máy -> kiểm tra chế độ Tăng ca giữ trong ngày (<22h) hoặc dời ngày (>100%)
          const repStageSecForUnit = stageShiftConfig
            ? storageService.getStageRepresentativeDailySeconds(stageInfo.id, allShiftConfigs)
            : 24 * 3600;
          const isUnder22hStageForUnit = repStageSecForUnit > 0 && repStageSecForUnit < 22 * 3600;

          if (planUnit.capacityOverflowMode === 'OVERTIME_SAME_DAY' && isUnder22hStageForUnit) {
            let targetIdx = dIdx;
            while (targetIdx < dayDates.length) {
              const targetDate = dayDates[targetIdx];
              const stageAvail = stageShiftConfig
                ? storageService.getStageDailyAvailableSeconds(targetDate, stageInfo.id, allShiftConfigs)
                : 8 * 3600;
              if (stageAvail > 0) {
                const targetStr = format(targetDate, 'dd/MM/yyyy');
                allocatedProdPerDay[targetIdx] += remToAlloc;
                const overloadedMachines: string[] = [];
                let maxPctOnDay = 0;

                machineDemandBlocks.forEach(b => {
                  const availOnDay = storageService.getMachineDailyAvailableSeconds(stageInfo.id, b.machineKey, targetDate, allShiftConfigs, allMachineStatuses);
                  addMachineUsedSec(b.machineKey, b.machineDisplay, targetDate, remToAlloc * b.timeSec);
                  if (availOnDay > 0) {
                    const totalUsed = machineDailyUsedSec.get(`${b.machineKey}::${format(targetDate, 'yyyy-MM-dd')}`) || 0;
                    const pct = Math.round((totalUsed / availOnDay) * 100);
                    if (pct > 100) {
                      overloadedMachines.push(b.machineDisplay || b.machineKey);
                      if (pct > maxPctOnDay) maxPctOnDay = pct;
                    }
                  }
                });

                if (overloadedMachines.length > 0) {
                  isOverloadCell[targetIdx] = true;
                  capacityEvents.push({
                    type: 'OVERTIME',
                    model: planUnit.modelDisplayLabel,
                    partName: p.partName,
                    machine: Array.from(new Set(overloadedMachines)).join(', '),
                    fromDate: targetStr,
                    toDate: `${targetStr} (Tăng ca trong ngày)`,
                    qty: remToAlloc,
                    detail: `Tăng ca giữ trong ngày ${targetStr} — tổng tải đạt ${maxPctOnDay}% (>100%)`
                  });
                }
                remToAlloc = 0;
                break;
              }
              targetIdx++;
            }
            if (remToAlloc > 0) {
              allocatedProdPerDay[dIdx] += remToAlloc;
              isOverloadCell[dIdx] = true;
            }
            return;
          }

          let tIdx = dIdx;
          let overflowBottleneckMachines: string[] = [];
          let overflowDueToOffDay = false;
          let lastSpilloverFromStr = dStr;

          while (remToAlloc > 0 && tIdx < dayDates.length) {
            const targetDate = dayDates[tIdx];
            const targetStr = format(targetDate, 'dd/MM/yyyy');

            let maxFit = remToAlloc;
            const fitByBlock = machineDemandBlocks.map(b => {
              const remSec = getMachineRemainingSec(b.machineKey, targetDate);
              const fitOnMachine = b.timeSec > 0 ? Math.floor((remSec / b.timeSec) + 1e-6) : remToAlloc;
              return {
                machineName: b.machineDisplay || b.machineKey,
                fitOnMachine
              };
            });
            for (const fb of fitByBlock) {
              if (fb.fitOnMachine < maxFit) {
                maxFit = fb.fitOnMachine;
              }
            }

            if (maxFit > 0) {
              const take = Math.min(remToAlloc, maxFit);
              allocatedProdPerDay[tIdx] += take;
              machineDemandBlocks.forEach(b => {
                addMachineUsedSec(b.machineKey, b.machineDisplay, targetDate, take * b.timeSec);
              });
              if (tIdx > dIdx) {
                isRolloverCell[tIdx] = true;
                const machineLabel = overflowDueToOffDay
                  ? `${stageInfo.sheetName} (Nghỉ ca)`
                  : (overflowBottleneckMachines.length > 0
                      ? overflowBottleneckMachines.join(', ')
                      : machineDemandBlocks.map(b => b.machineDisplay).join(', '));
                const detailText = overflowDueToOffDay
                  ? `Ngày ${lastSpilloverFromStr} nghỉ / không có ca làm việc -> đẩy ${take} cái sang ${targetStr}`
                  : `Quá tải năng lực ngày trước -> đẩy ${take} cái sang ${targetStr}`;
                capacityEvents.push({
                  type: 'ROLLOVER',
                  model: planUnit.modelDisplayLabel,
                  partName: p.partName,
                  machine: machineLabel,
                  fromDate: lastSpilloverFromStr,
                  toDate: targetStr,
                  qty: take,
                  detail: detailText
                });
              }
              remToAlloc -= take;
              if (remToAlloc > 0) {
                isOverloadCell[tIdx] = true;
              }
            }

            // Nếu sau ngày targetDate vẫn còn sản lượng chưa xếp được -> ghi nhận đúng máy gây nghẽn trên ngày targetDate
            if (remToAlloc > 0) {
              const stageAvailOnTarget = stageShiftConfig
                ? storageService.getStageDailyAvailableSeconds(targetDate, stageInfo.id, allShiftConfigs)
                : 8 * 3600;
              if (stageAvailOnTarget <= 0) {
                if (overflowBottleneckMachines.length === 0) {
                  overflowDueToOffDay = true;
                  lastSpilloverFromStr = targetStr;
                }
              } else {
                overflowDueToOffDay = false;
                lastSpilloverFromStr = targetStr;
                const bottlenecksOnTarget = Array.from(
                  new Set(
                    fitByBlock
                      .filter(fb => fb.fitOnMachine === maxFit)
                      .map(fb => fb.machineName)
                  )
                );
                if (bottlenecksOnTarget.length > 0) {
                  overflowBottleneckMachines = bottlenecksOnTarget;
                }
              }
            }
            tIdx++;
          }

          if (remToAlloc > 0) {
            const lastIdx = dayDates.length - 1;
            allocatedProdPerDay[lastIdx] += remToAlloc;
            isOverloadCell[lastIdx] = true;
            machineDemandBlocks.forEach(b => {
              addMachineUsedSec(b.machineKey, b.machineDisplay, dayDates[lastIdx], remToAlloc * b.timeSec);
            });
            const lastStr = format(dayDates[lastIdx], 'dd/MM/yyyy');
            const overloadMachineLabel = overflowBottleneckMachines.length > 0
              ? overflowBottleneckMachines.join(', ')
              : machineDemandBlocks.map(b => b.machineDisplay).join(', ');
            capacityEvents.push({
              type: 'OVERLOAD',
              model: planUnit.modelDisplayLabel,
              partName: p.partName,
              machine: overloadMachineLabel,
              fromDate: dStr,
              toDate: `Sau ${lastStr}`,
              qty: remToAlloc,
              detail: `Vượt tổng quỹ thời gian đến hết ${lastStr} (còn dư ${remToAlloc} cái)`
            });
          }
        });

        // Bước 3: Ghi giá trị hiển thị & cộng dồn tổng ngày cho phần chưa hoàn thành
        dayDates.forEach((d, dIdx) => {
          const colIdx = 5 + dIdx;
          const isPastDate = d < startOfDay(baseDate);
          const isTodayDate = isSameDay(d, baseDate);

          const invUsed = invCoveredPerDay[dIdx];
          const prodQty = allocatedProdPerDay[dIdx];
          const pendingDisplayQty = invUsed + prodQty;

          if (pendingDisplayQty > 0) {
            colSumUnconverted[dIdx] += pendingDisplayQty;
            colSumConverted[dIdx] += (pendingDisplayQty * (hsqdVal > 0 ? hsqdVal : 1));
          }

          if (pendingDisplayQty === 0) {
            rowData.push('');
            metaList.push({ colIdx, meta: { isPastDate, isTodayDate } });
          } else if (invUsed > 0 && prodQty === 0) {
            const displayStr = `(${invUsed})`;
            rowData.push(displayStr);
            metaList.push({
              colIdx,
              meta: {
                isCoveredFull: true,
                displayVal: displayStr,
                originalQty: invUsed,
                isPastDate,
                isTodayDate
              }
            });
          } else if (invUsed > 0 && prodQty > 0) {
            const displayFormulaText = `${pendingDisplayQty} - ${invUsed} = ${prodQty}`;
            rowData.push(displayFormulaText);
            metaList.push({
              colIdx,
              meta: {
                isPartialDeducted: true,
                isCapacityRollover: isRolloverCell[dIdx],
                isCapacityOverload: isOverloadCell[dIdx],
                isBrokenMachine: isBrokenCell[dIdx],
                displayVal: displayFormulaText,
                originalQty: pendingDisplayQty,
                usedInv: invUsed,
                remainingNeeded: prodQty,
                isPastDate,
                isTodayDate
              }
            });
          } else {
            rowData.push(prodQty);
            metaList.push({
              colIdx,
              meta: {
                isCapacityRollover: isRolloverCell[dIdx],
                isCapacityOverload: isOverloadCell[dIdx],
                isBrokenMachine: isBrokenCell[dIdx],
                isPastDate,
                isTodayDate
              }
            });
          }
        });

        groupRows.push({ rowData, metaList });
      });

      planUnitGroups.push({
        modelDisplayLabel: planUnit.modelDisplayLabel,
        partCount: stagePartsCount,
        rows: groupRows
      });
    });

    const wsData: any[][] = [];
    const merges: XLSX.Range[] = [];
    const cellMetaMatrix: Record<string, CellPlanMeta> = {};

    // ==========================================
    // 6 DÒNG TỔNG KẾT ĐẶT TRÊN ĐẦU TRANG (DÒNG 0 - 5):
    // (Đưa lên trên cùng, trước dòng KẾ HOẠCH SẢN XUẤT)
    // 1. Tổng sản phẩm chưa quy đổi
    // 2. Tổng sản phẩm quy đổi / ngày
    // 3. Tổng số người định biên
    // 4. Năng lực sản xuất dây chuyền 8h
    // 5. KHSX/NLSX
    // 6. Số giờ cần hoàn thành KHSX
    // ==========================================
    // Lấy số người định biên riêng của từng công đoạn từ popup nhân sự (ngày xuất báo cáo)
    const stagePlannedWorkers = storageService.getStagePlannedWorkers(reportDateStr);
    const defaultStageWorkers: Record<StageId, number> = {
      LASER: 4,
      BENDING: 8,
      WELDING: 8,
      PAINTING: 8,
      GLAZING: 8,
      DCLR: 8,
    };
    const plannedWorkersCount: number = (stageInfo.id in stagePlannedWorkers)
      ? stagePlannedWorkers[stageInfo.id as keyof typeof stagePlannedWorkers]
      : (defaultStageWorkers[stageInfo.id] || 8);

    const summaryUnconverted: any[] = ['Tổng sản phẩm chưa quy đổi', '', '', '', ''];
    const summaryConverted: any[] = ['Tổng sản phẩm quy đổi / ngày', '', '', '', ''];
    const summaryPeople: any[] = ['Tổng số người định biên', '', '', '', ''];
    const summaryCapacity: any[] = ['Năng lực sản xuất dây chuyền 8h', '', '', '', ''];
    const summaryRatio: any[] = ['KHSX/NLSX', '', '', '', ''];
    const summaryHours: any[] = ['Số giờ cần hoàn thành KHSX', '', '', '', ''];

    dayDates.forEach((d, dIdx) => {
      const dStr = format(d, 'yyyy-MM-dd');
      const unconverted = colSumUnconverted[dIdx] || 0;
      const converted = Math.round((colSumConverted[dIdx] || 0) * 10) / 10;

      // 1. Tổng số người định biên của mỗi sheet công đoạn:
      // Lấy số người định biên của từng công đoạn được nhập ở popup nhân sự (thay cho tổng số người cũ)
      const people = plannedWorkersCount;

      // 2. Năng lực sản xuất dây chuyền 8h thay đổi cách tính theo số người định biên của từng sheet:
      // - Sheet Cắt Laser: Lấy (số người định biên Laser) × 250
      // - Sheet Chấn/Dập: Lấy 132,7 × (số người định biên Chấn/Dập)
      // - Sheet Hàn: Lấy 77,2 × (số người định biên Hàn)
      // - Sheet Sơn: Lấy 127,5 × (số người định biên Sơn)
      // - Sheet Dán Kính: Lấy 242 × (số người định biên Dán Kính)
      let capacity = 0;
      if (stageInfo.id === 'LASER') {
        capacity = Math.round(people * 250);
      } else if (stageInfo.id === 'BENDING') {
        capacity = Math.round(132.7 * people);
      } else if (stageInfo.id === 'WELDING') {
        capacity = Math.round(77.2 * people);
      } else if (stageInfo.id === 'PAINTING') {
        capacity = Math.round(127.5 * people);
      } else if (stageInfo.id === 'GLAZING') {
        capacity = Math.round(242 * people);
      } else {
        capacity = Math.round(people * 23.8);
      }

      // KHSX / NLSX = Tổng sản phẩm quy đổi / Năng lực sản xuất dây chuyền 8h
      const ratioVal = capacity > 0 && converted > 0 ? (converted / capacity) : 0;
      const ratioStr = ratioVal > 0 ? `${Math.round(ratioVal * 100)}%` : '0%';

      // Số giờ cần hoàn thành KHSX = (KHSX / NLSX) * 8
      const hoursNeeded = ratioVal > 0 ? Math.round(ratioVal * 8 * 10) / 10 : 0;

      summaryUnconverted.push(unconverted > 0 ? unconverted : 0);
      summaryConverted.push(converted > 0 ? converted : 0);
      summaryPeople.push(people);
      summaryCapacity.push(capacity);
      summaryRatio.push(ratioStr);
      summaryHours.push(hoursNeeded);
    });

    // Push 6 dòng tổng kết (Hàng 0 đến 5)
    wsData.push(summaryUnconverted);
    merges.push({ s: { r: 0, c: 0 }, e: { r: 0, c: 4 } });

    wsData.push(summaryConverted);
    merges.push({ s: { r: 1, c: 0 }, e: { r: 1, c: 4 } });

    wsData.push(summaryPeople);
    merges.push({ s: { r: 2, c: 0 }, e: { r: 2, c: 4 } });

    wsData.push(summaryCapacity);
    merges.push({ s: { r: 3, c: 0 }, e: { r: 3, c: 4 } });

    wsData.push(summaryRatio);
    merges.push({ s: { r: 4, c: 0 }, e: { r: 4, c: 4 } });

    wsData.push(summaryHours);
    merges.push({ s: { r: 5, c: 0 }, e: { r: 5, c: 4 } });

    // ==========================================
    // DÒNG 6: Banner Row 1: Tiêu đề nhóm (KẾ HOẠCH SẢN XUẤT...) + Ngày trong tuần
    // ==========================================
    const row6: any[] = [stageInfo.titleName, '', '', '', ''];
    merges.push({ s: { r: 6, c: 0 }, e: { r: 6, c: 4 } });

    dayDates.forEach(d => {
      const dayNum = d.getDay();
      const dayNames = ['Chủ nhật', 'THỨ 2', 'THỨ 3', 'THỨ 4', 'THỨ 5', 'THỨ 6', 'THỨ 7'];
      row6.push(dayNames[dayNum]);
    });
    wsData.push(row6);

    // ==========================================
    // DÒNG 7: Header Row 2: Model, Tên linh kiện, Định mức, Hệ số quy đổi, Tồn line + Ngày
    // ==========================================
    const row7: any[] = ['Model', 'Tên linh kiện', 'Định mức', 'Hệ số quy đổi', 'Tồn line'];
    dayDates.forEach(d => {
      row7.push(format(d, 'dd/MM/yyyy'));
    });
    wsData.push(row7);

    // ==========================================
    // DÒNG 8 TRỞ ĐI: CÁC DÒNG CHI TIẾT SẢN XUẤT
    // ==========================================
    let currentRowIdx = 8;

    if (stagePlanUnits.length === 0) {
      const emptyRow: any[] = ['Không có kế hoạch sản xuất trong khoảng thời gian này', '', '', '', ''];
      dayDates.forEach(() => emptyRow.push(''));
      merges.push({ s: { r: currentRowIdx, c: 0 }, e: { r: currentRowIdx, c: 4 + dayDates.length } });
      wsData.push(emptyRow);
      currentRowIdx++;
    } else {
      planUnitGroups.forEach(group => {
        const startModelRow = currentRowIdx;
        const endModelRow = currentRowIdx + group.partCount - 1;

        if (group.partCount > 1) {
          merges.push({ s: { r: startModelRow, c: 0 }, e: { r: endModelRow, c: 0 } });
        }

        group.rows.forEach(rItem => {
          wsData.push(rItem.rowData);
          rItem.metaList.forEach(m => {
            cellMetaMatrix[`${currentRowIdx}_${m.colIdx}`] = m.meta;
          });
          currentRowIdx++;
        });
      });
    }

    const dataEndRowIdx = currentRowIdx - 1;

    // ==========================================
    // PHẦN TỔNG HỢP TRẠNG THÁI MÁY & CẢNH BÁO NĂNG LỰC (CUỐI SHEET)
    // ==========================================
    const machineSectionStartRow = currentRowIdx + 1;
    let machineHeaderRow = -1;
    let machineRowsStart = -1;
    let machineRowsEnd = -1;
    let machineSummaryRow = -1;
    let eventHeaderRow = -1;
    let eventRowsStart = -1;
    let eventRowsEnd = -1;

    const repAvailableSec = storageService.getStageRepresentativeDailySeconds(stageInfo.id, allShiftConfigs);
    const allStageMachines = Array.from(
      new Set([
        ...discoveredMachines.map(m => m.machineKey),
        ...Array.from(machineDailyDisplay.keys())
      ])
    );

    const activeMachineCount = allStageMachines.filter(mKey => {
      const disc = discoveredMachines.find(d => d.machineKey === mKey);
      return disc?.statusConfig.status !== 'BROKEN';
    }).length;
    const totalStageDailySec = repAvailableSec * activeMachineCount;

    if (allStageMachines.length > 0 || capacityEvents.length > 0) {
      wsData.push([]); // Blank spacer row
      currentRowIdx++;

      const capSummaryText = activeMachineCount > 1
        ? `Quỹ giờ/máy: ${formatHoursMinutes(repAvailableSec)} | Tổng quỹ giờ (${activeMachineCount} máy song song): ${formatHoursMinutes(totalStageDailySec)} | Chủ nhật: ${stageShiftConfig?.workOnSunday ? 'Có làm' : 'Nghỉ'}`
        : `Quỹ giờ/ngày chuẩn: ${formatHoursMinutes(repAvailableSec)} | Chủ nhật: ${stageShiftConfig?.workOnSunday ? 'Có làm' : 'Nghỉ'}`;
      const titleRow = [`BẢNG NĂNG LỰC MÁY & CẢNH BÁO DỜI LỊCH (${stageInfo.sheetName.toUpperCase()})`, '', '', '', '', capSummaryText];
      while (titleRow.length < 5 + dayDates.length) titleRow.push('');
      merges.push({ s: { r: currentRowIdx, c: 0 }, e: { r: currentRowIdx, c: 4 } });
      merges.push({ s: { r: currentRowIdx, c: 5 }, e: { r: currentRowIdx, c: Math.max(8, 4 + dayDates.length) } });
      wsData.push(titleRow);
      currentRowIdx++;

      if (allStageMachines.length > 0) {
        machineHeaderRow = currentRowIdx;
        const mHead: any[] = ['Tên máy', 'Trạng thái', 'Máy thay thế / Lý do', 'Quỹ thời gian/ngày', 'Tải cao nhất (ngày)'];
        dayDates.forEach(d => mHead.push(`${format(d, 'dd/MM')} (Tải %)`));
        wsData.push(mHead);
        currentRowIdx++;

        machineRowsStart = currentRowIdx;
        allStageMachines.forEach(mKey => {
          const disc = discoveredMachines.find(d => d.machineKey === mKey);
          const mDisplay = disc?.machineName || machineDailyDisplay.get(mKey) || normalizeMachineDisplay(mKey);
          const isBroken = disc?.statusConfig.status === 'BROKEN';
          const statusLabel = isBroken ? 'Hư / Tạm ngưng' : 'Hoạt động';
          const repLabel = isBroken
            ? `${disc?.statusConfig.replacementMachineName ? `Thay thế: ${disc.statusConfig.replacementMachineName}` : 'Chưa chọn máy thay thế'}${disc?.statusConfig.brokenReason ? ` (${disc.statusConfig.brokenReason})` : ''}`
            : '-';

          let peakPct = 0;
          const dayLoadCells: string[] = [];
          dayDates.forEach(d => {
            const dStr = format(d, 'yyyy-MM-dd');
            const avail = storageService.getMachineDailyAvailableSeconds(stageInfo.id, mKey, d, allShiftConfigs, allMachineStatuses);
            const used = machineDailyUsedSec.get(`${mKey}::${dStr}`) || 0;
            if (avail <= 0) {
              dayLoadCells.push(isBroken ? 'HƯ (0h)' : 'Nghỉ');
            } else if (used <= 0) {
              dayLoadCells.push('');
            } else {
              const pct = Math.round((used / avail) * 100);
              if (pct > peakPct) peakPct = pct;
              dayLoadCells.push(`${formatHoursMinutes(used)} (${pct}%)`);
            }
          });

          const mRow = [
            mDisplay,
            statusLabel,
            repLabel,
            isBroken ? '0g 00p' : formatHoursMinutes(repAvailableSec),
            peakPct > 0 ? `${peakPct}%` : '0%',
            ...dayLoadCells
          ];
          wsData.push(mRow);
          currentRowIdx++;
        });
        machineRowsEnd = currentRowIdx - 1;

        if (activeMachineCount > 1) {
          let totalPeakPct = 0;
          const totalDayCells: string[] = [];
          dayDates.forEach(d => {
            const dStr = format(d, 'yyyy-MM-dd');
            let sumAvail = 0;
            let sumUsed = 0;
            allStageMachines.forEach(mKey => {
              sumAvail += storageService.getMachineDailyAvailableSeconds(stageInfo.id, mKey, d, allShiftConfigs, allMachineStatuses);
              sumUsed += machineDailyUsedSec.get(`${mKey}::${dStr}`) || 0;
            });
            if (sumAvail <= 0) {
              totalDayCells.push('Nghỉ');
            } else if (sumUsed <= 0) {
              totalDayCells.push('');
            } else {
              const pct = Math.round((sumUsed / sumAvail) * 100);
              if (pct > totalPeakPct) totalPeakPct = pct;
              totalDayCells.push(`${formatHoursMinutes(sumUsed)} (${pct}%)`);
            }
          });
          machineSummaryRow = currentRowIdx;
          wsData.push([
            `TỔNG CÔNG ĐOẠN (${activeMachineCount} máy song song)`,
            `${activeMachineCount}/${allStageMachines.length} hoạt động`,
            '-',
            formatHoursMinutes(totalStageDailySec),
            totalPeakPct > 0 ? `${totalPeakPct}%` : '0%',
            ...totalDayCells
          ]);
          currentRowIdx++;
        }
      }

      if (capacityEvents.length > 0) {
        wsData.push([]);
        currentRowIdx++;
        eventHeaderRow = currentRowIdx;
        const eHead: any[] = ['Loại cảnh báo', 'Model (SL)', 'Linh kiện', 'Máy', 'Từ ngày -> Sang ngày', 'SL ảnh hưởng', 'Chi tiết cảnh báo'];
        while (eHead.length < 5 + dayDates.length) eHead.push('');
        merges.push({ s: { r: currentRowIdx, c: 6 }, e: { r: currentRowIdx, c: 9 } });
        wsData.push(eHead);
        currentRowIdx++;

        eventRowsStart = currentRowIdx;
        capacityEvents.forEach(ev => {
          const typeLabel = ev.type === 'BROKEN'
            ? 'MÁY HƯ'
            : ev.type === 'OVERLOAD'
              ? 'VƯỢT QUỸ GIỜ'
              : ev.type === 'OVERTIME'
                ? 'TĂNG CA (>100%)'
                : ev.type === 'ROLLOVER'
                  ? 'DỜI NGÀY'
                  : 'CHUYỂN MÁY';
          const eRow: any[] = [
            typeLabel,
            ev.model,
            ev.partName,
            ev.machine,
            `${ev.fromDate} -> ${ev.toDate}`,
            ev.qty,
            ev.detail
          ];
          while (eRow.length < 5 + dayDates.length) eRow.push('');
          merges.push({ s: { r: currentRowIdx, c: 6 }, e: { r: currentRowIdx, c: 9 } });
          wsData.push(eRow);
          currentRowIdx++;
        });
        eventRowsEnd = currentRowIdx - 1;
      }
    }

    const ws = XLSX.utils.aoa_to_sheet(wsData);
    ws['!merges'] = merges;

    // Set Column Widths (Generously sized so no component names or formulas are ever truncated!)
    ws['!cols'] = [
      { wch: 20 }, // Model / Tên máy
      { wch: 52 }, // Tên linh kiện
      { wch: 22 }, // Định mức / Lý do
      { wch: 16 }, // Hệ số quy đổi
      { wch: 16 }, // Tồn line
      ...dayDates.map(() => ({ wch: 30 })) // Date columns
    ];

    ws['!rows'] = [
      { hpt: 24 }, // Row 0: Tổng sản phẩm chưa quy đổi
      { hpt: 24 }, // Row 1: Tổng sản phẩm quy đổi / ngày
      { hpt: 24 }, // Row 2: Tổng số người định biên
      { hpt: 24 }, // Row 3: NLSX dây chuyền 8h
      { hpt: 24 }, // Row 4: KHSX/NLSX
      { hpt: 24 }, // Row 5: Số giờ cần hoàn thành KHSX
      { hpt: 30 }, // Row 6: Title & Day of week
      { hpt: 26 }, // Row 7: Column Headers
      ...Array.from({ length: Math.max(0, wsData.length - 8) }).map(() => ({ hpt: 24 }))
    ];

    // Styling all cells
    const range = XLSX.utils.decode_range(ws['!ref'] || 'A1:A1');

    for (let R = 0; R <= range.e.r; ++R) {
      for (let C = 0; C <= range.e.c; ++C) {
        const cellAddress = XLSX.utils.encode_cell({ r: R, c: C });
        if (!ws[cellAddress]) ws[cellAddress] = { t: 's', v: '' };

        const isDateCol = C >= 5;
        let dateObj: Date | null = null;
        let isPastDate = false;
        let isTodayDate = false;
        let isSundayDate = false;

        if (isDateCol && dayDates[C - 5]) {
          dateObj = dayDates[C - 5];
          isPastDate = dateObj < startOfDay(baseDate);
          isTodayDate = isSameDay(dateObj, baseDate);
          isSundayDate = dateObj.getDay() === 0;
        }

        if (R >= 0 && R <= 5) {
          const isLabelCell = C < 5;
          let footerBg = 'F2F2F2';
          if (R === 0) footerBg = 'E2EFDA';
          else if (R === 1) footerBg = 'C6E0B4';
          else if (R === 2) footerBg = 'FFF2CC';
          else if (R === 3) footerBg = 'FFE699';
          else if (R === 4) footerBg = 'E8E5F8';
          else if (R === 5) footerBg = 'FCE4D6';

          ws[cellAddress].s = {
            font: { bold: true, sz: 10, color: { rgb: '000000' } },
            fill: { fgColor: { rgb: footerBg } },
            alignment: { horizontal: isLabelCell ? 'left' : 'center', vertical: 'center' },
            border: borderStyle
          };
        } else if (R === 6) {
          if (C < 5) {
            ws[cellAddress].s = {
              font: { bold: true, sz: 12, color: { rgb: '000000' } },
              fill: { fgColor: { rgb: 'B4C6E7' } },
              alignment: { horizontal: 'center', vertical: 'center' },
              border: borderStyle
            };
          } else {
            let headerBg = 'FFFF00';
            let fontColor = isSundayDate ? 'FF0000' : '000000';

            if (isPastDate) {
              headerBg = 'FCE4D6';
              fontColor = isSundayDate ? 'D32F2F' : '4A5568';
            } else if (isTodayDate) {
              headerBg = 'FEF08A';
              fontColor = '000000';
            }

            ws[cellAddress].s = {
              font: { bold: true, sz: 10, color: { rgb: fontColor } },
              fill: { fgColor: { rgb: headerBg } },
              alignment: { horizontal: 'center', vertical: 'center' },
              border: borderStyle
            };
          }
        } else if (R === 7) {
          if (C < 5) {
            const isTonLine = C === 4;
            const isHsqd = C === 3;
            ws[cellAddress].s = {
              font: { bold: true, sz: 11, color: isTonLine ? { rgb: 'D32F2F' } : isHsqd ? { rgb: '1E3A8A' } : { rgb: '000000' } },
              fill: { fgColor: { rgb: isHsqd ? 'E0E7FF' : 'FFFF00' } },
              alignment: { horizontal: 'center', vertical: 'center' },
              border: borderStyle
            };
          } else {
            let headerBg = 'FFFF00';
            let fontColor = isSundayDate ? 'FF0000' : '000000';

            if (isPastDate) {
              headerBg = 'FCE4D6';
              fontColor = isSundayDate ? 'D32F2F' : '4A5568';
            } else if (isTodayDate) {
              headerBg = 'FEF08A';
              fontColor = '000000';
            }

            ws[cellAddress].s = {
              font: { bold: true, sz: 10, color: { rgb: fontColor } },
              fill: { fgColor: { rgb: headerBg } },
              alignment: { horizontal: 'center', vertical: 'center' },
              border: borderStyle
            };
          }
        } else if (R <= dataEndRowIdx) {
          if (C === 0) {
            ws[cellAddress].s = {
              font: { bold: true, sz: 10, color: { rgb: '000000' } },
              alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
              border: borderStyle
            };
          } else if (C === 1) {
            ws[cellAddress].s = {
              font: { sz: 10, color: { rgb: '000000' } },
              alignment: { horizontal: 'left', vertical: 'center', wrapText: true },
              border: borderStyle
            };
          } else if (C === 2) {
            ws[cellAddress].s = {
              font: { sz: 10, color: { rgb: '000000' } },
              alignment: { horizontal: 'center', vertical: 'center' },
              border: borderStyle
            };
          } else if (C === 3) {
            ws[cellAddress].s = {
              font: { bold: true, sz: 10, color: { rgb: '1E3A8A' } },
              alignment: { horizontal: 'center', vertical: 'center' },
              border: borderStyle
            };
          } else if (C === 4) {
            const cellVal = ws[cellAddress].v;
            const hasInv = typeof cellVal === 'number' && cellVal > 0;
            ws[cellAddress].s = {
              font: { sz: 10, bold: hasInv, color: hasInv ? { rgb: '1B5E20' } : { rgb: '000000' } },
              alignment: { horizontal: 'center', vertical: 'center' },
              border: borderStyle
            };
          } else {
            const cellKey = `${R}_${C}`;
            const meta = cellMetaMatrix[cellKey];

            if (meta?.isBrokenMachine) {
              ws[cellAddress].s = {
                font: { bold: true, sz: 10, color: { rgb: '991B1B' } },
                fill: { fgColor: { rgb: 'FEE2E2' } },
                alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
                border: borderStyle
              };
            } else if (meta?.isCoveredFull) {
              ws[cellAddress] = {
                t: 's',
                v: meta.displayVal,
                s: {
                  font: { bold: true, sz: 10, color: { rgb: 'D32F2F' } },
                  fill: { fgColor: { rgb: 'FFEBEE' } },
                  alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
                  border: borderStyle
                }
              };
            } else if (meta?.isPartialDeducted) {
              ws[cellAddress] = {
                t: 's',
                v: meta.displayVal,
                s: {
                  font: { bold: true, sz: 10, color: { rgb: '78350F' } },
                  fill: { fgColor: { rgb: meta.isCapacityRollover ? 'FED7AA' : 'FEF08A' } },
                  alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
                  border: borderStyle
                }
              };
            } else if (meta?.isCapacityOverload || meta?.isCapacityRollover) {
              ws[cellAddress].s = {
                font: { bold: true, sz: 10, color: { rgb: meta.isCapacityOverload ? '991B1B' : '9A3412' } },
                fill: { fgColor: { rgb: meta.isCapacityOverload ? 'FECACA' : 'FFEDD5' } },
                alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
                border: borderStyle
              };
            } else {
              const cellVal = ws[cellAddress].v;
              const hasVal = cellVal !== '' && cellVal !== undefined;

              let cellBg: string | undefined = undefined;
              if (isPastDate) {
                cellBg = 'FFF8F5';
              } else if (isTodayDate) {
                cellBg = 'FEFCE8';
              }

              ws[cellAddress].s = {
                font: { bold: hasVal, sz: 10, color: { rgb: '000000' } },
                fill: cellBg ? { fgColor: { rgb: cellBg } } : undefined,
                alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
                border: borderStyle
              };
            }
          }
        } else if (R === machineSectionStartRow) {
          if (C <= Math.max(8, 4 + dayDates.length)) {
            ws[cellAddress].s = {
              font: { bold: true, sz: 11, color: { rgb: 'FFFFFF' } },
              fill: { fgColor: { rgb: '1E293B' } },
              alignment: { horizontal: 'left', vertical: 'center' },
              border: borderStyle
            };
          }
        } else if (R === machineHeaderRow || R === eventHeaderRow) {
          const isRelevantCol = R === machineHeaderRow || C <= 9;
          if (isRelevantCol) {
            ws[cellAddress].s = {
              font: { bold: true, sz: 10, color: { rgb: '0F172A' } },
              fill: { fgColor: { rgb: R === eventHeaderRow ? 'FDE68A' : 'DBEAFE' } },
              alignment: { horizontal: 'center', vertical: 'center' },
              border: borderStyle
            };
          }
        } else if (machineRowsStart >= 0 && R >= machineRowsStart && R <= machineRowsEnd) {
          const statusVal = String(ws[XLSX.utils.encode_cell({ r: R, c: 1 })]?.v || '');
          const isBrokenRow = statusVal.includes('Hư');
          ws[cellAddress].s = {
            font: { bold: C === 0 || (isBrokenRow && C <= 2), sz: 10, color: { rgb: isBrokenRow && C <= 2 ? '991B1B' : '0F172A' } },
            fill: { fgColor: { rgb: isBrokenRow ? 'FEF2F2' : 'FFFFFF' } },
            alignment: { horizontal: C === 0 || C === 2 ? 'left' : 'center', vertical: 'center', wrapText: true },
            border: borderStyle
          };
        } else if (machineSummaryRow >= 0 && R === machineSummaryRow) {
          ws[cellAddress].s = {
            font: { bold: true, sz: 10, color: { rgb: '1E3A8A' } },
            fill: { fgColor: { rgb: 'EFF6FF' } },
            alignment: { horizontal: C === 0 ? 'left' : 'center', vertical: 'center', wrapText: true },
            border: borderStyle
          };
        } else if (eventRowsStart >= 0 && R >= eventRowsStart && R <= eventRowsEnd && C <= 9) {
          const typeVal = String(ws[XLSX.utils.encode_cell({ r: R, c: 0 })]?.v || '');
          const isAlert = typeVal === 'MÁY HƯ' || typeVal === 'VƯỢT QUỸ GIỜ';
          ws[cellAddress].s = {
            font: { bold: C === 0, sz: 10, color: { rgb: isAlert ? '991B1B' : '9A3412' } },
            fill: { fgColor: { rgb: isAlert ? 'FEE2E2' : 'FFF7ED' } },
            alignment: { horizontal: C === 0 || C === 4 || C === 5 ? 'center' : 'left', vertical: 'center', wrapText: true },
            border: borderStyle
          };
        }
      }
    }

    XLSX.utils.book_append_sheet(wb, ws, stageInfo.sheetName);
  });

  const fileDateStr = format(baseDate, 'yyyyMMdd');
  XLSX.writeFile(wb, `KeHoach_SanXuat_ChiTiet_${fileDateStr}.xlsx`);
};
