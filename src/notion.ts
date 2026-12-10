/**
 * Notionとの同期。
 *
 * 生徒マスタの正本はNotion。このWorkerのD1は「LINEグループと生徒の対応表」と
 * 「メッセージの置き場」に徹する。担当講師・在籍状況・志望校はNotionから流し込むだけで、
 * ダッシュボードや管理APIからは編集しない（編集してもNotionに上書きされる）。
 *
 * 逆向きに、分析でわかった日報の状況はNotionへ書き戻す。
 * こうすると社員向けのPLダッシュボードはNotionだけを読めばよく、
 * LINEの実装をあちら側に持ち込まずに日報の停滞まで表示できる。
 */

import type { Env } from "./types";

const NOTION_API = "https://api.notion.com/v1";
const NOTION_VERSION = "2025-09-03";

/** R8 面談・体験生徒 */
const DS_TAIKEN = "e4ce1fb3-9c34-44e7-ae0b-79f917ba2acb";
/** R8 生徒（塾生） */
const DS_JUKUSEI = "72ee6524-b6fa-4426-a2f2-1e909d0dd7b0";
/** 講師マスタ（オンライン／ローカルメディ／英検） */
const DS_TEACHERS = [
  "2d649d91-8c94-4264-a516-5c031af05fdd",
  "a6b57e73-5f9b-445c-9904-3fe37ddfed22",
  "292ed607-f7f8-48e3-9dca-34b90ab8eb30",
];

const TEACHER_PROPS = ["担当講師（オンライン）", "担当講師（ローカルメディ）", "担当講師（英検）", "担当講師"];

type Json = Record<string, unknown>;

export interface NotionStudent {
  pageId: string;
  name: string;
  business: "shiratani" | "localmedi";
  status: "trial" | "enrolled" | "inactive";
  teacherName: string | null;
  targetUniversity: string | null;
  trialStartDate: string | null;
  lineGroupId: string | null;
}

export interface SyncReport {
  ran_at: string;
  notion_students: number;
  updated: { name: string; changes: string[] }[];
  /** 新しくD1に作った生徒。グループが引けたかどうかも返す */
  created: { name: string; student_group: string | null; teacher_group: string | null }[];
  /** グループ名から引けたので、NotionのLINEグループIDに書き戻した生徒 */
  group_id_written: { name: string; group_id: string }[];
  /** D1のstudent_group_idが空だったので、ここで紐付けた生徒 */
  group_linked_in_d1: string[];
  /** 生徒グループを特定できなかった生徒。グループIDを手で入れる必要がある */
  unmatched_in_notion: string[];
  d1_without_notion: string[];
  skipped_reason?: string;
}

export interface WritebackReport {
  ran_at: string;
  written: { name: string; text: string }[];
  unchanged: number;
  no_page: string[];
  failed: { name: string; detail: string }[];
  skipped_reason?: string;
}

/* ---------------- Notion REST ---------------- */

async function notionFetch(env: Env, path: string, init?: RequestInit): Promise<Json> {
  const res = await fetch(`${NOTION_API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.NOTION_TOKEN}`,
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const body = (await res.json()) as Json;
  if (!res.ok) throw new Error(`notion ${res.status}: ${JSON.stringify(body).slice(0, 200)}`);
  return body;
}

async function queryAll(env: Env, dataSourceId: string): Promise<Json[]> {
  const out: Json[] = [];
  let cursor: string | undefined;
  do {
    const body = await notionFetch(env, `/data_sources/${dataSourceId}/query`, {
      method: "POST",
      body: JSON.stringify({ page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) }),
    });
    out.push(...((body.results as Json[]) ?? []));
    cursor = body.has_more ? (body.next_cursor as string) : undefined;
  } while (cursor);
  return out;
}

/* ---------------- プロパティの読み取り ---------------- */

function plain(prop: unknown): string {
  const p = prop as { type?: string; title?: { plain_text: string }[]; rich_text?: { plain_text: string }[] };
  if (p?.type === "title") return (p.title ?? []).map((t) => t.plain_text).join("");
  if (p?.type === "rich_text") return (p.rich_text ?? []).map((t) => t.plain_text).join("");
  return "";
}

