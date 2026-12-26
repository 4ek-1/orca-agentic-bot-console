import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SWARM_MAX,
  SWARM_MIN,
  MAX_BACKUPS,
  type BlockedRule,
  type Choice,
  type DepartmentMeta,
  type OptionsPayload,
  type Profile,
  type Settings,
  type WarningItem,
} from './types';

function isObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeForCompare(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInside(child: string, root: string): boolean {
  const normalizedChild = normalizeForCompare(child);
  const normalizedRoot = normalizeForCompare(root);
  if (normalizedChild === normalizedRoot) return true;
  const prefix = normalizedRoot.endsWith(path.sep) ? normalizedRoot : normalizedRoot + path.sep;
  return normalizedChild.startsWith(prefix);
}

/**
 * แปลง spelling ให้ตรงกับที่ Windows ใช้จริงก่อนจำแนกชนิด path:
 * Win32 มอง `/` และ `\` เป็นตัวคั่นเดียวกัน ดังนั้น `\\`, `//`, `\/` และ `/\`
 * ล้วนกลายเป็น UNC/device path หลัง normalize — ต้องจำแนกบน spelling นี้ก่อนแตะ filesystem
 */
function normalizedPathSpelling(value: string): string {
  return process.platform === 'win32' ? value.replace(/\//g, '\\') : value;
}

function isUncOrDeviceSpelling(value: string): boolean {
  if (process.platform === 'win32') return normalizedPathSpelling(value).startsWith('\\\\');
  return value.startsWith('//');
}

function realRoot(root: string): string {
  try {
    return fs.realpathSync(root);
  } catch {
    return path.resolve(root);
  }
}

function resolveRealPathClimbing(target: string): string {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    const parent = path.dirname(resolved);
    if (parent === resolved) return resolved;
    return path.join(resolveRealPathClimbing(parent), path.basename(resolved));
  }
}

/** โฟลเดอร์ที่อนุญาตให้อ่านไฟล์ JSON ภายนอก: ~/.orca, DATA_DIR และ ORCA_CONSOLE_ALLOWED_READ_ROOTS */
export function getAllowedReadRoots(dataDir: string): string[] {
  const roots = [path.join(os.homedir(), '.orca'), path.resolve(dataDir)];
  const extra = process.env.ORCA_CONSOLE_ALLOWED_READ_ROOTS;
  if (extra) {
    for (const part of extra.split(path.delimiter)) {
      if (part.trim()) roots.push(path.resolve(part.trim()));
    }
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const root of roots) {
    const key = normalizeForCompare(root);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(root);
  }
  return result;
}

/**
 * ตรวจ path ไฟล์ JSON ที่จะอ่านจากภายนอก:
 * ปฏิเสธ null byte, UNC (`\\...`, `//...`), device path (`\\?\...`, `\\.\...`),
 * นามสกุลที่ไม่ใช่ .json และ path ที่ realpath หลุดออกนอก allowed roots (symlink escape)
 */
export function validateAllowedReadPath(
  inputPath: string,
  allowedRoots: string[],
  opts: { mustExist?: boolean } = {},
): string {
  if (typeof inputPath !== 'string' || !inputPath.trim()) {
    throw new Error('พาธไฟล์ไม่ถูกต้อง');
  }
  // Canonicalize spelling ก่อนจำแนกชนิด path: ช่องว่างหัว/ท้ายต้องไม่หลุดไปถึง filesystem lookup
  const candidate = inputPath.trim();
  if (candidate.includes('\0')) {
    throw new Error('พาธไฟล์ไม่ถูกต้อง');
  }
  // จำแนกบน spelling แบบ Windows (ตัดช่องว่าง + สลับ `/`→`\`) เพื่อกัน `\/` และ `/\` ที่ Win32 มองเป็น UNC
  if (isUncOrDeviceSpelling(candidate)) {
    throw new Error('ไม่อนุญาตให้อ่านไฟล์จากเครือข่าย (UNC) หรือ device path');
  }
  if (!/\.json$/i.test(candidate)) {
    throw new Error('อนุญาตให้อ่านเฉพาะไฟล์ .json เท่านั้น');
  }
  // ปฏิเสธ `..` ทุก segment: แม้ path ที่ resolve แล้วอาจยังอยู่ใน root แต่การ
  // เดินถอยหลังเป็นสัญญาณของการพยายามหลบ containment/extension check
  if (candidate.split(/[\\/]+/).some((segment) => segment === '..')) {
    throw new Error('พาธไฟล์ต้องไม่อยู่ในรูปแบบที่มี ..');
  }
  const resolved = path.resolve(candidate);
  // ตรวจ spelling ที่จะถูกนำไป resolve จริงอีกครั้ง (defense in depth) ก่อนเรียก realpath
  if (isUncOrDeviceSpelling(resolved)) {
    throw new Error('ไม่อนุญาตให้อ่านไฟล์จากเครือข่าย (UNC) หรือ device path');
  }
  let real: string;
  if (opts.mustExist) {
    try {
      real = fs.realpathSync(resolved);
    } catch {
      throw new Error('ไม่พบไฟล์ที่ระบุ');
    }
  } else {
    real = resolveRealPathClimbing(resolved);
  }
  const roots = Array.isArray(allowedRoots) ? allowedRoots.filter((root) => typeof root === 'string' && root) : [];
  if (!roots.length) throw new Error('ยังไม่ได้กำหนดโฟลเดอร์ที่อนุญาตให้อ่าน');
  if (!roots.some((root) => isInside(real, realRoot(root)))) {
    throw new Error('ไม่อนุญาตให้อ่านไฟล์นอกโฟลเดอร์ที่กำหนด');
  }
  // The canonical target (after following symlinks/junctions) must still be a
  // `.json` file: a `*.json` symlink pointing at an arbitrary file must never
  // smuggle another format past the extension gate.
  if (!/\.json$/i.test(real)) {
    throw new Error('อนุญาตให้อ่านเฉพาะไฟล์ .json เท่านั้น');
  }
  return real;
}

function sanitizeStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && Boolean(item)) : [];
}

