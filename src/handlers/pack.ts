import {
  InteractionResponseType,
  MessageFlags,
  type APIInteractionResponse,
  type APIInteractionResponseCallbackData,
} from "discord-api-types/v10";
import { deletePackScreen, packsScreen } from "../discord/admin-messages";
import { truncate } from "../discord/messages";
import { editOriginalResponse } from "../discord/rest";
import { MAX_FILE_BYTES, serializeQuizPack } from "../quiz/format";
import { drawQuestionIds, InsufficientQuestionsError, type Candidate } from "../quiz/sampling";
import type { GateRule } from "../quiz/rules";
import { listGates } from "../services/gates";
import { deleteGuildPack, findCandidates, listPacks, type GuildPack } from "../services/packs";
import type { HandlerContext } from "./context";
import { assertCanChangeQuestions, type Admin } from "./permissions";

function canDraw(candidates: Candidate[], rules: GateRule[]): boolean {
  try {
    drawQuestionIds(candidates, rules);
    return true;
  } catch (error) {
    if (error instanceof InsufficientQuestionsError) return false;
    throw error;
  }
}

/** 削除の確認画面。このパックから出題するゲートと、開始できなくなるかを示す。 */
export async function confirmPackDelete(ctx: HandlerContext, pack: GuildPack): Promise<APIInteractionResponseCallbackData> {
  const guildId = pack.guildId!;
  const own = new Set(pack.questions.map((q) => q.id));
  const affected = [];
  for (const gate of await listGates(ctx.db, guildId)) {
    const candidates = await findCandidates(ctx.db, guildId, gate.rules);
    if (!candidates.some((c) => own.has(c.id))) continue;
    const remaining = candidates.filter((c) => !own.has(c.id));
    affected.push({ title: gate.title, breaks: !canDraw(remaining, gate.rules) });
  }
  return deletePackScreen(pack, affected);
}

export async function removePack(
  ctx: HandlerContext,
  admin: Admin,
  pack: GuildPack,
): Promise<APIInteractionResponseCallbackData> {
  await assertCanChangeQuestions(
    ctx,
    admin,
    pack.questions.filter((q) => q.enabled).map((q) => q.category),
  );
  await deleteGuildPack(ctx.db, admin.guildId, pack.id);
  const content = `🗑 Deleted quiz pack "${truncate(pack.name, 100)}".`;
  return { content, ...packsScreen(await listPacks(ctx.db, admin.guildId)) };
}

/** パックをファイルにして、本人だけに見えるメッセージで返す。 */
export function downloadPack(
  ctx: HandlerContext,
  interaction: { application_id: string; token: string },
  pack: GuildPack,
): APIInteractionResponse {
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
  const file = { name: `${pack.slug}.${format}`, content };
  const notes = [`📄 Quiz pack "${truncate(pack.name, 100)}". The file includes the answers.`];
  if (new TextEncoder().encode(content).length > MAX_FILE_BYTES) {
    notes.push(`It is larger than the ${MAX_FILE_BYTES / 1024}KB upload limit, so split it before uploading it again.`);
  }
  // 添付は multipart で送るため、先に応答してから上書きする
  ctx.waitUntil(
    editOriginalResponse(
      ctx,
      { applicationId: interaction.application_id, token: interaction.token },
      { content: notes.join("\n"), allowed_mentions: { parse: [] } },
      file,
    ).catch((error) => ctx.report({ title: "Failed to send quiz pack file", cause: error })),
  );
  return {
    type: InteractionResponseType.DeferredChannelMessageWithSource,
    data: { flags: MessageFlags.Ephemeral },
  };
}