function selectName(prop: unknown): string | null {
  const p = prop as { type?: string; select?: { name: string } | null };
  return p?.type === "select" ? (p.select?.name ?? null) : null;
}

function multiNames(prop: unknown): string[] {
  const p = prop as { type?: string; multi_select?: { name: string }[] };
  return p?.type === "multi_select" ? (p.multi_select ?? []).map((o) => o.name) : [];
}

function dateStart(prop: unknown): string | null {
  const p = prop as { type?: string; date?: { start: string } | null };
  return p?.type === "date" ? (p.date?.start?.slice(0, 10) ?? null) : null;
}

function relIds(prop: unknown): string[] {
  const p = prop as { type?: string; relation?: { id: string }[] };
  return p?.type === "relation" ? (p.relation ?? []).map((r) => r.id) : [];
}

export function dashless(id: string | null | undefined): string {
  return (id ?? "").replaceAll("-", "").toLowerCase();
}

function normalizeName(name: string): string {
  return name.replace(/[\s　]/g, "");
}

/** 短期プログラムの指導中と継続確認待ち。2026-09に「体験中」から分離し、2026-10に継続確認中を足した */
const PROGRAM_STATUSES = ["9月のプログラム実施中", "残り100日プログラム実施中", "11月模試対策プログラム実施中", "残り50日プログラム実施中", "継続確認中"];

/** 在籍の段階。Notionのステータス1列から決める */
function toStatus(statusName: string | null): NotionStudent["status"] {
  // ステータス1列で判定する（2026-10-07にNotionの「結果」「継続確認」を統合して廃止）
  if (statusName === "塾生") return "enrolled";
  // 短期プログラム（9月・共テ残り100日）の指導中も体験中と同じ扱い。
  // 日報の停滞しきい値（2日）と担当生徒の抽出をここで決めている。
  if (statusName === "体験中" || PROGRAM_STATUSES.includes(statusName ?? "")) return "trial";
  return "inactive";
}

/* ---------------- 第1段階: Notion → D1 ---------------- */

async function fetchTeacherNames(env: Env): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  for (const ds of DS_TEACHERS) {
    let rows: Json[];
    try {
      rows = await queryAll(env, ds);
    } catch {
      continue; // このインテグレーションに接続されていない講師DBは飛ばす
    }
    for (const page of rows) {
      const props = (page.properties ?? {}) as Json;
      const name = plain(props["講師名"]) || plain(props["名前"]) || plain(props["氏名"]);
      if (name) map.set(dashless(page.id as string), name);
    }
  }
  return map;
}

function toNotionStudent(page: Json, teachers: Map<string, string>): NotionStudent | null {
  const props = (page.properties ?? {}) as Json;
  const name = plain(props["名前"]).trim();
  if (!name) return null;

  const courses = multiNames(props["コース"]);
  const teacherNames = TEACHER_PROPS.flatMap((k) => relIds(props[k]))
    .map((id) => teachers.get(dashless(id)))
    .filter((n): n is string => Boolean(n));
  // 塾生DBに残っている旧プロパティも担当ありとして拾う
  const legacy = plain(props["担当講師 1"]) || (selectName(props["担当講師 2"]) ?? "");
  if (legacy) teacherNames.push(legacy);

  return {
    pageId: dashless(page.id as string),
    name,
    business: courses.some((c) => c.includes("ローカルメディ")) ? "localmedi" : "shiratani",
    status: toStatus(selectName(props["ステータス"])),
    teacherName: teacherNames.length ? Array.from(new Set(teacherNames)).join("・") : null,
    targetUniversity: plain(props["志望大学学部学科"]).trim() || null,
    trialStartDate: dateStart(props["体験開始日"]),
    lineGroupId: plain(props["LINEグループID"]).trim() || null,
  };
}

interface D1Student {
  id: number;
  name: string;
  student_group_id: string | null;
  business: string;
  status: string;
  teacher_name: string | null;
  target_university: string | null;
  trial_start_date: string | null;
  notion_page_id: string | null;
}

