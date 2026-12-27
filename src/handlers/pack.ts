import type { APIInteractionResponse, APIInteractionResponseCallbackData } from "discord-api-types/v10";
import type { PackConfirmation } from "../db/schema";
import { describePackChange } from "../discord/activity-messages";
import { packChangeScreen, packScreen, packsScreen } from "../discord/admin-messages";
import { truncate } from "../discord/messages";
import { UserFacingError } from "../errors";
import { MAX_FILE_BYTES, parseQuizPack, serializeQuizPack, type PackFile, type QuizPackInput } from "../quiz/format";
import { assessImpact } from "../quiz/impact";
import { buildPackUpsert } from "../quiz/pack-sql";
import type { Candidate } from "../quiz/sampling";
import {
  applyPackChange,
  buildPackDelete,
  createConfirmation,
  discardConfirmation,
  findConfirmation,
} from "../services/pack-changes";
import { listPacks, readQuizState, requireGuildPack, type GuildPack } from "../services/packs";
import type { HandlerContext } from "./context";
import { defer } from "./defer";
import { assertCanAccessQuestions, type Admin } from "./permissions";

type Message = APIInteractionResponseCallbackData;

type PackChange =
  | { kind: "upload"; pack: QuizPackInput; file: PackFile }
  /** `packId` のパックを削除する */
  | { kind: "delete"; packId: string };

/** 影響の判定中にほかの変更が保存されたとき、判定からやり直す回数の上限 */
const MAX_ATTEMPTS = 3;

const confirmationGone = () =>
  new UserFacingError("This confirmation has expired or was already used, so nothing was changed. Please start again from the panel.");

const packChanged = () =>
  new UserFacingError(
    "Someone else changed or deleted this quiz pack in the meantime, so nothing was changed. Check the current version under **Quiz packs**, then try again.",
  );

const usable = (pack: QuizPackInput): Candidate[] =>
  pack.questions.filter((q) => q.enabled).map((q) => ({ id: `new:${q.key}`, source: "guild", category: q.category }));

async function describeDone(ctx: HandlerContext, admin: Admin, change: PackChange, name: string): Promise<Message> {
  if (change.kind === "delete") {
    return { content: `🗑 Deleted quiz pack "${truncate(name, 100)}".`, ...packsScreen(await listPacks(ctx.db, admin.guildId)) };
  }
  const { pack } = change;
  const categories = [...new Set(pack.questions.map((q) => `\`${q.category}\``))].sort();
  return {
    content: truncate(
      `✅ Saved quiz pack "${pack.name}" (\`${pack.slug}\`).\nQuestions: ${pack.questions.length}\nCategories: ${categories.join(", ")}\n\nTo use it, open a gate and choose **Questions**.`,
      2000,
    ),
  };
}

/**
 * パックを更新または削除する。削除するとき、または更新で出題できなくなるゲートがあるときは、
 * 保存せずに確認の画面を返す。`confirmation` は本人が確定した確認で、対象のパックが変わっていれば保存せず、
 * 示していなかったゲートも出題できなくなるなら、もう一度確認する。
 */
