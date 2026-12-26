import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

interface DepartmentCard {
  render(app: any, key: string): string;
  summaryText(dept: any, lang: 'en' | 'th'): string;
  SWARM_POLICY: Record<'en' | 'th', Record<string, any>>;
  bind(root: any, app: any): void;
}

const projectRoot = path.resolve(__dirname, '..');
const localRequire = createRequire(__filename);

// The card only uses this collaborator for choice-list markup and for
// candidate list edits. Keep the stub rich enough for both.
(globalThis as any).OrcaChoiceList = {
  providers: () => ['claude'],
  agents: () => ['claude'],
  models: () => [{ id: 'opus', efforts: ['high'] }],
  efforts: () => ['low', 'medium', 'high'],
  defaultsFor: () => ({ provider: 'claude', agent: 'claude', model: 'opus', effort: 'high' }),
  duplicateIndex: (items: any[], candidate: any, skip: number) =>
    items.findIndex((item, index) =>
      index !== skip && item.provider === candidate.provider &&
      item.agent === candidate.agent && item.model === candidate.model &&
      item.effort === candidate.effort),
  render: () => '<div data-choice-list-stub></div>'
};

localRequire(path.join(projectRoot, 'public', 'components', 'department-card.js'));
const card = (globalThis as any).OrcaDepartmentCard as DepartmentCard;
assert.equal(typeof card.render, 'function', 'department card must render');

const COPY = {
  en: {
    coordinatorFallback: 'When the department has no eligible option, the launcher checks Friday’s list for the same role, then checks the options catalog in remaining-quota order with effort capped at medium.',
    escalationWorkers: 'At the failed-round threshold, the launcher picks the first eligible worker in this list. An empty list raises effort on the same model.',
    returnDesign: 'At the effort ceiling, after a failed raised retry, or when the fallback list is exhausted, the launcher signals Friday to return the job to design.',
    returnDesignOff: 'With this off, escalation ends without a return-to-design signal.',
    autoPick: 'When enabled, the launcher ranks eligible ordinary workers by the lowest remaining quota across available windows.',
    lead: 'When Swarm is enabled, run independent chunks in parallel within the department’s dispatch limit.',
    policyNote: 'The coordinator assigns reviewers, isolates worktrees and checks merge gates. If the launcher cannot read the live count, it warns and continues.',
    maxWorkersHelp: 'The launcher checks the live department limit (2–5) before new starts, counting worker and reviewer dispatches it can attribute to the department.',
    reviewerRatioHelp: 'The profile requires 1:1. The coordinator assigns one independent reviewer per chunk and requires review before merge.',
    quotaGuardHelp: 'The launcher skips a provider below this threshold for new parallel chunks. Single workers and reviewers still follow reserve and stop gates. Set 0 to turn off this guard.',
    disabled: 'Swarm is off for this department. Starts still follow the quota reserve and stop gates.',
    heading319: '2. Coordinator fallback',
    help321: 'Use Friday’s list, then the catalog. Blocklists and quota gates apply to both.',
    label312: 'Signal Friday to return the job to design when escalation ends',
    scope363: 'Preview the ordinary worker list with the current quota reading. A dispatch uses fresh quota and applies its own gates.',
    maxEffortLabel: 'Maximum effort when raising effort',
    previewCorrupt: 'The quota policy file could not be read. The preview will be available after it is recovered.'
  },
  th: {
    coordinatorFallback: 'เมื่อแผนกไม่มีตัวเลือกที่ผ่านเกณฑ์ ตัวเปิด worker จะดูรายการบทบาทเดียวกันของ Friday ก่อน แล้วดูแค็ตตาล็อกตามโควตาที่เหลือโดยใช้ effort ไม่เกิน medium',
    escalationWorkers: 'เมื่อถึงจำนวนรอบไม่ผ่านที่กำหนด ตัวเปิด worker จะเลือกคนทำคนแรกที่ผ่านเกณฑ์ในรายการ ถ้ารายการว่างจะเพิ่ม effort ของโมเดลเดิม',
    returnDesign: 'เมื่อเพิ่ม effort ถึงเพดาน รอบที่เพิ่ม effort ยังไม่ผ่าน หรือรายการสำรองไม่มีตัวที่ผ่านเกณฑ์ ตัวเปิด worker จะส่งสัญญาณให้ Friday ส่งงานกลับแก้แบบ',
    returnDesignOff: 'เมื่อปิด ยกระดับจนสุดทางโดยไม่ส่งสัญญาณกลับแก้แบบ',
    autoPick: 'เมื่อเปิด ตัวเปิด worker จะเรียงคนทำปกติที่ผ่านเกณฑ์ตามโควตาเหลือต่ำสุดของแต่ละตัวจากช่วงเวลาที่อ่านได้',
    lead: 'เมื่อเปิด Swarm ให้ทำชิ้นงานอิสระพร้อมกันภายในเพดานจำนวนงานของแผนก',
    policyNote: 'ผู้ประสานจัดคนตรวจ แยก worktree และตรวจเงื่อนไข merge หากตัวเปิด worker อ่านจำนวนงานที่กำลังรันไม่ได้ จะแจ้งเตือนและทำงานต่อ',
    maxWorkersHelp: 'ตัวเปิด worker ตรวจเพดานแผนก (2–5) ก่อนเริ่มงานใหม่ โดยนับงานคนทำและคนตรวจที่ระบุแผนกได้',
    reviewerRatioHelp: 'โปรไฟล์กำหนด 1:1 ผู้ประสานจัดคนตรวจอิสระหนึ่งคนต่อชิ้นงานและให้ตรวจผ่านก่อน merge',
    quotaGuardHelp: 'ตัวเปิด worker ข้ามค่ายที่โควตาเหลือต่ำกว่าค่านี้เมื่อเริ่มชิ้นงานขนานใหม่ คนทำเดี่ยวและคนตรวจยังใช้เกณฑ์สำรองและหยุด ตั้ง 0 เพื่อปิดเกณฑ์นี้',
    disabled: 'แผนกนี้ปิด Swarm การเริ่มงานยังใช้เกณฑ์สำรองและหยุด',
    heading319: '2. ใช้ตัวเลือกสำรองของผู้ประสาน',
    help321: 'ใช้รายการของ Friday ก่อน แล้วจึงใช้แค็ตตาล็อก ทั้งสองขั้นใช้รายการห้ามและเกณฑ์โควตา',
    label312: 'ส่งสัญญาณให้ Friday ส่งงานกลับแก้แบบเมื่อยกระดับจนสุดทาง',
    scope363: 'ดูตัวอย่างรายการคนทำปกติจากโควตาที่อ่านได้ตอนนี้ เมื่อเริ่มงาน ระบบจะใช้โควตาล่าสุดและเกณฑ์ของรอบนั้น',
    maxEffortLabel: 'effort สูงสุดเมื่อเพิ่ม effort',
    previewCorrupt: 'อ่านไฟล์นโยบายโควตาไม่ได้ จะดูตัวอย่างได้เมื่อกู้ไฟล์แล้ว'
  }
} as const;