/** グループ名に名前がそのまま入っているものを1件だけ特定する。複数一致なら紐付けない */
async function findGroupByName(
  env: Env,
  type: "student" | "teacher",
  needle: string
): Promise<string | null> {
  if (needle.length < 2) return null;
  const rows = (
    await env.DB.prepare(
      `SELECT group_id, name FROM groups WHERE type = ? AND active = 1 AND name IS NOT NULL`
    )
      .bind(type)
      .all<{ group_id: string; name: string }>()
  ).results;
  const hits = rows.filter((g) => normalizeName(g.name).includes(needle));
  return hits.length === 1 ? hits[0].group_id : null;
}

/**
 * 担当講師の名前から講師グループを引く。
 * 社員の名前はほとんどのグループ名に入っているので、照合から外さないと誤爆する。
 */
const STAFF_IN_GROUP_NAME = ["酒井駿介", "岩本武士", "末安えな"];
async function findTeacherGroup(env: Env, teacherName: string | null): Promise<string | null> {
  if (!teacherName) return null;
  for (const raw of teacherName.split(/[・,、]/)) {
    const t = normalizeName(raw).split("（")[0];
    if (t.length < 3 || STAFF_IN_GROUP_NAME.includes(t)) continue;
    const hit = await findGroupByName(env, "teacher", t);
    if (hit) return hit;
  }
  return null;
}

/** そのグループIDがgroupsに入っているか（FK違反で落とさないための確認） */
async function groupExists(env: Env, groupId: string | null): Promise<boolean> {
  if (!groupId) return false;
  const row = await env.DB.prepare(`SELECT group_id FROM groups WHERE group_id = ?`)
    .bind(groupId)
    .first();
  return !!row;
}

/**
 * Notionの生徒DB2つを読んで、D1のstudentsへ流し込む。
 * D1に無い在籍者はここで作る。グループはグループ名から引いて紐付け、
 * NotionのLINEグループIDが空なら同じIDを書き戻す（毎日の監視に入っていない生徒でも、
 * グループに公式LINEを招待した翌朝には紐付く）。引けなければ unmatched_in_notion に出す。
 * （2026-10-23まで新規作成をしていなかったため、短期プログラムの生徒が
 *  まとめて監視対象から漏れていた。）
 */