/** คัดเฉพาะฟิลด์ที่อนุญาตจาก departments.json ของซันเดย์ (ไม่คืนฟิลด์แปลกปลอม) */
export function sanitizeOptionsPayload(raw: unknown): OptionsPayload {
  if (!isObject(raw) || !isObject(raw.optionsByProvider) || !isObject(raw.departments)) {
    throw new Error('ไฟล์ตัวเลือกต้องมี optionsByProvider และ departments');
  }
  const optionsByProvider: Record<string, any> = {};
  for (const [providerId, value] of Object.entries(raw.optionsByProvider)) {
    if (!isObject(value)) continue;
    const models: Array<Record<string, any>> = [];
    if (Array.isArray(value.models)) {
      for (const model of value.models) {
        if (!isObject(model) || typeof model.id !== 'string' || !model.id) continue;
        const clean: Record<string, any> = { id: model.id };
        if (Array.isArray(model.efforts)) clean.efforts = sanitizeStringList(model.efforts);
        if (typeof model.defaultEffort === 'string') clean.defaultEffort = model.defaultEffort;
        if (typeof model.slugPattern === 'string' && model.slugPattern) clean.slugPattern = model.slugPattern;
        models.push(clean);
      }
    }
    const clean: Record<string, any> = {
      label: typeof value.label === 'string' ? value.label : providerId,
      agentIds: sanitizeStringList(value.agentIds),
      models,
    };
    if (typeof value.note === 'string') clean.note = value.note;
    optionsByProvider[providerId] = clean;
  }
  const departments: Record<string, any> = {};
  for (const [key, value] of Object.entries(raw.departments)) {
    if (!isObject(value)) continue;
    const selected = isObject(value.selected)
      ? {
          agent: typeof value.selected.agent === 'string' ? value.selected.agent : '',
          model: typeof value.selected.model === 'string' ? value.selected.model : '',
          effort: typeof value.selected.effort === 'string' ? value.selected.effort : '',
        }
      : undefined;
    const clean: Record<string, any> = {
      label: typeof value.label === 'string' ? value.label : key,
      bot: typeof value.bot === 'string' ? value.bot : null,
      notes: typeof value.notes === 'string' ? value.notes : '',
    };
    if (selected) clean.selected = selected;
    departments[key] = clean;
  }
  return { optionsByProvider, departments };
}

export function duplicateChoice(items: Choice[]): boolean {
  const keys = items.map((item) => [item.provider, item.agent, item.model, item.effort].join('\0'));
  return new Set(keys).size !== keys.length;
}

export function isBlocked(choice: Choice, rules: BlockedRule[]): BlockedRule | null {
  for (const rule of rules || []) {
    if (!rule || typeof rule.provider !== 'string') continue;
    if (rule.provider.toLowerCase() !== choice.provider.toLowerCase()) continue;
    if (rule.model !== '*' && rule.model !== choice.model) continue;
    if (rule.effort !== '*' && rule.effort !== choice.effort) continue;
    return rule;
  }
  return null;
}