const OBSOLETE = [
  'Advisory',
  'คำแนะนำ',
  'Saved for the coordinator to read',
  'Saved for the coordinator to follow',
  'The runtime does not enforce this field yet',
  'does not pick these fallback workers yet',
  'does not send work back to design',
  'Auto-pick toggles only the preview ordering',
  'Advisory guidance only',
  'guidance for the coordinator',
  'does not enforce reviewer ratio, quota limits, worktree isolation, or merge gates',
  'This is guidance for the coordinator, not an automatic guarantee',
  'Policy: review each chunk before merge. This value is shown for reference only.',
  'Owner Decision #7',
  'Let the coordinator decide when every selected option is unavailable',
  'Allow the coordinator to choose a substitute itself',
  'Send back to design when escalation still fails',
  'This preview orders only worker candidates using the current quota thresholds.',
  'Maximum effort allowed',
  'Coordinator decides:',
  'quota guard pauses only new parallel Swarm chunks below',
  'The quota policy file is corrupt or unreadable',
  'Auto-pick is disabled until it is recovered.',
  'บันทึกไว้ให้ผู้ประสานปฏิบัติ',
  'ยังไม่มีโมดูล runtime บังคับใช้',
  'resolver ยังไม่เลือกคนทำสำรองเหล่านี้เอง',
  'resolver ยังไม่ส่งงานกลับแก้แบบเอง',
  'Auto-pick ที่นี่ปรับเฉพาะลำดับตัวอย่างในแอป',
  'เป็นแนวทางเท่านั้น',
  'ข้อความนี้เป็นแนวทางให้ผู้ประสานปฏิบัติ',
  'ค่านี้แสดงเพื่ออ้างอิงเท่านั้น',
  'ตามข้อตัดสินของเจ้าของ #7',
  'ให้ผู้ประสานตัดสินเองเมื่อทุกตัวที่เลือกใช้ไม่ได้',
  'อนุญาตให้ผู้ประสานเลือกตัวแทนได้เอง',
  'ส่งกลับแก้แบบ เมื่อยกระดับแล้วยังไม่ผ่าน',
  'ตัวอย่างนี้จัดลำดับเฉพาะรายการคนทำ (worker) ตามเกณฑ์โควตาปัจจุบัน',
  'effort สูงสุดที่อนุญาต',
  'ผู้ประสานตัดสินเอง:',
  'กันโควตาหยุดเฉพาะชิ้นงาน Swarm ขนานใหม่เมื่อต่ำกว่า',
  'ไฟล์นโยบายโควตาเสียหายหรืออ่านไม่ได้',
  'Auto-pick ถูกปิดจนกว่าจะกู้คืน'
];

function department(overrides: any = {}) {
  const dept: any = JSON.parse(JSON.stringify({
    workers: [{ provider: 'claude', agent: 'claude', model: 'opus', effort: 'high' }],
    reviewersEnabled: false,
    reviewers: [],
    escalation: {
      enabled: true,
      failThreshold: 2,
      strategy: 'fallback_list',
      effectiveStrategy: 'fallback_list',
      maxEffort: 'high',
      returnToDesignOnFailure: true,
      escalationWorkers: [{ provider: 'claude', agent: 'claude', model: 'opus', effort: 'low' }]
    },
    coordinatorFallback: true,
    swarm: {
      enabled: true,
      maxWorkers: 4,
      reviewerRatio: '1:1',
      quotaGuardMinRemainingPercent: 45
    },
    autoPick: { enabled: true },
    blocked: []
  }));
  for (const key of Object.keys(overrides)) {
    if (overrides[key] && typeof overrides[key] === 'object' && !Array.isArray(overrides[key])) {
      dept[key] = Object.assign({}, dept[key], overrides[key]);
    } else {
      dept[key] = overrides[key];
    }
  }
  return dept;
}

