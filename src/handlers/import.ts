import {
  InteractionResponseType,
  MessageFlags,
  type APIAttachment,
  type APIInteractionResponse,
} from "discord-api-types/v10";
import { truncate } from "../discord/messages";
import { editOriginalResponse } from "../discord/rest";
import { UserFacingError } from "../errors";
import { detectFormat, MAX_FILE_BYTES, parseQuizPack } from "../quiz/format";
import { listGuildCategories, upsertPack } from "../services/packs";
import type { HandlerContext } from "./context";
import { assertCanChangeQuestions, type Admin } from "./permissions";

const DOWNLOAD_TIMEOUT_MS = 10_000;

async function download(ctx: HandlerContext, url: string): Promise<string> {
  const tooLarge = () => new UserFacingError(`The file is too large (limit ${MAX_FILE_BYTES / 1024}KB).`);
  let response: Response;
  try {
    response = await ctx.fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  } catch {
    throw new UserFacingError("Could not download the file.");
  }
  if (!response.ok) throw new UserFacingError(`Could not download the file (HTTP ${response.status}).`);
  if (Number(response.headers.get("content-length") ?? 0) > MAX_FILE_BYTES) throw tooLarge();

  // Content-Length は信用せず、読み込みながら上限を確認する
  const decoder = new TextDecoder();
  let content = "";
  let size = 0;
  const reader = response.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_FILE_BYTES) {
      await reader.cancel();
      throw tooLarge();
    }
    content += decoder.decode(value, { stream: true });
  }
  return content + decoder.decode();
}

/** アップロードされたファイルを、サーバー専用のクイズパックとして登録・更新する。 */
export function importPack(
  ctx: HandlerContext,
  interaction: { application_id: string; token: string },
  admin: Admin,
  attachment: APIAttachment | undefined,
): APIInteractionResponse {
  if (!attachment) throw new UserFacingError("Could not get the file.");
  const format = detectFormat(attachment.filename);
  if (!format) throw new UserFacingError("Supported file types are .yaml, .yml and .json.");

  const run = async (): Promise<string> => {
    try {
      const pack = parseQuizPack(await download(ctx, attachment.url), format);
      // 同じ slug の上書きだけでなく、別パックの追加でも同じカテゴリのゲートは易しくできる
      await assertCanChangeQuestions(ctx, admin, [
        ...(await listGuildCategories(ctx.db, admin.guildId, pack.slug)),
        ...pack.questions.filter((q) => q.enabled).map((q) => q.category),
      ]);
      await upsertPack(ctx.env.DB, pack, { guildId: admin.guildId });
      const categories = [...new Set(pack.questions.map((q) => `\`${q.category}\``))].sort();
      return `✅ Saved quiz pack "${pack.name}" (\`${pack.slug}\`).\nQuestions: ${pack.questions.length}\nCategories: ${categories.join(", ")}\n\nTo use it, open a gate and choose **Questions**.`;
    } catch (error) {
      if (error instanceof UserFacingError) return `❌ ${error.message}`;
      ctx.report({ title: "Quiz import failed", cause: error });
      return "❌ Something went wrong while saving the quiz pack. Please try again in a moment.";
    }
  };
  // ダウンロードが3秒を超えうるため、先に応答してから結果で上書きする
  ctx.waitUntil(
    run()
      .then((content) =>
        editOriginalResponse(
          ctx,
          { applicationId: interaction.application_id, token: interaction.token },
          { content: truncate(content, 2000), allowed_mentions: { parse: [] } },
        ),
      )
      .catch((error) => ctx.report({ title: "Failed to report import result", cause: error })),
  );
  return {
    type: InteractionResponseType.DeferredChannelMessageWithSource,
    data: { flags: MessageFlags.Ephemeral },
  };
}