/** ประกอบ model slug จริงสำหรับ `orca orchestration worker-start --model` */
export function resolveModelSlug(choice: Choice, options: any): string {
  const provider = options?.optionsByProvider?.[choice.provider];
  const model = Array.isArray(provider?.models) ? provider.models.find((entry: any) => entry.id === choice.model) : null;
  if (model && typeof model.slugPattern === 'string' && model.slugPattern) {
    let slug = model.slugPattern.replace(/\{effort\}/g, choice.effort);
    if (!choice.effort) slug = slug.replace(/[-_/]+$/, '');
    return slug;
  }
  if (choice.model.includes('/')) return choice.effort ? `${choice.model}-${choice.effort}` : choice.model;
  return choice.effort ? `${choice.model}-${choice.effort}` : choice.model;
}

function assertChoice(choice: Choice, label: string): void {
  if (!isObject(choice)
    || typeof choice.provider !== 'string' || !choice.provider
    || typeof choice.agent !== 'string' || !choice.agent
    || typeof choice.model !== 'string' || !choice.model
    || typeof choice.effort !== 'string') {
    throw new Error(`ข้อมูลตัวเลือกใน ${label} ไม่ถูกต้อง`);
  }
}

function assertChoiceList(value: unknown, label: string): asserts value is Choice[] {
  if (!Array.isArray(value)) throw new Error(`รายการ ${label} ไม่ถูกต้อง`);
  if (value.length > MAX_BACKUPS + 1) {
    throw new Error('เลือกตัวเลือกได้สูงสุด 11 รายการ (หลัก 1 + สำรอง 10)');
  }
  for (const choice of value) assertChoice(choice, label);
  if (duplicateChoice(value)) throw new Error('เลือกตัวเลือกซ้ำในแผนกเดียวกันไม่ได้');
}

/** One profile-id layout rule shared by validation, migration and persistence. */
export function isValidProfileIdLayout(value: unknown): boolean {
  return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
}

/**
 * ตรวจค่าที่ **ระบุมาชัดเจน** ก่อน migrate/default (กันค่าเกินขอบเขตถูกแทนที่ด้วยค่าเริ่มต้นเงียบๆ)
 * ฟิลด์ที่ไม่มี (legacy) ปล่อยให้ migration เติมค่าเริ่มต้นตามปกติ
 */