function appFor(lang: 'en' | 'th', dept: any = department()) {
  const app = {
    lang,
    profile: { departments: { engineering: dept } },
    ui: { collapsedDepts: {}, advancedDepts: { engineering: true } },
    options: {
      optionsByProvider: {
        claude: {
          label: 'Claude',
          agentIds: ['claude'],
          models: [{ id: 'opus', efforts: ['low', 'high'] }]
        }
      }
    },
    emptyDepartment: department,
    departmentDefinition: () => ({ label: 'Engineering', bot: 'iris' }),
    warningsForDept: () => [],
    toast: () => undefined,
    touch: () => undefined,
    renderDepartmentCard: () => undefined,
    openBlockedRuleEditor: () => undefined,
    previewAutoPick: () => undefined
  };
  return { app, dept };
}

function sectionBetween(html: string, startNeedle: string, endNeedle: string): string {
  const start = html.indexOf(startNeedle);
  const end = html.indexOf(endNeedle, start + startNeedle.length);
  assert.ok(start >= 0, `missing section start: ${startNeedle}`);
  assert.ok(end > start, `missing section end: ${endNeedle}`);
  return html.slice(start, end);
}

function swarmSection(lang: 'en' | 'th', html: string): string {
  const startNeedle = lang === 'en' ? '3. Swarm Mode' : '3. Swarm Mode';
  const endNeedle = lang === 'en' ? '4. Auto-pick' : '4. Auto-pick';
  return sectionBetween(html, startNeedle, endNeedle);
}

function escalationSection(lang: 'en' | 'th', html: string): string {
  const startNeedle = lang === 'en' ? '1. Escalate workers when work fails' : '1. ยกระดับคนทำเมื่อทำงานไม่ผ่าน';
  const endNeedle = lang === 'en' ? '2. Coordinator fallback' : '2. ใช้ตัวเลือกสำรองของผู้ประสาน';
  return sectionBetween(html, startNeedle, endNeedle);
}

const EN_RULES = [
  'Give each chunk its own child worktree and branch',
  'Assign shared files to a single owner per chunk',
  'Merge a chunk only after its review passes',
  'run the full suite after each merge',
  'Serialize only dependent chunks; keep independent chunks running',
  'Run fewer chunks in parallel when quota does not allow more',
  'Report what ran in parallel and why any work waited'
];

const TH_RULES = [
  'ให้แต่ละชิ้นงานมี child worktree และ branch ของตัวเอง',
  'กำหนดไฟล์ที่ใช้ร่วมกันให้มีเจ้าของเพียงหนึ่งรายต่อชิ้นงาน',
  'merge ชิ้นงานได้หลังการตรวจผ่านเท่านั้น',
  'รันชุดทดสอบทั้งหมดหลัง merge ทุกครั้ง',
  'ทำตามลำดับเฉพาะชิ้นงานที่ต้องพึ่งกันเท่านั้น',
  'ทำงานพร้อมกันน้อยลงได้เมื่อโควตาไม่พอ',
  'รายงานว่าอะไรทำงานพร้อมกัน'
];

test('EN and TH card copy provides every §4.2 replacement string and no obsolete advisory text', () => {
  for (const lang of ['en', 'th'] as const) {
    const { app } = appFor(lang);
    const html = card.render(app, 'engineering');
    const disabledHtml = card.render(appFor(lang, department({ swarm: { enabled: false } })).app, 'engineering');
    const copy = COPY[lang];
    for (const [key, value] of Object.entries(copy)) {
      if (key === 'returnDesignOff' || key === 'previewCorrupt') continue;
      assert.ok((key === 'disabled' ? disabledHtml : html).includes(value), `${lang} copy missing ${key}: ${value}`);
    }
    for (const rule of (lang === 'en' ? EN_RULES : TH_RULES)) {
      assert.ok(html.includes(rule), `${lang} policy rule missing: ${rule}`);
    }
    assert.ok(html.includes(lang === 'en' ? 'Swarm policy' : 'นโยบายการทำงานแบบ Swarm'));
    for (const oldText of OBSOLETE) {
      assert.equal(html.includes(oldText), false, `${lang} still renders obsolete copy: ${oldText}`);
    }
    assert.doesNotMatch(html, /data-advisory=/);
    assert.doesNotMatch(html, /class="pill warn"/);
    assert.ok(card.SWARM_POLICY[lang].lead === copy.lead);
    assert.ok(card.SWARM_POLICY[lang].policyNote === copy.policyNote);
    assert.ok(card.SWARM_POLICY[lang].maxWorkersHelp === copy.maxWorkersHelp);
    assert.ok(card.SWARM_POLICY[lang].reviewerRatioHelp === copy.reviewerRatioHelp);
    assert.ok(card.SWARM_POLICY[lang].quotaGuardHelp === copy.quotaGuardHelp);
    assert.ok(card.SWARM_POLICY[lang].disabled === copy.disabled);
  }
});

