import type { APIAttachment, APIInteractionResponse } from "discord-api-types/v10";
import { UserFacingError } from "../errors";
import { detectFormat, MAX_FILE_BYTES } from "../quiz/format";
import type { HandlerContext } from "./context";
import { defer } from "./defer";
import { uploadPack } from "./pack";
import type { Admin } from "./permissions";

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

/**
 * アップロードされたファイルを、サーバー専用のクイズパックとして登録・更新する。
 * 出題できなくなるゲートがあれば、保存せずに確認の画面を表示する。
 */
export function importPack(
  ctx: HandlerContext,
  interaction: { application_id: string; token: string },
  admin: Admin,
  attachment: APIAttachment | undefined,
): APIInteractionResponse {
  if (!attachment) throw new UserFacingError("Could not get the file.");
  const format = detectFormat(attachment.filename);
  if (!format) throw new UserFacingError("Supported file types are .yaml, .yml and .json.");
  return defer(ctx, interaction, "reply", async () =>
    uploadPack(ctx, admin, { format, content: await download(ctx, attachment.url) }),
  );
}