export function validateProfileInput(raw: unknown): void {
  if (!isObject(raw)) throw new Error('ข้อมูลโปรไฟล์ไม่ถูกต้อง');
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 2) throw new Error('โปรไฟล์ต้องเป็น schemaVersion 2');
  if (raw.id !== undefined && !isValidProfileIdLayout(raw.id)) {
    throw new Error('รหัสโปรไฟล์ไม่ถูกต้อง');
  }
  if (raw.name !== undefined && (typeof raw.name !== 'string' || !raw.name.trim())) {
    throw new Error('กรุณาตั้งชื่อโปรไฟล์');
  }
  if (!isObject(raw.departments)) throw new Error('ข้อมูลแผนกในโปรไฟล์ไม่ถูกต้อง');
  if (raw.blocked !== undefined && !Array.isArray(raw.blocked)) throw new Error('รายการห้ามใช้ของโปรไฟล์ไม่ถูกต้อง');

  for (const [key, dept] of Object.entries(raw.departments)) {
    if (!isObject(dept)) throw new Error(`ข้อมูลแผนก ไม่ถูกต้อง`);
    if (dept.workers !== undefined) assertChoiceList(dept.workers, 'workers');
    if (dept.reviewers !== undefined) assertChoiceList(dept.reviewers, 'reviewers');
    if (dept.reviewersEnabled !== undefined && typeof dept.reviewersEnabled !== 'boolean') {
      throw new Error(`ค่า reviewersEnabled ไม่ถูกต้อง`);
    }
    if (dept.coordinatorFallback !== undefined && typeof dept.coordinatorFallback !== 'boolean') {
      throw new Error(`ค่า coordinatorFallback ไม่ถูกต้อง`);
    }
    // S-F1: the optional profile-stored bot binding is internal. Validate it
    // here; migration trims/bounds it and response serializers never echo it.
    for (const field of ['bot', 'botName'] as const) {
      const value = (dept as Record<string, unknown>)[field];
      if (value !== undefined && value !== null
        && (typeof value !== 'string' || value.length > 200)) {
        throw new Error(`ข้อมูล ${field} ไม่ถูกต้อง`);
      }
    }

    if (dept.escalation !== undefined) {
      const escalation = dept.escalation;
      if (!isObject(escalation)) throw new Error(`ข้อมูลการยกระดับของแผนก ไม่ถูกต้อง`);
      if (escalation.enabled !== undefined && typeof escalation.enabled !== 'boolean') {
        throw new Error('ค่าเปิด/ปิดการยกระดับไม่ถูกต้อง');
      }
      if (escalation.failThreshold !== undefined
        && (!Number.isInteger(escalation.failThreshold) || escalation.failThreshold < 1 || escalation.failThreshold > 10)) {
        throw new Error('จำนวนรอบก่อนยกระดับต้องเป็นจำนวนเต็ม 1..10');
      }
      if (escalation.strategy !== undefined && escalation.strategy !== 'increase_effort' && escalation.strategy !== 'fallback_list') {
        throw new Error('กลยุทธ์การยกระดับไม่ถูกต้อง');
      }
      if (escalation.maxEffort !== undefined && typeof escalation.maxEffort !== 'string') {
        throw new Error('ค่า effort สูงสุดไม่ถูกต้อง');
      }
      if (escalation.returnToDesignOnFailure !== undefined && typeof escalation.returnToDesignOnFailure !== 'boolean') {
        throw new Error('ค่าส่งกลับแก้แบบเมื่อยกระดับไม่สำเร็จไม่ถูกต้อง');
      }
      if (escalation.escalationWorkers !== undefined) {
        assertChoiceList(escalation.escalationWorkers, 'escalation workers');
      }
    }

    if (dept.swarm !== undefined) {
      const swarm = dept.swarm;
      if (!isObject(swarm)) throw new Error(`ข้อมูล Swarm ไม่ถูกต้อง`);
      if (swarm.enabled !== undefined && typeof swarm.enabled !== 'boolean') throw new Error('ค่าเปิด/ปิด Swarm ไม่ถูกต้อง');
      if (swarm.maxWorkers !== undefined
        && (!Number.isInteger(swarm.maxWorkers) || swarm.maxWorkers < SWARM_MIN || swarm.maxWorkers > SWARM_MAX)) {
        throw new Error('จำนวน worker ของ Swarm ต้องเป็นจำนวนเต็ม 2..5');
      }
      if (swarm.reviewerRatio !== undefined && swarm.reviewerRatio !== '1:1') {
        throw new Error('สัดส่วนคนตรวจต้องเป็น 1:1');
      }
      if (swarm.quotaGuardMinRemainingPercent !== undefined
        && (!Number.isInteger(swarm.quotaGuardMinRemainingPercent)
          || swarm.quotaGuardMinRemainingPercent < 0
          || swarm.quotaGuardMinRemainingPercent > 90)) {
        throw new Error('เกณฑ์กันโควตาต้องเป็นจำนวนเต็ม 0..90');
      }
    }

    if (dept.autoPick !== undefined) {
      if (!isObject(dept.autoPick)) throw new Error(`ข้อมูล Auto-pick ไม่ถูกต้อง`);
      if (dept.autoPick.enabled !== undefined && typeof dept.autoPick.enabled !== 'boolean') {
        throw new Error(`ค่า Auto-pick ไม่ถูกต้อง`);
      }
    }
    if (dept.blocked !== undefined && !Array.isArray(dept.blocked)) {
      throw new Error(`รายการห้ามใช้ของแผนก ไม่ถูกต้อง`);
    }
  }
}