test('escalation copy covers declared strategies, empty and nonempty lists, and return-to-design on/off', () => {
  const choice = { provider: 'claude', agent: 'claude', model: 'opus', effort: 'low' };
  const states: Array<{ name: string; dept: any }> = [
    {
      name: 'disabled escalation',
      dept: department({ escalation: { enabled: false, strategy: 'fallback_list', escalationWorkers: [choice] } })
    },
    {
      name: 'increase_effort with fallback list ignored',
      dept: department({ escalation: { strategy: 'increase_effort', escalationWorkers: [choice], returnToDesignOnFailure: true } })
    },
    {
      name: 'declared fallback_list with empty list derives increase_effort',
      dept: department({ escalation: { strategy: 'fallback_list', escalationWorkers: [], effectiveStrategy: 'fallback_list', returnToDesignOnFailure: false } })
    },
    {
      name: 'declared fallback_list with a candidate uses the list',
      dept: department({ escalation: { strategy: 'fallback_list', escalationWorkers: [choice], effectiveStrategy: 'increase_effort', returnToDesignOnFailure: true } })
    }
  ];
  for (const state of states) {
    for (const lang of ['en', 'th'] as const) {
      const { app } = appFor(lang, state.dept);
      const html = card.render(app, 'engineering');
      const esc = escalationSection(lang, html);
      const summary = card.summaryText(state.dept, lang);

      assert.ok(html.includes(COPY[lang].maxEffortLabel), `${lang} ${state.name}: max effort label`);
      assert.equal(esc.includes(COPY[lang].returnDesign), true, `${lang} ${state.name}: return design help`);
      assert.equal(esc.includes(COPY[lang].label312), true, `${lang} ${state.name}: return design label`);
      assert.equal(html.includes(COPY[lang].escalationWorkers), state.dept.escalation.strategy === 'fallback_list',
        `${lang} ${state.name}: fallback list hint only for declared fallback_list`);
      assert.equal(html.includes('data-choice-list-stub'), true, `${lang} ${state.name}: choice list rendered`);
      if (state.dept.escalation.returnToDesignOnFailure === false) {
        assert.ok(html.includes(COPY[lang].returnDesignOff), `${lang} ${state.name}: off-state help`);
      } else if (state.dept.escalation.returnToDesignOnFailure === true) {
        assert.equal(html.includes(COPY[lang].returnDesignOff), false, `${lang} ${state.name}: off-state help only when off`);
      }

      if (!state.dept.escalation.enabled) {
        assert.ok(summary.includes(lang === 'en' ? 'Escalation: Off' : 'ยกระดับ: ปิด'));
        assert.equal(summary.includes('use fallback worker list') || summary.includes('ใช้รายการคนทำเมื่อพลาด'), false);
        assert.equal(summary.includes('signal Friday') || summary.includes('ส่งสัญญาณให้ Friday'), false);
      } else if (state.dept.escalation.strategy === 'fallback_list' && state.dept.escalation.escalationWorkers.length === 0) {
        assert.ok(summary.includes(lang === 'en' ? 'Escalation (2 rounds): raise effort up to high' : 'ยกระดับ (2 รอบ): เพิ่ม effort สูงสุด high'));
        assert.equal(summary.includes(lang === 'en' ? 'use fallback worker list' : 'ใช้รายการคนทำเมื่อพลาด'), false);
      } else if (state.dept.escalation.strategy === 'fallback_list') {
        assert.ok(summary.includes(lang === 'en' ? 'Escalation (2 rounds): use fallback worker list' : 'ยกระดับ (2 รอบ): ใช้รายการคนทำเมื่อพลาด'));
      } else {
        assert.ok(summary.includes(lang === 'en' ? 'Escalation (2 rounds): raise effort up to high' : 'ยกระดับ (2 รอบ): เพิ่ม effort สูงสุด high'));
      }
      if (state.dept.escalation.enabled && state.dept.escalation.returnToDesignOnFailure) {
        assert.ok(summary.includes(lang === 'en' ? ' · signal Friday at terminal failure' : ' · ส่งสัญญาณให้ Friday เมื่อยกระดับจนสุดทาง'));
      } else {
        assert.equal(summary.includes('signal Friday'), false);
        assert.equal(summary.includes('ส่งสัญญาณให้ Friday'), false);
      }
    }
  }
});

test('return-to-design checkbox renders off-state help with escaped text', () => {
  const dept = department({ escalation: { returnToDesignOnFailure: false } });
  const { app } = appFor('en', dept);
  const html = card.render(app, 'engineering');
  assert.match(html, /data-return-design>/);
  assert.match(html, /data-return-design-disabled-help>With this off, escalation ends without a return-to-design signal\.</);
  assert.doesNotMatch(html, /data-return-design-help>[^<]*&lt;/);
});

