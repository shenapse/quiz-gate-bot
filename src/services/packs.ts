import { and, count, eq, isNull, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/client";
import { gates, questions, quizPacks, type Gate, type QuizPack } from "../db/schema";
import { UserFacingError } from "../errors";
import { categoryAncestry, descendantRange } from "../quiz/category";
import type { PackQuestion } from "../quiz/impact";
import type { CategoryRef, GateRule, QuizSource } from "../quiz/rules";
import type { Candidate, CategoryCount } from "../quiz/sampling";
import type { QuestionSnapshot } from "../quiz/types";

/** 他サーバーのパックを決して含めないための唯一の条件生成箇所 */
const ownedBy = (source: QuizSource, guildId: string): SQL =>
  source === "builtin" ? isNull(quizPacks.guildId) : eq(quizPacks.guildId, guildId);

const visibleTo = (guildId: string): SQL => or(ownedBy("builtin", guildId), ownedBy("guild", guildId))!;

const toSource = (guildId: string | null): QuizSource => (guildId === null ? "builtin" : "guild");

export interface PackSummary {
  id: string;
  source: QuizSource;
  slug: string;
  name: string;
  difficulty: string | null;
  questionCount: number;
}

export async function listPacks(db: Db, guildId: string): Promise<PackSummary[]> {
  const rows = await db
    .select({
      id: quizPacks.id,
      guildId: quizPacks.guildId,
      slug: quizPacks.slug,
      name: quizPacks.name,
      difficulty: quizPacks.difficulty,
      questionCount: count(questions.id),
    })
    .from(quizPacks)
    .leftJoin(questions, and(eq(questions.packId, quizPacks.id), eq(questions.enabled, true)))
    .where(visibleTo(guildId))
    .groupBy(quizPacks.id)
    .orderBy(sql`${quizPacks.guildId} IS NOT NULL`, quizPacks.slug);
  return rows.map(({ guildId: owner, ...row }) => ({ ...row, source: toSource(owner) }));
}

const ownPack = (guildId: string, id: string) => and(ownedBy("guild", guildId), eq(quizPacks.id, id));

/** サーバー専用パックを、問題を登録順に含めて読み込む。組み込みと他サーバーのパックは対象外。 */
export async function requireGuildPack(db: Db, guildId: string, id: string) {
  const pack = await db.query.quizPacks.findFirst({ where: ownPack(guildId, id) });
  if (!pack) throw new UserFacingError("Quiz pack not found. It may have been deleted.");
  const list = await db.select().from(questions).where(eq(questions.packId, id)).orderBy(sql`${questions}.rowid`);
  return { ...pack, questions: list };
}

export type GuildPack = Awaited<ReturnType<typeof requireGuildPack>>;

/** 出題に関わる、サーバーの同じ時点の状態 */
export interface QuizState {
  guildId: string;
  gates: Gate[];
  /** 組み込みパックを含む */
  packs: Pick<QuizPack, "id" | "guildId" | "slug" | "name" | "revision">[];
  /** 有効な問題 */
  questions: PackQuestion[];
}

export async function readQuizState(db: Db, guildId: string): Promise<QuizState> {
  const [gateRows, packRows, questionRows] = await db.batch([
    db.select().from(gates).where(eq(gates.guildId, guildId)).orderBy(gates.createdAt, gates.id),
    db
      .select({
        id: quizPacks.id,
        guildId: quizPacks.guildId,
        slug: quizPacks.slug,
        name: quizPacks.name,
        revision: quizPacks.revision,
      })
      .from(quizPacks)
      .where(visibleTo(guildId)),
    db
      .select({ id: questions.id, packId: questions.packId, category: questions.category, guildId: quizPacks.guildId })
      .from(questions)
      .innerJoin(quizPacks, eq(questions.packId, quizPacks.id))
      .where(and(eq(questions.enabled, true), visibleTo(guildId))),
  ]);
  return {
    guildId,
    gates: gateRows,
    packs: packRows,
    questions: questionRows.map(({ guildId: owner, ...row }) => ({ ...row, source: toSource(owner) })),
  };
}

/** 出題済みの問題が、今属しているカテゴリ。削除された問題は含まない。 */
export async function listCategoriesOf(db: Db, questionIds: readonly string[]): Promise<CategoryRef[]> {
  const rows = await db
    .selectDistinct({ category: questions.category, guildId: quizPacks.guildId })
    .from(questions)
    .innerJoin(quizPacks, eq(questions.packId, quizPacks.id))
    .where(sql`${questions.id} IN (SELECT value FROM json_each(${JSON.stringify(questionIds)}))`);
  return rows.map((row) => ({ category: row.category, source: toSource(row.guildId) }));
}

export interface CategorySummary {
  source: QuizSource;
  category: string;
  /** 配下のカテゴリも含む出題可能な問題数 */
  questionCount: number;
  difficulties: string[];
}

export async function listCategories(db: Db, guildId: string): Promise<CategorySummary[]> {
  const difficulty = sql<string | null>`COALESCE(${questions.difficulty}, ${quizPacks.difficulty})`;
  const rows = await db
    .select({ guildId: quizPacks.guildId, category: questions.category, difficulty, questionCount: count() })
    .from(questions)
    .innerJoin(quizPacks, eq(questions.packId, quizPacks.id))
    .where(and(eq(questions.enabled, true), visibleTo(guildId)))
    .groupBy(quizPacks.guildId, questions.category, difficulty);

  // 親カテゴリを選ぶと配下も出題対象になるため、件数も祖先へ積み上げる
  const summaries = new Map<string, CategorySummary>();
  for (const row of rows) {
    const rowSource = toSource(row.guildId);
    for (const category of categoryAncestry(row.category)) {
      const key = `${rowSource}:${category}`;
      const summary = summaries.get(key) ?? { source: rowSource, category, questionCount: 0, difficulties: [] };
      summary.questionCount += row.questionCount;
      if (row.difficulty && !summary.difficulties.includes(row.difficulty)) summary.difficulties.push(row.difficulty);
      summaries.set(key, summary);
    }
  }
  // "year-9-10" や "Year 9" が "year-11-12" や "Year 10" より前に並ぶよう、数値として比較する
  const { compare } = new Intl.Collator("en", { numeric: true });
  for (const { difficulties } of summaries.values()) difficulties.sort(compare);
  return [...summaries.entries()].sort(([a], [b]) => compare(a, b)).map(([, summary]) => summary);
}

/** 出題できる問題数を、問題を1件ずつ読み込まずにカテゴリごとに集計する。 */
export async function countQuestions(db: Db, guildId: string): Promise<CategoryCount[]> {
  const rows = await db
    .select({ guildId: quizPacks.guildId, category: questions.category, questionCount: count() })
    .from(questions)
    .innerJoin(quizPacks, eq(questions.packId, quizPacks.id))
    .where(and(eq(questions.enabled, true), visibleTo(guildId)))
    .groupBy(quizPacks.guildId, questions.category);
  return rows.map(({ guildId: owner, ...row }) => ({ ...row, source: toSource(owner) }));
}

/** ルールのいずれかに該当する有効な問題の id を登録順に返す。 */
export async function findCandidates(db: Db, guildId: string, rules: readonly GateRule[]): Promise<Candidate[]> {
  // 条件が空だと全問題に一致してしまう
  if (rules.length === 0) return [];
  const conditions = rules.map((rule) => {
    const { from, to } = descendantRange(rule.category);
    return and(
      ownedBy(rule.source, guildId),
      sql`(${questions.category} = ${rule.category} OR (${questions.category} >= ${from} AND ${questions.category} < ${to}))`,
    );
  });
  const rows = await db
    .select({ id: questions.id, category: questions.category, guildId: quizPacks.guildId })
    .from(questions)
    .innerJoin(quizPacks, eq(questions.packId, quizPacks.id))
    .where(and(eq(questions.enabled, true), or(...conditions)))
    .orderBy(sql`${questions}.rowid`);
  return rows.map((row) => ({ id: row.id, category: row.category, source: toSource(row.guildId) }));
}

/** 指定した id の順序を保って問題のスナップショットを読み込む。 */
export async function loadSnapshots(db: Db, ids: readonly string[]): Promise<QuestionSnapshot[]> {
  const rows = await db
    .select({ question: questions, packDifficulty: quizPacks.difficulty })
    .from(questions)
    .innerJoin(quizPacks, eq(questions.packId, quizPacks.id))
    .where(sql`${questions.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`);
  const byId = new Map(rows.map((row) => [row.question.id, row]));
  return ids.flatMap((id) => {
    const row = byId.get(id);
    if (!row) return [];
    const { question } = row;
    return {
      questionId: id,
      category: question.category,
      type: question.type,
      prompt: question.prompt,
      choices: question.choices,
      answers: question.answers,
      explanation: question.explanation,
      difficulty: question.difficulty ?? row.packDifficulty,
    };
  });
}