/** ตรวจ Schema v2 + กฎ 11 ตัว/ห้ามซ้ำ + ขอบเขต escalation/swarm/quotaGuard */
export function validateProfile(profile: Profile): void {
  validateProfileInput(profile);
  if (!isObject(profile)) throw new Error('ข้อมูลโปรไฟล์ไม่ถูกต้อง');
  if (profile.schemaVersion !== 2) throw new Error('โปรไฟล์ต้องเป็น schemaVersion 2');
  if (!isValidProfileIdLayout(profile.id)) throw new Error('รหัสโปรไฟล์ไม่ถูกต้อง');
  if (typeof profile.name !== 'string' || !profile.name.trim()) throw new Error('กรุณาตั้งชื่อโปรไฟล์');
  if (!isObject(profile.departments)) throw new Error('ข้อมูลแผนกในโปรไฟล์ไม่ถูกต้อง');
  if (profile.blocked !== undefined && !Array.isArray(profile.blocked)) throw new Error('รายการห้ามใช้ของโปรไฟล์ไม่ถูกต้อง');

  for (const [key, dept] of Object.entries(profile.departments)) {
    if (!isObject(dept)) throw new Error(`ข้อมูลแผนก ไม่ถูกต้อง`);
    const lists: Array<[string, Choice[]]> = [
      ['workers', dept.workers],
      ['reviewers', dept.reviewers],
      ['escalation.escalationWorkers', dept.escalation?.escalationWorkers],
    ];
    for (const [label, list] of lists) {
      if (!Array.isArray(list)) throw new Error(`รายการ ${label} ไม่ถูกต้อง`);
      if (list.length > MAX_BACKUPS + 1) {
        throw new Error('เลือกตัวเลือกได้สูงสุด 11 รายการ (หลัก 1 + สำรอง 10)');
      }
      for (const choice of list) assertChoice(choice, label);
      if (duplicateChoice(list)) throw new Error('เลือกตัวเลือกซ้ำในแผนกเดียวกันไม่ได้');
    }
    if (!isObject(dept.escalation)) throw new Error(`ข้อมูลการยกระดับของแผนก ไม่ถูกต้อง`);
    const failThreshold = dept.escalation.failThreshold;
    if (!Number.isInteger(failThreshold) || failThreshold < 1 || failThreshold > 10) {
      throw new Error('จำนวนรอบก่อนยกระดับต้องเป็นจำนวนเต็ม 1..10');
    }
    if (dept.escalation.strategy !== 'increase_effort' && dept.escalation.strategy !== 'fallback_list') {
      throw new Error('กลยุทธ์การยกระดับไม่ถูกต้อง');
    }
    if (typeof dept.escalation.maxEffort !== 'string') throw new Error('ค่า effort สูงสุดไม่ถูกต้อง');
    if (!isObject(dept.swarm)) throw new Error(`ข้อมูล Swarm ไม่ถูกต้อง`);
    if (!Number.isInteger(dept.swarm.maxWorkers) || dept.swarm.maxWorkers < SWARM_MIN || dept.swarm.maxWorkers > SWARM_MAX) {
      throw new Error('จำนวน worker ของ Swarm ต้องเป็นจำนวนเต็ม 2..5');
    }
    if (dept.swarm.reviewerRatio !== '1:1') throw new Error('สัดส่วนคนตรวจต้องเป็น 1:1');
    const guard = dept.swarm.quotaGuardMinRemainingPercent;
    if (!Number.isInteger(guard) || guard < 0 || guard > 90) {
      throw new Error('เกณฑ์กันโควตาต้องเป็นจำนวนเต็ม 0..90');
    }
    if (!isObject(dept.autoPick) || typeof dept.autoPick.enabled !== 'boolean') {
      throw new Error(`ข้อมูล Auto-pick ไม่ถูกต้อง`);
    }
    if (!Array.isArray(dept.blocked)) throw new Error(`รายการห้ามใช้ของแผนก ไม่ถูกต้อง`);
  }
}

function modelExists(choice: Choice, options: any): boolean {
  const provider = options?.optionsByProvider?.[choice.provider];
  if (!provider) return false;
  if (!Array.isArray(provider.agentIds) || !provider.agentIds.includes(choice.agent)) return false;
  const model = Array.isArray(provider.models) ? provider.models.find((entry: any) => entry.id === choice.model) : null;
  if (!model) return false;
  if (Array.isArray(model.efforts) && model.efforts.length) return model.efforts.includes(choice.effort);
  return choice.effort === '';
}

/**
 * Values the response projection can synthesize for external data it cannot
 * verify. They are display placeholders, never selectable configuration, so a
 * client that posts a scrubbed state/preview row back must be rejected.
 */
const DISPLAY_PLACEHOLDER_RE = /^(?:agent|provider_[a-f0-9]{8}|model_[a-f0-9]{8})$/;

/**
 * Rejects a profile that carries a provider/agent/model/effort value the real
 * options file does not offer. This runs *before* any write, so a state-scrubbed
 * choice (`agent`, `provider_...`, `model_...`) can never be persisted as real
 * configuration. Messages name the field label only, never a raw department key.
 *
 * Display placeholders are rejected *before* catalog membership, so a raw
 * options file that happens to contain one cannot make the server disagree with
 * the client, which never offers them. When the catalog cannot be loaded nothing
 * can be proven selectable, so this fails closed instead of accepting any value
 * that merely looks unlike a placeholder.
 */