test('coordinator fallback heading, toggle help, hint and compact summary switch by state', () => {
  for (const lang of ['en', 'th'] as const) {
    for (const enabled of [false, true]) {
      const dept = department({ coordinatorFallback: enabled });
      const { app } = appFor(lang, dept);
      const html = card.render(app, 'engineering');
      assert.ok(html.includes(COPY[lang].heading319));
      assert.ok(html.includes(COPY[lang].help321));
      assert.ok(html.includes(COPY[lang].coordinatorFallback));
      if (enabled) assert.match(html, /data-coordinator-fallback checked/);
      else assert.doesNotMatch(html, /data-coordinator-fallback checked/);
      const summary = card.summaryText(dept, lang);
      assert.ok(summary.includes(lang === 'en'
        ? 'Coordinator fallback: ' + (enabled ? 'On' : 'Off')
        : 'ใช้ตัวเลือกสำรองของผู้ประสาน: ' + (enabled ? 'เปิด' : 'ปิด')));
    }
  }
});

test('Swarm enabled/disabled copy, guard 0 vs >0 summary, accessibility and fixed ratio', () => {
  const cases = [
    { guard: 30, enabled: true, max: 4 },
    { guard: 0, enabled: true, max: 5 },
    { guard: 45, enabled: false, max: 3 }
  ];
  for (const state of cases) {
    for (const lang of ['en', 'th'] as const) {
      const dept = department({
        swarm: {
          enabled: state.enabled,
          maxWorkers: state.max,
          reviewerRatio: '1:1',
          quotaGuardMinRemainingPercent: state.guard
        }
      });
      const before = JSON.parse(JSON.stringify(dept));
      const { app } = appFor(lang, dept);
      const html = card.render(app, 'engineering');
      const swarm = swarmSection(lang, html);
      const summary = card.summaryText(dept, lang);

      assert.ok(swarm.includes(lang === 'en' ? COPY.en.lead : COPY.th.lead));
      assert.ok(swarm.includes(lang === 'en' ? COPY.en.policyNote : COPY.th.policyNote));
      assert.ok(swarm.includes(lang === 'en' ? COPY.en.maxWorkersHelp : COPY.th.maxWorkersHelp));
      assert.ok(swarm.includes(lang === 'en' ? COPY.en.reviewerRatioHelp : COPY.th.reviewerRatioHelp));
      assert.ok(swarm.includes(lang === 'en' ? COPY.en.quotaGuardHelp : COPY.th.quotaGuardHelp));
      assert.match(swarm, new RegExp('value="' + state.guard + '"'));
      assert.match(swarm, new RegExp('<output>' + state.max + '</output>'));
      assert.match(swarm, /1:1 · /, 'the fixed ratio stays displayed');

      if (state.enabled) {
        assert.equal(swarm.includes(lang === 'en' ? COPY.en.disabled : COPY.th.disabled), false);
        assert.match(html, lang === 'en' ? /Swarm: On \(live limit 4, parallel quota guard 30%\)|Swarm: On \(live limit 5, quota guard off\)/ : /Swarm: เปิด \(เพดานงาน (4, กันโควตางานขนาน 30%|5, ปิดเกณฑ์กันโควตา)\)/);
        if (state.guard === 0) {
          assert.ok(summary.includes(lang === 'en' ? 'quota guard off' : 'ปิดเกณฑ์กันโควตา'));
          assert.equal(summary.includes(lang === 'en' ? 'parallel quota guard 0%' : 'กันโควตางานขนาน 0%'), false);
        } else {
          assert.ok(summary.includes(lang === 'en'
            ? 'Swarm: On (live limit ' + state.max + ', parallel quota guard ' + state.guard + '%)'
            : 'Swarm: เปิด (เพดานงาน ' + state.max + ', กันโควตางานขนาน ' + state.guard + '%)'));
        }
      } else {
        assert.ok(swarm.includes(lang === 'en' ? COPY.en.disabled : COPY.th.disabled));
        assert.ok(summary.includes(lang === 'en' ? 'Swarm: Off' : 'Swarm: ปิด'));
        assert.match(swarm, lang === 'en'
          ? /data-swarm-policy-disabled>Swarm is off for this department\. Starts still follow the quota reserve and stop gates\.</
          : /data-swarm-policy-disabled>แผนกนี้ปิด Swarm การเริ่มงานยังใช้เกณฑ์สำรองและหยุด</);
      }
      assert.deepEqual(dept, before, 'rendering copy must not mutate department settings');
    }
  }
});

