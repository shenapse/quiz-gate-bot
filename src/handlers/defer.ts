import {
  InteractionResponseType,
  MessageFlags,
  type APIInteractionResponse,
  type APIInteractionResponseCallbackData,
  type RESTPatchAPIInteractionOriginalResponseJSONBody,
} from "discord-api-types/v10";
import { replacement, truncate } from "../discord/messages";
import { editOriginalResponse, sendFollowup } from "../discord/rest";
import { UserFacingError } from "../errors";
import type { HandlerContext } from "./context";

export type DeferredMessage = APIInteractionResponseCallbackData & { file?: { name: string; content: string } };

/**
 * Discord の応答期限（3秒）を超えうる処理を、先に応答してから行い、結果を後から表示する。
 * `reply` は本人だけに見える新しいメッセージ、`update` は操作したメッセージの書き換えになる。
 * `update` の失敗は、操作中の画面を残すため別のメッセージで伝える。
 */
export function defer(
  ctx: HandlerContext,
  interaction: { application_id: string; token: string },
  mode: "reply" | "update",
  task: () => Promise<DeferredMessage>,
): APIInteractionResponse {
  const target = { applicationId: interaction.application_id, token: interaction.token };
  const edit = ({ file, ...message }: DeferredMessage) =>
    editOriginalResponse(ctx, target, replacement(message) as RESTPatchAPIInteractionOriginalResponseJSONBody, file);

  const run = async () => {
    let message: DeferredMessage;
    try {
      message = await task();
    } catch (error) {
      if (!(error instanceof UserFacingError)) ctx.report({ title: "Interaction failed", cause: error });
      const reason = error instanceof UserFacingError ? error.message : "Something went wrong. Please try again in a moment.";
      const content = truncate(`❌ ${reason}`, 2000);
      return mode === "reply" ? edit({ content }) : sendFollowup(ctx, target, content);
    }
    return edit(message);
  };
  ctx.waitUntil(run().catch((error) => ctx.report({ title: "Failed to show the result", cause: error })));

  return mode === "reply"
    ? { type: InteractionResponseType.DeferredChannelMessageWithSource, data: { flags: MessageFlags.Ephemeral } }
    : { type: InteractionResponseType.DeferredMessageUpdate };
}