async function changePack(
  ctx: HandlerContext,
  admin: Admin,
  change: PackChange,
  confirmation?: PackConfirmation,
): Promise<Message> {
  const { guildId, userId } = admin;
  const version = (pack: { id: string; revision: number } | undefined) => pack && `${pack.id}:${pack.revision}`;
  let expected = confirmation && version({ id: confirmation.packId, revision: confirmation.packRevision });

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const state = await readQuizState(ctx.db, guildId);
    const target = state.packs.find(
      (p) => p.guildId === guildId && (change.kind === "delete" ? p.id === change.packId : p.slug === change.pack.slug),
    );
    if (attempt === 1 && !confirmation) expected = version(target);
    // 連打などで先に確定していれば、変更済みと伝えるより使用済みと伝える
    if (confirmation && !(await findConfirmation(ctx.db, admin, confirmation.id, ctx.now()))) throw confirmationGone();
    if (version(target) !== expected) throw packChanged();
    if (change.kind === "delete" && !target) throw new UserFacingError("Quiz pack not found. It may have been deleted.");

    const before = state.questions.filter((q) => q.packId === target?.id);
    const others = state.questions.filter((q) => q.packId !== target?.id);
    const after = change.kind === "upload" ? usable(change.pack) : [];
    // 同じ slug の上書きだけでなく、別パックの追加でも同じカテゴリのゲートは易しくできる
    await assertCanAccessQuestions(ctx, admin, [...before, ...after], state.gates);

    const impact = assessImpact(state.gates, others, before, after);
    const breaking = impact.filter((gate) => gate.status === "breaks").map((gate) => gate.id);
    const accepted = confirmation
      ? breaking.every((id) => confirmation.breakingGates.includes(id))
      : change.kind === "upload" && breaking.length === 0;
    if (!accepted && target) {
      const pack = await requireGuildPack(ctx.db, guildId, target.id);
      if (pack.revision !== target.revision) throw packChanged();
      const id = await createConfirmation(
        ctx.db,
        {
          guildId,
          userId,
          packId: target.id,
          packRevision: target.revision,
          breakingGates: breaking,
          upload: change.kind === "upload" ? change.file : null,
        },
        ctx.now(),
      );
      return packChangeScreen({
        confirmationId: id,
        pack,
        questionCount: change.kind === "upload" ? change.pack.questions.length : null,
        impact,
        changed: confirmation !== undefined,
      });
    }

    const statements =
      change.kind === "upload" ? buildPackUpsert(change.pack, { guildId }) : [buildPackDelete(guildId, change.packId)];
    if (await applyPackChange(ctx.env.DB, state, statements, confirmation?.id ?? null)) {
      ctx.activity.admin(
        describePackChange(
          target,
          change.kind === "upload" ? change.pack : null,
          impact.filter((gate) => gate.status === "breaks").map((gate) => gate.title),
        ),
      );
      return describeDone(ctx, admin, change, target?.name ?? "");
    }
  }
  throw new UserFacingError("Other changes were being saved at the same time, so nothing was changed. Please try again.");
}

export const uploadPack = (ctx: HandlerContext, admin: Admin, file: PackFile): Promise<Message> =>
  changePack(ctx, admin, { kind: "upload", file, pack: parseQuizPack(file.content, file.format) });

/** 確認の画面を返す。 */
export const requestPackDelete = (ctx: HandlerContext, admin: Admin, packId: string): Promise<Message> =>
  changePack(ctx, admin, { kind: "delete", packId });

/** 確認の画面で示した変更を確定する。 */
export async function confirmPackChange(ctx: HandlerContext, admin: Admin, id: string): Promise<Message> {
  const confirmation = await findConfirmation(ctx.db, admin, id, ctx.now());
  if (!confirmation) throw confirmationGone();
  const { upload: file, packId } = confirmation;
  const change: PackChange = file
    ? { kind: "upload", file, pack: parseQuizPack(file.content, file.format) }
    : { kind: "delete", packId };
  return changePack(ctx, admin, change, confirmation);
}

export async function cancelPackChange(ctx: HandlerContext, admin: Admin, id: string): Promise<Message> {
  const discarded = await discardConfirmation(ctx.db, admin, id);
  if (!discarded) throw confirmationGone();
  const content = "Canceled. Nothing was changed.";
  // 削除の確認はパックの画面から開くため、そこへ戻る
  return discarded.upload ? { content } : { content, ...packScreen(await requireGuildPack(ctx.db, admin.guildId, discarded.packId)) };
}

/** パックをファイルにして、本人だけに見えるメッセージで返す。 */
export function downloadPack(
  ctx: HandlerContext,
  interaction: { application_id: string; token: string },
  admin: Admin,
  pack: GuildPack,
): APIInteractionResponse {
  return defer(ctx, interaction, "reply", async () => {
    // 無効な問題も正解を含み、後から有効にされうるため、すべてのカテゴリを確認する
    await assertCanAccessQuestions(
      ctx,
      admin,
      pack.questions.map((q) => ({ source: "guild", category: q.category })),
    );
    const { format, content } = serializeQuizPack({
      slug: pack.slug,
      name: pack.name,
      description: pack.description,
      difficulty: pack.difficulty,
      questions: pack.questions.map((q) => ({
        key: q.questionKey,
        category: q.category,
        type: q.type,
        prompt: q.prompt,
        choices: q.choices,
        answers: q.answers,
        explanation: q.explanation,
        difficulty: q.difficulty,
        enabled: q.enabled,
      })),
    });
    const notes = [`📄 Quiz pack "${truncate(pack.name, 100)}". The file includes the answers.`];
    if (new TextEncoder().encode(content).length > MAX_FILE_BYTES) {
      notes.push(`It is larger than the ${MAX_FILE_BYTES / 1024}KB upload limit, so split it before uploading it again.`);
    }
    return { content: notes.join("\n"), file: { name: `${pack.slug}.${format}`, content } };
  });
}