test('Swarm and reviewer help keep their aria relationships in EN and TH', () => {
  const en = swarmSection('en', card.render(appFor('en').app, 'engineering'));
  assert.match(en, /id="swarm-policy-engineering" data-swarm-policy role="note" aria-label="Swarm policy"/);
  assert.match(en, /data-swarm-enabled[^>]*aria-label="Enable Swarm for this department"[^>]*aria-describedby="swarm-policy-engineering"/);
  assert.match(en, /data-step="maxWorkers" data-delta="-1" aria-label="Decrease max workers" aria-describedby="swarm-policy-max-engineering"/);
  assert.match(en, /data-step="maxWorkers" data-delta="1" aria-label="Increase max workers" aria-describedby="swarm-policy-max-engineering"/);
  assert.match(en, /aria-label="Quota guard threshold percent" aria-describedby="swarm-policy-quota-engineering"/);
  assert.match(en, /role="group" aria-labelledby="swarm-policy-reviewer-label-engineering" aria-describedby="swarm-policy-reviewer-engineering"/);
  assert.match(en, /id="swarm-policy-reviewer-label-engineering">Reviewer ratio \(reviewerRatio\)</);
  assert.ok(en.includes('id="swarm-policy-reviewer-engineering">1:1 · ' + COPY.en.reviewerRatioHelp));

  const th = swarmSection('th', card.render(appFor('th').app, 'engineering'));
  assert.match(th, /id="swarm-policy-engineering" data-swarm-policy role="note" aria-label="นโยบายการทำงานแบบ Swarm"/);
  assert.match(th, /data-swarm-enabled[^>]*aria-label="เปิดใช้งาน Swarm สำหรับแผนกนี้"[^>]*aria-describedby="swarm-policy-engineering"/);
  assert.match(th, /aria-label="ลดจำนวนคนทำพร้อมกัน" aria-describedby="swarm-policy-max-engineering"/);
  assert.match(th, /aria-label="เพิ่มจำนวนคนทำพร้อมกัน" aria-describedby="swarm-policy-max-engineering"/);
  assert.match(th, /aria-label="เกณฑ์กันโควตาหมด \(เปอร์เซ็นต์\)" aria-describedby="swarm-policy-quota-engineering"/);
  assert.match(th, /role="group" aria-labelledby="swarm-policy-reviewer-label-engineering" aria-describedby="swarm-policy-reviewer-engineering"/);
  assert.match(th, /id="swarm-policy-reviewer-label-engineering">สัดส่วนคนตรวจ \(reviewerRatio\)</);
  assert.ok(th.includes('id="swarm-policy-reviewer-engineering">1:1 · ' + COPY.th.reviewerRatioHelp));
});

test('Auto-pick copy and compact summary reflect on/off state', () => {
  for (const lang of ['en', 'th'] as const) {
    for (const enabled of [false, true]) {
      const dept = department({ autoPick: { enabled } });
      const { app } = appFor(lang, dept);
      const html = card.render(app, 'engineering');
      assert.ok(html.includes(lang === 'en' ? COPY.en.autoPick : COPY.th.autoPick));
      assert.ok(html.includes(lang === 'en' ? COPY.en.scope363 : COPY.th.scope363));
      assert.match(html, /data-autopick-preview>/);
      if (enabled) assert.match(html, /data-autopick-enabled checked/);
      else assert.doesNotMatch(html, /data-autopick-enabled checked/);
      const summary = card.summaryText(dept, lang);
      assert.ok(summary.includes(lang === 'en'
        ? 'Auto-pick (quota order): ' + (enabled ? 'On' : 'Off')
        : 'Auto-pick (จัดลำดับอัตโนมัติตามโควตา): ' + (enabled ? 'เปิด' : 'ปิด')));
    }
  }
});

test('compact summary matches the exact EN and TH full sentence for every state', () => {
  const dept = department({
    escalation: { enabled: true, failThreshold: 3, strategy: 'fallback_list', escalationWorkers: [{ provider: 'claude', agent: 'claude', model: 'opus', effort: 'low' }], returnToDesignOnFailure: true },
    coordinatorFallback: true,
    swarm: { enabled: true, maxWorkers: 4, quotaGuardMinRemainingPercent: 30 },
    autoPick: { enabled: true },
    blocked: [{ id: '1', provider: 'claude', model: 'opus', effort: 'low', reason: 'x' }]
  });
  assert.equal(
    card.summaryText(dept, 'en'),
    'Escalation (3 rounds): use fallback worker list · signal Friday at terminal failure · Coordinator fallback: On · Swarm: On (live limit 4, parallel quota guard 30%) · Auto-pick (quota order): On · Blocked for this department: 1'
  );
  assert.equal(
    card.summaryText(dept, 'th'),
    'ยกระดับ (3 รอบ): ใช้รายการคนทำเมื่อพลาด · ส่งสัญญาณให้ Friday เมื่อยกระดับจนสุดทาง · ใช้ตัวเลือกสำรองของผู้ประสาน: เปิด · Swarm: เปิด (เพดานงาน 4, กันโควตางานขนาน 30%) · Auto-pick (จัดลำดับอัตโนมัติตามโควตา): เปิด · ห้ามใช้เฉพาะแผนก: 1'
  );
  const disabled = department({
    escalation: { enabled: false, strategy: 'increase_effort', escalationWorkers: [], returnToDesignOnFailure: true },
    coordinatorFallback: false,
    swarm: { enabled: false, maxWorkers: 3, quotaGuardMinRemainingPercent: 0 },
    autoPick: { enabled: false },
    blocked: []
  });
  assert.equal(
    card.summaryText(disabled, 'en'),
    'Escalation: Off · Coordinator fallback: Off · Swarm: Off · Auto-pick (quota order): Off · Blocked for this department: 0'
  );
  assert.equal(
    card.summaryText(disabled, 'th'),
    'ยกระดับ: ปิด · ใช้ตัวเลือกสำรองของผู้ประสาน: ปิด · Swarm: ปิด · Auto-pick (จัดลำดับอัตโนมัติตามโควตา): ปิด · ห้ามใช้เฉพาะแผนก: 0'
  );
});

