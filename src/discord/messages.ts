import {
  ButtonStyle,
  ComponentType,
  InteractionResponseType,
  MessageFlags,
  type APIActionRowComponent,
  type APIButtonComponent,
  type APIComponentInMessageActionRow,
  type APIEmbed,
  type APIInteractionResponse,
  type APIInteractionResponseCallbackData,
} from "discord-api-types/v10";
import type { Gate } from "../db/schema";
import { isCorrect } from "../quiz/scoring";
import type { QuestionSnapshot } from "../quiz/types";
import type { SessionWithGate } from "../services/sessions";

const COLOR = { info: 0x5865f2, success: 0x57f287, failure: 0xed4245, warning: 0xfee75c } as const;
const BUTTON_LABEL_MAX = 80;
const MAX_BUTTONS = 5;
const DESCRIPTION_MAX = 4000;
const REVIEW_PAGE_MAX = 3500;

export const customId = {
  start: (gateId: string) => `quiz:start:${gateId}`,
  answerButton: (sessionId: string, question: number, choice: number) => `quiz:ans:${sessionId}:${question}:${choice}`,
  answerSelect: (sessionId: string, question: number) => `quiz:sel:${sessionId}:${question}`,
  review: (sessionId: string, page: number) => `quiz:review:${sessionId}:${page}`,
  grant: (sessionId: string) => `quiz:grant:${sessionId}`,
};

export const truncate = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;

export const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** 収まらない行は件数だけを示して省略する */
export function joinLines(lines: string[], separator = "\n"): string {
  let result = "";
  for (const [i, line] of lines.entries()) {
    const next = result ? result + separator + line : line;
    if (next.length > DESCRIPTION_MAX) return `${result}\n…and ${lines.length - i} more`;
    result = next;
  }
  return result;
}

const respond = (
  type: InteractionResponseType.ChannelMessageWithSource | InteractionResponseType.UpdateMessage,
  data: APIInteractionResponseCallbackData,
): APIInteractionResponse => ({ type, data: { ...data, allowed_mentions: { parse: [] } } }) as APIInteractionResponse;

export const publicReply = (data: APIInteractionResponseCallbackData) =>
  respond(InteractionResponseType.ChannelMessageWithSource, data);

export const ephemeralReply = (data: APIInteractionResponseCallbackData | string) =>
  respond(InteractionResponseType.ChannelMessageWithSource, {
    ...(typeof data === "string" ? { content: truncate(data, 2000) } : data),
    flags: MessageFlags.Ephemeral,
  });

export const updateMessage = (data: APIInteractionResponseCallbackData) =>
  respond(InteractionResponseType.UpdateMessage, { content: "", embeds: [], components: [], ...data });

export const infoEmbed = (title: string, description: string): APIInteractionResponseCallbackData => ({
  embeds: [{ title: truncate(title, 256), description, color: COLOR.info }],
});

export const row = (
  ...components: APIComponentInMessageActionRow[]
): APIActionRowComponent<APIComponentInMessageActionRow> => ({ type: ComponentType.ActionRow, components });

type ActionStyle = ButtonStyle.Primary | ButtonStyle.Secondary | ButtonStyle.Success | ButtonStyle.Danger;

export const button = (id: string, label: string, style: ActionStyle, disabled = false) =>
  ({ type: ComponentType.Button, custom_id: id, label, style, disabled }) satisfies APIButtonComponent;

export interface IncidentView {
  title: string;
  detail: string;
  /** 重大なエラーでスタッフに依頼する対応 */
  action?: string;
  userId?: string;
  /** メンションするロール */
  mention: string | null;
  at: Date;
}