export async function syncStudentsFromNotion(env: Env): Promise<SyncReport> {
  const ranAt = new Date().toISOString();
  if (!env.NOTION_TOKEN) {
    return {
      ran_at: ranAt,
      notion_students: 0,
      updated: [],
      created: [],
      group_id_written: [],
      group_linked_in_d1: [],
      unmatched_in_notion: [],
      d1_without_notion: [],
      skipped_reason: "NOTION_TOKEN が未設定です（wrangler secret put NOTION_TOKEN）",
    };
  }

  const teachers = await fetchTeacherNames(env);
  const pages = [...(await queryAll(env, DS_TAIKEN)), ...(await queryAll(env, DS_JUKUSEI))];

  // 同じ生徒が両DBにいるときは、段階が進んでいるほうを採用する
  const rank = { enrolled: 3, trial: 2, inactive: 1 } as const;
  const byPage = new Map<string, NotionStudent>();
  const byName = new Map<string, NotionStudent>();
  for (const page of pages) {
    const s = toNotionStudent(page, teachers);
    if (!s) continue;
    byPage.set(s.pageId, s);
    const key = normalizeName(s.name);
    const prev = byName.get(key);
    if (!prev || rank[s.status] > rank[prev.status]) byName.set(key, s);
  }

  const d1 = (
    await env.DB.prepare(
      `SELECT id, name, student_group_id, business, status, teacher_name, target_university,
              trial_start_date, notion_page_id
       FROM students`
    ).all<D1Student>()
  ).results;

  const updated: SyncReport["updated"] = [];
  const matchedPages = new Set<string>();
  const withoutNotion: string[] = [];
  const groupWritten: SyncReport["group_id_written"] = [];
  const groupLinked: string[] = [];
  const unmatched: string[] = [];

  /** Notionの値が生きていればそれを使い、無ければグループ名から引く */
  const resolveGroup = async (s: NotionStudent): Promise<string | null> =>
    (await groupExists(env, s.lineGroupId))
      ? s.lineGroupId
      : await findGroupByName(env, "student", normalizeName(s.name));

  /** 引けたグループIDを、Notionが空のときだけ書き戻す */
  const writeBackGroupId = async (s: NotionStudent, groupId: string | null) => {
    if (!groupId || s.lineGroupId === groupId) return;
    try {
      await notionFetch(env, `/pages/${s.pageId}`, {
        method: "PATCH",
        body: JSON.stringify({
          properties: {
            LINEグループID: { rich_text: [{ type: "text", text: { content: groupId } }] },
          },
        }),
      });
      groupWritten.push({ name: s.name, group_id: groupId });
    } catch (e) {
      console.error(`LINEグループIDの書き戻しに失敗: ${s.name}`, e);
    }
  };

  for (const row of d1) {
    const src = row.notion_page_id
      ? (byPage.get(dashless(row.notion_page_id)) ?? byName.get(normalizeName(row.name)))
      : byName.get(normalizeName(row.name));
    if (!src) {
      if (!row.notion_page_id) withoutNotion.push(row.name);
      continue;
    }
    matchedPages.add(src.pageId);

    if (src.status !== "inactive") {
      const group = await resolveGroup(src);
      if (group && row.student_group_id !== group) {
        await env.DB.prepare(
          `UPDATE students SET student_group_id = ?, updated_at = datetime('now') WHERE id = ?`
        )
          .bind(group, row.id)
          .run();
        groupLinked.push(src.name);
      }
      await writeBackGroupId(src, group);
      if (!group) unmatched.push(src.name);
    }

    const changes: string[] = [];
    if (row.name !== src.name) changes.push(`名前 ${row.name}→${src.name}`);
    if (row.business !== src.business) changes.push(`事業 ${row.business}→${src.business}`);
    if (row.status !== src.status) changes.push(`状況 ${row.status}→${src.status}`);
    if ((row.teacher_name ?? "") !== (src.teacherName ?? ""))
      changes.push(`担当 ${row.teacher_name ?? "未設定"}→${src.teacherName ?? "未設定"}`);
    if ((row.target_university ?? "") !== (src.targetUniversity ?? "")) changes.push("志望校");
    if ((row.trial_start_date ?? "") !== (src.trialStartDate ?? "")) changes.push("体験開始日");
    if (dashless(row.notion_page_id) !== src.pageId) changes.push("Notionページ紐付け");

    if (changes.length === 0) continue;

    await env.DB.prepare(
      `UPDATE students
         SET name = ?, business = ?, status = ?, teacher_name = ?, target_university = ?,
             trial_start_date = ?, notion_page_id = ?,
             notion_synced_at = datetime('now'), updated_at = datetime('now')
       WHERE id = ?`
    )
      .bind(
        src.name,
        src.business,
        src.status,
        src.teacherName,
        src.targetUniversity,
        src.trialStartDate,
        src.pageId,
        row.id
      )
      .run();
    updated.push({ name: src.name, changes });
  }

  // Notionにいて、D1に対応する行が無い在籍者をここで作る
  const created: SyncReport["created"] = [];
  const seenNames = new Set(d1.map((r) => normalizeName(r.name)));
  for (const s of byPage.values()) {
    if (s.status === "inactive" || matchedPages.has(s.pageId)) continue;
    const key = normalizeName(s.name);
    if (seenNames.has(key)) continue; // 両DBに同じ生徒がいる場合は1行だけ作る
    seenNames.add(key);

    const studentGroup = await resolveGroup(s);
    const teacherGroup = await findTeacherGroup(env, s.teacherName);

    await env.DB.prepare(
      `INSERT INTO students
         (name, business, status, student_group_id, teacher_group_id, teacher_name,
          target_university, trial_start_date, notion_page_id, notion_synced_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
    )
      .bind(
        s.name,
        s.business,
        s.status,
        studentGroup,
        teacherGroup,
        s.teacherName,
        s.targetUniversity,
        s.trialStartDate,
        s.pageId
      )
      .run();

    created.push({ name: s.name, student_group: studentGroup, teacher_group: teacherGroup });
    await writeBackGroupId(s, studentGroup);
    if (!studentGroup) unmatched.push(s.name);
  }

  return {
    ran_at: ranAt,
    notion_students: byPage.size,
    updated,
    created,
    group_id_written: groupWritten,
    group_linked_in_d1: groupLinked,
    unmatched_in_notion: unmatched,
    d1_without_notion: withoutNotion,
  };
}

/* ---------------- 第2段階: D1 → Notion ---------------- */

export interface ReportStatusInput {
  student_id: number;
  name: string;
  last_student_message_at: string | null;
  report_gap_days: number | null;
  report_stalled: boolean;
  unanswered_count: number;
  unanswered_report_count?: number;
  skip_progress: boolean;
}

/** Notionの「日報の状況」に入れる1行。人が読んで、そのまま手を打てる粒度にする */
export function buildReportStatusText(a: ReportStatusInput, lastDate: string | null): string {
  if (a.skip_progress) return "日報の監視対象外";
  const last = lastDate ? `最終 ${lastDate.slice(5).replace("-", "/")}` : "記録なし";
  const parts: string[] = [];
  if (a.report_stalled && a.report_gap_days !== null) parts.push(`日報が${a.report_gap_days}日止まっています`);
  else if (a.report_gap_days !== null && a.report_gap_days <= 1) parts.push("日報は続いています");
  else if (a.report_gap_days !== null) parts.push(`日報は${a.report_gap_days}日空いています`);
  else parts.push("日報の記録なし");
  if (a.unanswered_count > 0) parts.push(`未回答の質問 ${a.unanswered_count}件`);
  if ((a.unanswered_report_count ?? 0) > 0) parts.push(`日報への未返信 ${a.unanswered_report_count}件`);
  return `${parts.join("／")}（${last}）`;
}

function jstDate(iso: string | null): string | null {
  if (!iso) return null;
  return new Date(new Date(iso).getTime() + 9 * 3600_000).toISOString().slice(0, 10);
}

/**
 * 分析結果の日報まわりをNotionの生徒ページへ書き戻す。
 * 前回書いた内容と同じなら投げない（Workerのサブリクエスト数とNotionのレート制限を抑える）。
 */
export async function writeBackReportStatus(env: Env, analyses: ReportStatusInput[]): Promise<WritebackReport> {
  const ranAt = new Date().toISOString();
  if (!env.NOTION_TOKEN) {
    return {
      ran_at: ranAt,
      written: [],
      unchanged: 0,
      no_page: [],
      failed: [],
      skipped_reason: "NOTION_TOKEN が未設定です（wrangler secret put NOTION_TOKEN）",
    };
  }

  const rows = (
    await env.DB.prepare(
      `SELECT id, notion_page_id, last_report_status_text, last_report_date FROM students`
    ).all<{ id: number; notion_page_id: string | null; last_report_status_text: string | null; last_report_date: string | null }>()
  ).results;
  const byId = new Map(rows.map((r) => [r.id, r]));

  const written: WritebackReport["written"] = [];
  const failed: WritebackReport["failed"] = [];
  const noPage: string[] = [];
  let unchanged = 0;

  for (const a of analyses) {
    const row = byId.get(a.student_id);
    if (!row?.notion_page_id) {
      noPage.push(a.name);
      continue;
    }
    const lastDate = jstDate(a.last_student_message_at);
    const text = buildReportStatusText(a, lastDate);
    if (row.last_report_status_text === text && (row.last_report_date ?? null) === lastDate) {
      unchanged++;
      continue;
    }

    try {
      await notionFetch(env, `/pages/${row.notion_page_id}`, {
        method: "PATCH",
        body: JSON.stringify({
          properties: {
            日報の状況: { rich_text: [{ type: "text", text: { content: text.slice(0, 2000) } }] },
            日報最終提出日: lastDate ? { date: { start: lastDate } } : { date: null },
          },
        }),
      });
      await env.DB.prepare(
        `UPDATE students SET last_report_status_text = ?, last_report_date = ? WHERE id = ?`
      )
        .bind(text, lastDate, a.student_id)
        .run();
      written.push({ name: a.name, text });
    } catch (e) {
      failed.push({ name: a.name, detail: String(e).slice(0, 200) });
    }
  }

  return { ran_at: ranAt, written, unchanged, no_page: noPage, failed };
}