export function assertSelectableProfileChoices(profile: Profile, options: OptionsPayload | null): void {
  const catalog = options && isObject(options.optionsByProvider) ? options.optionsByProvider : null;
  const selectable = (choice: Record<string, any>): boolean => {
    const provider = catalog?.[choice.provider];
    if (!isObject(provider)) return false;
    if (!Array.isArray(provider.agentIds) || !provider.agentIds.includes(choice.agent)) return false;
    const model = Array.isArray(provider.models)
      ? provider.models.find((entry: any) => isObject(entry) && entry.id === choice.model)
      : null;
    if (!model) return false;
    // An empty effort is the documented "unspecified" option; a non-empty one
    // must be one the real model offers.
    if (typeof choice.effort === 'string' && choice.effort) {
      const efforts = Array.isArray(model.efforts) ? model.efforts : [];
      if (!efforts.includes(choice.effort)) return false;
    }
    return true;
  };
  const checkList = (list: unknown, label: string): void => {
    if (!Array.isArray(list)) return;
    for (const choice of list) {
      if (!isObject(choice)) continue;
      const message = `ตัวเลือกใน ${label} ไม่ตรงกับรายการที่เลือกได้`;
      if (DISPLAY_PLACEHOLDER_RE.test(String(choice.agent))
        || DISPLAY_PLACEHOLDER_RE.test(String(choice.provider))
        || DISPLAY_PLACEHOLDER_RE.test(String(choice.model))) {
        throw new Error(message);
      }
      // Without a usable catalog selectability cannot be established; fail closed.
      if (!catalog || !selectable(choice)) throw new Error(message);
    }
  };
  for (const dept of Object.values(profile.departments || {})) {
    if (!isObject(dept)) continue;
    checkList(dept.workers, 'workers');
    checkList(dept.reviewers, 'reviewers');
    checkList(isObject(dept.escalation) ? dept.escalation.escalationWorkers : undefined, 'escalation workers');
  }
}

/** คำเตือน 5 กรณี (เตือนไม่บังคับ — saveProfile ยังต้องผ่าน) */
export function evaluateWarnings(
  profile: Profile,
  settings: Settings,
  options: any,
  _departmentList?: DepartmentMeta[] | Record<string, unknown>,
): WarningItem[] {
  if (!isObject(options)) {
    return [{ code: 'options-unreadable', message: 'อ่านไฟล์รายการตัวเลือกไม่ได้ จึงตรวจคำเตือนไม่ได้' }];
  }
  const result: WarningItem[] = [];
  const seen = new Set<string>();
  const push = (code: WarningItem['code'], message: string, departmentKey?: string) => {
    const key = `${code}\0${departmentKey || ''}\0${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    result.push(departmentKey ? { code, message, departmentKey } : { code, message });
  };

  for (const [key, dept] of Object.entries(profile.departments || {})) {
    const primaryWorker = dept.workers?.[0];
    if (primaryWorker && primaryWorker.provider === settings.coordinatorProvider) {
      push('coordinator-provider', 'ตัวหลักของคนทำอยู่ค่ายเดียวกับผู้ประสาน', key);
    }
    if (dept.reviewersEnabled && dept.reviewers?.[0] && primaryWorker
      && dept.reviewers[0].provider === primaryWorker.provider) {
      push('reviewer-same-provider', 'ตัวหลักของคนตรวจอยู่ค่ายเดียวกับคนทำ', key);
    }
    const rules = [
      ...(settings.globalBlocked || []),
      ...(profile.blocked || []),
      ...(dept.blocked || []),
    ];
    const choices = [
      ...(dept.workers || []),
      ...(dept.reviewersEnabled ? dept.reviewers || [] : []),
      ...(dept.escalation?.escalationWorkers || []),
    ];
    for (const choice of choices) {
      if (!modelExists(choice, options)) {
        push('missing-model', `ตัวเลือก ${choice.provider}/${choice.model} (${choice.effort || 'ไม่มี effort'}) ไม่มีในรายการล่าสุดแล้ว`, key);
      }
      const rule = isBlocked(choice, rules);
      if (rule) {
        push('blocked', `ตัวเลือก ${choice.provider}/${choice.model} อยู่ในรายการห้ามใช้${rule.reason ? `: ${rule.reason}` : ''}`, key);
      }
    }
    if (dept.swarm?.enabled && (!dept.reviewersEnabled || !dept.reviewers?.length)) {
      push('swarm-without-reviewers', 'เปิด Swarm แต่ยังไม่ได้เปิดคนตรวจ 1:1', key);
    }
  }
  return result;
}