test('effectiveStrategy updates on candidate list edits and renders derived from list length', () => {
  const { app, dept } = appFor('en', department({
    escalation: { strategy: 'fallback_list', escalationWorkers: [], effectiveStrategy: 'fallback_list' }
  }));
  const handlers: any = {};
  const root = {
    addEventListener() {},
    set onclick(fn: any) { handlers.click = fn; },
    set onchange(fn: any) { handlers.change = fn; },
    set oninput(fn: any) { handlers.input = fn; }
  };
  card.bind(root, app);

  // Stale stored effectiveStrategy is ignored while rendering an empty list.
  assert.ok(card.summaryText(dept, 'en').includes('Escalation (2 rounds): raise effort up to high'));
  assert.equal(card.render(app, 'engineering').includes(COPY.en.escalationWorkers), true,
    'declared fallback_list still shows the fallback list editor even when empty');

  let escalationProof = '';
  const holder = {
    getAttribute: (name: string) => name === 'data-choice-list' ? 'escalationWorkers'
      : name === 'data-choice-proof' ? escalationProof : null
  };
  const cardOwner = { getAttribute: (name: string) => name === 'data-dept-card' ? 'engineering' : null };
  const addButton: any = {
    hasAttribute: (name: string) => name === 'data-add-choice',
    getAttribute: () => null,
    closest(sel: string) {
      if (sel === 'button') return this;
      if (sel === '[data-dept-card]') return cardOwner;
      if (sel === '[data-choice-list]') return holder;
      return null;
    }
  };
  handlers.click({ target: addButton });
  assert.equal(dept.escalation.escalationWorkers.length, 1);
  assert.equal(dept.escalation.effectiveStrategy, 'fallback_list');
  assert.ok(card.summaryText(dept, 'en').includes('use fallback worker list'));

  const escalationItem = dept.escalation.escalationWorkers[0];
  const escalationKey = JSON.stringify([escalationItem.provider || '', escalationItem.agent || '', escalationItem.model || '', escalationItem.effort || '']);
  escalationProof = JSON.stringify([escalationKey]);
  const row = {
    getAttribute: (name: string) => name === 'data-index' ? '0'
      : name === 'data-choice-key' ? escalationKey
        : name === 'data-choice-occurrence' ? '1' : null,
    closest(sel: string) { return sel === '[data-choice-list]' ? holder : null; }
  };
  const removeButton: any = {
    hasAttribute: (name: string) => name === 'data-remove',
    getAttribute: () => null,
    closest(sel: string) {
      if (sel === 'button') return this;
      if (sel === '[data-dept-card]') return cardOwner;
      if (sel === '.choice-row') return row;
      return null;
    }
  };
  handlers.click({ target: removeButton });
  assert.equal(dept.escalation.escalationWorkers.length, 0);
  assert.equal(dept.escalation.effectiveStrategy, 'increase_effort');
  assert.ok(card.summaryText(dept, 'en').includes('raise effort up to high'));

  const changeCardOwner = cardOwner;
  handlers.change({
    target: {
      matches: (sel: string) => sel === '[data-escalation-strategy]',
      value: 'increase_effort',
      checked: false,
      getAttribute: () => null,
      closest: (sel: string) => sel === '[data-dept-card]' ? changeCardOwner : null
    }
  });
  assert.equal(dept.escalation.effectiveStrategy, 'increase_effort');

  dept.escalation.escalationWorkers.push({ provider: 'claude', agent: 'claude', model: 'opus', effort: 'low' });
  handlers.change({
    target: {
      matches: (sel: string) => sel === '[data-escalation-strategy]',
      value: 'fallback_list',
      checked: false,
      getAttribute: () => null,
      closest: (sel: string) => sel === '[data-dept-card]' ? changeCardOwner : null
    }
  });
  assert.equal(dept.escalation.effectiveStrategy, 'fallback_list');
});

function loadLegacyApp(lang: 'en' | 'th', fetchImpl?: (url: string, init: any) => Promise<any>) {
  const fetchCalls: Array<{ url: string; init: any }> = [];
  const storage = {
    store: {} as Record<string, string>,
    getItem(key: string) { return this.store[key] ?? null; },
    setItem(key: string, value: string) { this.store[key] = String(value); },
    removeItem(key: string) { delete this.store[key]; }
  };
  const elements: Record<string, any> = {};
  const element = (id: string) => {
    if (elements[id]) return elements[id];
    const classes = new Set(['hidden']);
    elements[id] = {
      id,
      textContent: '',
      innerHTML: '',
      value: '',
      classList: {
        add(name: string) { classes.add(name); },
        remove(name: string) { classes.delete(name); },
        toggle(name: string, on: boolean) { if (on) classes.add(name); else classes.delete(name); },
        contains(name: string) { return classes.has(name); }
      },
      setAttribute(name: string, value: string) { this[name] = value; },
      getAttribute(name: string) { return this[name] == null ? null : this[name]; },
      addEventListener() {},
      removeEventListener() {},
      focus() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
      closest() { return null; }
    };
    return elements[id];
  };
  const documentStub: any = {
    readyState: 'loading',
    addEventListener() {},
    removeEventListener() {},
    getElementById(id: string) { return element(id); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    createElement() {
      return {
        style: {}, type: '', className: '', textContent: '', innerHTML: '',
        setAttribute() {}, appendChild() {}, addEventListener() {},
        classList: { add() {}, remove() {} }
      };
    },
    createTextNode(text: string) { return { textContent: text }; },
    body: { style: {}, appendChild() {} }
  };
  const sandbox: any = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    localStorage: storage,
    navigator: { userAgent: 'test' },
    location: { reload() {} },
    document: documentStub,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    fetch: async (url: string, init: any) => {
      fetchCalls.push({ url, init });
      if (fetchImpl) return fetchImpl(url, init);
      return { ok: true, status: 200, headers: { get() { return null; } }, text: async () => '{}' };
    }
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(projectRoot, 'public', 'components', 'render-gate.js'), 'utf8'), sandbox, { filename: 'render-gate.js' });
  vm.runInNewContext(fs.readFileSync(path.join(projectRoot, 'public', 'app.js'), 'utf8'), sandbox, { filename: 'app.js' });
  const App = sandbox.OrcaApp;
  App.lang = lang;
  return { App, fetchCalls };
}