/** ログチャンネルに残すエラーの記録 */
export function incidentMessage({ title, detail, action, userId, mention, at }: IncidentView): APIInteractionResponseCallbackData {
  const lines = [
    ...(action ? [`**Action needed:** ${action}`] : []),
    ...(userId ? [`Triggered by: <@${userId}>`] : []),
    ...(detail ? [`\`\`\`\n${truncate(detail.replaceAll("`", "'"), 1000)}\n\`\`\``] : []),
  ];
  return {
    ...(mention && { content: `<@&${mention}> The quiz bot needs your attention. Please take a look.` }),
    embeds: [
      {
        title: truncate(`${action ? "🚨" : "⚠️"} ${title}`, 256),
        description: lines.join("\n"),
        color: action ? COLOR.failure : COLOR.warning,
        timestamp: at.toISOString(),
      },
    ],
    allowed_mentions: { parse: [], roles: mention ? [mention] : [] },
  };
}

export function panelMessage(gate: Gate): APIInteractionResponseCallbackData {
  return {
    embeds: [{ title: gate.title, description: gate.description ?? "Pass the quiz to receive the role.", color: COLOR.info }],
    components: [row(button(customId.start(gate.id), "Start quiz", ButtonStyle.Primary))],
  };
}

function answerComponents(sessionId: string, index: number, question: QuestionSnapshot, numbered: boolean) {
  if (question.type === "single" && question.choices.length <= MAX_BUTTONS) {
    return row(
      ...question.choices.map((choice, i) =>
        button(
          customId.answerButton(sessionId, index, i),
          numbered ? String(i + 1) : choice.label,
          ButtonStyle.Secondary,
        ),
      ),
    );
  }
  const multiple = question.type === "multiple";
  return row({
    type: ComponentType.StringSelect,
    custom_id: customId.answerSelect(sessionId, index),
    placeholder: multiple ? "Select all that apply" : "Select one",
    min_values: 1,
    max_values: multiple ? question.choices.length : 1,
    options: question.choices.map((choice, i) => ({ label: choice.label, value: String(i) })),
  });
}

function questionMessage({ session, gate }: SessionWithGate): APIInteractionResponseCallbackData {
  const index = session.currentIndex;
  const question = session.questionsSnapshot[index]!;
  const title = session.previewLabel ?? gate?.title ?? "Quiz";
  // ボタンに入りきらない選択肢は本文に番号付きで表示する
  const numbered =
    question.type === "single" &&
    question.choices.length <= MAX_BUTTONS &&
    question.choices.some((choice) => choice.label.length > BUTTON_LABEL_MAX);
  const description = [
    question.prompt,
    ...(numbered ? [question.choices.map((choice, i) => `**${i + 1}.** ${choice.label}`).join("\n")] : []),
    ...(question.type === "multiple" ? ["*Select all that apply.*"] : []),
  ].join("\n\n");
  const footer = [
    `Question ${index + 1} / ${session.total}`,
    ...(session.isPreview ? ["Preview", question.category, ...(question.difficulty ? [question.difficulty] : [])] : []),
  ].join(" • ");
  return {
    embeds: [{ title: truncate(title, 256), description, color: COLOR.info, footer: { text: footer } }],
    components: [answerComponents(session.id, index, question, numbered)],
  };
}

function reviewPages({ session }: SessionWithGate): string[] {
  const pages: string[] = [];
  for (const [i, question] of session.questionsSnapshot.entries()) {
    const selected = session.answers[i] ?? [];
    const labels = (ids: string[]) =>
      truncate(
        question.choices
          .filter((choice) => ids.includes(choice.id))
          .map((choice) => choice.label)
          .join(" / "),
        500,
      );
    const entry = [
      `**${isCorrect(question, selected) ? "✅" : "❌"} Question ${i + 1}** ${truncate(question.prompt, 300)}`,
      `Your answer: ${labels(selected)}`,
      `Correct answer: ${labels(question.answers)}`,
      ...(question.explanation ? [`Explanation: ${question.explanation}`] : []),
    ].join("\n");
    const last = pages.at(-1);
    if (last !== undefined && last.length + entry.length + 2 <= REVIEW_PAGE_MAX) {
      pages[pages.length - 1] = `${last}\n\n${entry}`;
    } else {
      pages.push(entry);
    }
  }
  return pages;
}

export interface ResultOptions {
  page?: number;
  /** 合格したがロールを付与できていないときの説明。再取得ボタンを表示する。 */
  grantError?: string | null;
}

function resultMessage(target: SessionWithGate, { page = 0, grantError }: ResultOptions): APIInteractionResponseCallbackData {
  const { session, gate } = target;
  const passed = session.status === "passed";
  const lines = [`Score: **${session.score} / ${session.total}**`];
  if (gate?.passType === "percentage") lines.push(`Pass mark: ${gate.passThreshold}%`);
  if (session.isPreview) {
    lines.push("This is a preview, so no role is granted and no cooldown is recorded.");
    if (!gate) lines.push("Category previews count as passed only if every answer is correct.");
  } else if (grantError) {
    lines.push(`⚠️ You passed, but the role could not be granted.\n${grantError}`);
  } else if (passed && gate) {
    lines.push(`You have been given <@&${gate.roleId}>.`);
  } else if (gate && gate.cooldownSeconds > 0 && session.finishedAt) {
    const retryAt = Math.floor(session.finishedAt.getTime() / 1000) + gate.cooldownSeconds;
    lines.push(`You can try again <t:${retryAt}:R>.`);
  }

  const heading = `${session.isPreview ? `[Preview] ${session.previewLabel ?? ""}: ` : ""}${passed ? "🎉 Passed" : "Not passed"}`;
  const embeds: APIEmbed[] = [
    { title: truncate(heading, 256), description: lines.join("\n"), color: passed ? COLOR.success : COLOR.failure },
  ];
  const components = [];

  if (session.isPreview || gate?.showExplanations) {
    const pages = reviewPages(target);
    const current = Math.min(Math.max(page, 0), pages.length - 1);
    const suffix = pages.length > 1 ? ` (${current + 1}/${pages.length})` : "";
    embeds.push({ title: `Answers and explanations${suffix}`, description: pages[current]!, color: COLOR.info });
    if (pages.length > 1) {
      components.push(
        row(
          button(customId.review(session.id, current - 1), "Previous", ButtonStyle.Secondary, current === 0),
          button(customId.review(session.id, current + 1), "Next", ButtonStyle.Secondary, current === pages.length - 1),
        ),
      );
    }
  }
  if (grantError) components.push(row(button(customId.grant(session.id), "Retry granting role", ButtonStyle.Primary)));
  return { embeds, components };
}

/** セッションの現在の状態（出題中または結果）を描画する。 */
export const sessionMessage = (target: SessionWithGate, options: ResultOptions = {}): APIInteractionResponseCallbackData =>
  target.session.status === "in_progress" ? questionMessage(target) : resultMessage(target, options);