test('Auto-pick preview remains callable when Auto-pick is off with no dispatch side effects', async () => {
  const { App, fetchCalls } = loadLegacyApp('en', async () => ({
    ok: true,
    status: 200,
    headers: { get() { return null; } },
    text: async () => JSON.stringify({
      ordered: [{ provider: 'claude', agent: 'claude', model: 'opus', effort: 'high' }],
      ineligibleItems: [],
      reasons: []
    })
  }));
  const dept = {
    workers: [{ provider: 'claude', agent: 'claude', model: 'opus', effort: 'high' }],
    blocked: [{ id: 'r1', provider: 'claude', model: 'opus', effort: 'low', reason: 'x' }],
    autoPick: { enabled: false },
    escalation: { enabled: false, escalationWorkers: [] },
    swarm: { enabled: false }
  };
  App.profile = { departments: { dept_preview: dept } };
  App.state = { settings: { coordinatorProvider: 'claude', globalBlocked: [] } };
  const before = JSON.stringify(dept);
  const host = { innerHTML: '' };
  const button = { closest: () => ({ querySelector: () => host }) };

  await App.previewAutoPick('dept_preview', button);

  assert.equal(fetchCalls.length, 1, 'preview must make exactly one request');
  assert.equal(fetchCalls[0].url, '/api/autopick/preview?lang=en');
  assert.equal(fetchCalls[0].init.method, 'POST');
  const sent = JSON.parse(fetchCalls[0].init.body);
  assert.deepEqual(sent.choices, dept.workers, 'preview sends the worker list without dispatching');
  assert.deepEqual(sent.blockedRules, [{ id: 'r1', provider: 'claude', model: 'opus', effort: 'low', reason: 'x' }]);
  assert.equal(JSON.stringify(dept), before, 'preview must not mutate department settings');
  assert.equal(dept.autoPick.enabled, false);
  assert.equal(/[\u0E00-\u0E7F]/.test(host.innerHTML), false, 'EN preview has no Thai copy');
  assert.match(host.innerHTML, /opus/);
});

test('preview corrupt warning is inserted only through esc(...)', () => {
  const source = fs.readFileSync(path.join(projectRoot, 'public', 'app.js'), 'utf8');
  assert.match(
    source,
    /html \+= '<p class="alert warn">' \+ esc\(legacyT\(\s*'The quota policy file could not be read\./,
    'preview warning must be escaped through esc(...) before insertion into innerHTML'
  );
  assert.doesNotMatch(
    source,
    /html \+= '<p class="alert warn">' \+ legacyT\(/,
    'preview warning must not be interpolated raw into innerHTML'
  );
});

test('preview unreadable quota-policy message uses the new EN and TH copy', async () => {
  const corrupt = async () => ({
    ok: true,
    status: 200,
    headers: { get() { return null; } },
    text: async () => JSON.stringify({ corrupt: true, ordered: [], ineligibleItems: [] })
  });
  for (const lang of ['en', 'th'] as const) {
    const { App } = loadLegacyApp(lang, corrupt);
    App.profile = { departments: { dept_preview: { workers: [{ provider: 'claude', agent: 'claude', model: 'opus', effort: 'high' }], blocked: [], autoPick: { enabled: false } } } };
    App.state = { settings: { coordinatorProvider: 'claude', globalBlocked: [] } };
    const host = { innerHTML: '' };
    const button = { closest: () => ({ querySelector: () => host }) };
    await App.previewAutoPick('dept_preview', button);
    assert.ok(host.innerHTML.includes(COPY[lang].previewCorrupt), `${lang} preview corrupt copy`);
    assert.equal(host.innerHTML.includes('corrupt or unreadable'), false);
    assert.equal(host.innerHTML.includes('Auto-pick is disabled'), false);
    assert.equal(host.innerHTML.includes('Auto-pick ถูกปิด'), false);
    if (lang === 'en') assert.equal(/[\u0E00-\u0E7F]/.test(host.innerHTML), false);
  }
});
