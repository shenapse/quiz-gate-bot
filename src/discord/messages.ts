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
import type { Gate, QuizSession } from "../db/schema";
import { categoryLabel } from "../quiz/category";
import { totalQuestions } from "../quiz/rules";
import { isCorrect } from "../quiz/scoring";
import type { QuestionSnapshot } from "../quiz/types";
import { earnedRoleId, type SessionWithGate } from "../services/sessions";

export const COLOR = { info: 0x5865f2, success: 0x57f287, failure: 0xed4245, warning: 0xfee75c } as const;
const BUTTON_LABEL_MAX = 80;
const MAX_BUTTONS = 5;
const DESCRIPTION_MAX = 4000;
const REVIEW_PAGE_MAX = 3500;

export const customId = {
  start: (gateId: string) => `quiz:start:${gateId}`,
  /** 無効にしたボタン用。押されることはない */
  closed: "quiz:closed",
  answerButton: (sessionId: string, question: number, choice: number) => `quiz:ans:${sessionId}:${question}:${choice}`,
  answerSelect: (sessionId: string, question: number) => `quiz:sel:${sessionId}:${question}`,
  /** 途中でやめる確認の画面を開く */
  giveUp: (sessionId: string) => `quiz:giveup:${sessionId}`,
  /** 途中でやめる。確認の後に回答が進んでいれば無効にするため、確認したときの問題の番号を含める */
  confirmGiveUp: (sessionId: string, question: number) => `quiz:giveup-yes:${sessionId}:${question}`,
  /** 確認をやめて、出題中の問題に戻る */
  resume: (sessionId: string) => `quiz:resume:${sessionId}`,
  review: (sessionId: string, page: number) => `quiz:review:${sessionId}:${page}`,
  grant: (sessionId: string) => `quiz:grant:${sessionId}`,
};

export const truncate = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;

export const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

export function formatDuration(seconds: number): string {
  if (seconds === 0) return "None";
  const units = [
    [86400, "day"],
    [3600, "hour"],
    [60, "minute"],
    [1, "second"],
  ] as const;
  let rest = seconds;
  return units
    .flatMap(([size, unit]) => {
      const amount = Math.floor(rest / size);
      rest %= size;
      return amount > 0 ? [plural(amount, unit)] : [];
    })
    .join(" ");
}

export const formatPass = (gate: Gate) => (gate.passType === "all" ? "All correct" : `At least ${gate.passThreshold}% correct`);

export const formatTimeLimit = ({ timeLimitSeconds }: Pick<Gate, "timeLimitSeconds">) =>
  timeLimitSeconds === null ? "None" : formatDuration(timeLimitSeconds);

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

/** 指定しなかった部分を空にして、前の画面の内容が残らないようにする */
export const replacement = (data: APIInteractionResponseCallbackData) => ({
  content: "",
  embeds: [],
  components: [],
  ...data,
  allowed_mentions: { parse: [] },
});

export const updateMessage = (data: APIInteractionResponseCallbackData) =>
  respond(InteractionResponseType.UpdateMessage, replacement(data));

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
  const details = [
    ...(gate.requiredRoleId ? [`**Role you need to take it:** <@&${gate.requiredRoleId}>`] : []),
    `**Role you get:** <@&${gate.roleId}>`,
    `**Questions:** ${totalQuestions(gate.rules)}`,
    `**To pass:** ${formatPass(gate)}`,
    ...(gate.timeLimitSeconds === null
      ? []
      : [`**Time limit:** ${formatTimeLimit(gate)} for the whole quiz, starting when you press **Start quiz**`]),
    `**Wait before retrying:** ${formatDuration(gate.cooldownSeconds)}`,
  ].join("\n");
  // 停止中も、途中の受験の再開とロールの受け取りに使うため、ボタンは有効のままにする
  const paused =
    "⏸ **This quiz is paused.** New attempts can't be started right now. If you already started or passed it, press **Start quiz** to continue or to get your role.";
  return {
    embeds: [
      {
        title: gate.title,
        description: [...(gate.pausedAt ? [paused] : []), ...(gate.description ? [gate.description] : []), details].join("\n\n"),
        color: gate.pausedAt ? COLOR.warning : COLOR.info,
      },
    ],
    components: [row(button(customId.start(gate.id), "Start quiz", ButtonStyle.Primary))],
  };
}

/** ゲートを削除した後の開始パネル。説明は残し、ボタンだけを無効にする。 */
export const closedPanelMessage = (): APIInteractionResponseCallbackData => ({
  components: [row(button(customId.closed, "Quiz closed", ButtonStyle.Secondary, true))],
});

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

const PROGRESS_CELLS = 10;

/** 回答済みの数に基づく進捗。全問に答えるまで満杯にならないよう、切り捨てる */
function progressBar({ currentIndex, total }: QuizSession): string {
  const cells = Math.min(total, PROGRESS_CELLS);
  const filled = Math.floor((currentIndex / total) * cells);
  return `${"▰".repeat(filled)}${"▱".repeat(cells - filled)} ${currentIndex} of ${total} answered`;
}

/** 残り時間は Discord の画面で更新される。実際の期限より後の時刻を示さないよう、切り捨てる */
function progressLines(session: QuizSession): string {
  const seconds = session.expiresAt && Math.floor(session.expiresAt.getTime() / 1000);
  return [progressBar(session), ...(seconds ? [`⏳ Time runs out <t:${seconds}:R> (<t:${seconds}:T>)`] : [])].join("\n");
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
    progressLines(session),
    question.prompt,
    ...(numbered ? [question.choices.map((choice, i) => `**${i + 1}.** ${choice.label}`).join("\n")] : []),
    ...(question.type === "multiple" ? ["*Select all that apply.*"] : []),
  ].join("\n\n");
  const footer = [
    `Question ${index + 1} / ${session.total}`,
    ...(session.previewLabel !== null
      ? ["Preview", categoryLabel(question.category), ...(question.difficulty ? [question.difficulty] : [])]
      : session.isPreview
        ? ["For fun"]
        : []),
  ].join(" • ");
  return {
    embeds: [{ title: truncate(title, 256), description, color: COLOR.info, footer: { text: footer } }],
    // 選択肢のボタンだけで1行の上限に達することがあるため、別の行に置く
    components: [
      answerComponents(session.id, index, question, numbered),
      row(button(customId.giveUp(session.id), "Give up", ButtonStyle.Secondary)),
    ],
  };
}

/** 途中でやめる前の確認の画面 */
export function giveUpMessage({ session, gate }: SessionWithGate): APIInteractionResponseCallbackData {
  const consequences = session.isPreview
    ? [session.previewLabel === null ? "You are playing for fun, so there is no cooldown." : "This is a preview, so nothing is recorded and there is no cooldown."]
    : [
        "This attempt will count as **not passed**, even if your answers so far were correct. You can't undo this.",
        gate && gate.cooldownSeconds > 0
          ? `You will have to wait **${formatDuration(gate.cooldownSeconds)}** before you can try again.`
          : "There is no wait before you can try again.",
        ...(gate?.pausedAt ? ["This quiz is paused, so you also can't try again until it is resumed."] : []),
      ];
  return {
    embeds: [{ title: "Give up this attempt?", description: [progressLines(session), consequences.join("\n")].join("\n\n"), color: COLOR.warning }],
    components: [
      row(
        button(customId.confirmGiveUp(session.id, session.currentIndex), "Give up", ButtonStyle.Danger),
        button(customId.resume(session.id), "Keep going", ButtonStyle.Secondary),
      ),
    ],
  };
}

/** 答えた問題だけを含める。途中で終わった受験の残りの正解を見せると、次の受験で使えてしまう */
function reviewPages({ session }: SessionWithGate): string[] {
  const pages: string[] = [];
  for (const [i, selected] of session.answers.entries()) {
    const question = session.questionsSnapshot[i]!;
    const labels = (ids: string[]) =>
      truncate(
        question.choices
          .filter((choice) => ids.includes(choice.id))
          .map((choice) => choice.label)
          .join(" / "),
        500,
      );
    const correct = isCorrect(question, selected);
    const entry = [
      `**${correct ? "✅" : "❌"} Question ${i + 1}**`,
      question.prompt,
      `> **Your answer:** ${labels(selected)}`,
      ...(correct ? [] : [`> **Correct answer:** ${labels(question.answers)}`]),
      ...(question.explanation ? [`\n${question.explanation}`] : []),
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

const DETAILS_CLEARED =
  "The answers and explanations for this result have expired. They are deleted 30 days after you finish a quiz. Your score and result are still saved.";

export interface ResultOptions {
  page?: number;
  /** 合格したがロールを付与できていないときの説明。再取得ボタンを表示する。 */
  grantError?: string | null;
  /** この合格で付与したロールを、今は持っていない */
  roleMissing?: boolean;
  /** 現在の時刻。渡すと、すでに終わった待機を案内しない */
  now?: Date;
}

const END_REASONS = {
  timed_out: "⌛ **Time ran out** before you answered every question. Answers sent after the time limit are not counted.",
  gave_up: "🏳️ **You gave up** before you answered every question.",
} as const;

function resultMessage(target: SessionWithGate, { page = 0, grantError, roleMissing, now }: ResultOptions): APIInteractionResponseCallbackData {
  const { session, gate } = target;
  const passed = session.status === "passed";
  // 管理者のプレビュー。isPreview だけなら、ロール取得済のメンバーの練習
  const adminPreview = session.previewLabel !== null;
  const lines = [
    ...(session.endReason ? [`${END_REASONS[session.endReason]}${session.isPreview ? "" : " This attempt counts as not passed."}`] : []),
    `Score: **${session.score} / ${session.total}**${session.endReason ? ` (${session.currentIndex} answered)` : ""}`,
  ];
  const retryAt = session.finishedAt && gate ? session.finishedAt.getTime() + gate.cooldownSeconds * 1000 : 0;
  if (gate) lines.push(`To pass: ${formatPass(gate)}`);
  if (adminPreview) {
    lines.push("This is a preview, so no role is granted and no cooldown is recorded.");
    if (!gate) lines.push("Category previews count as passed only if every answer is correct.");
  } else if (session.isPreview) {
    lines.push("You played this one for fun, so no role is granted and no cooldown is recorded.");
  } else if (grantError) {
    lines.push(`⚠️ You passed, but you don't have the role yet.\n${grantError}`);
    lines.push("You can close this message. To get the role later, press **Start quiz** on the panel. You won't have to take the quiz again.");
  } else if (passed) {
    const roleId = earnedRoleId(target);
    if (!roleId) {
      lines.push(
        "The quiz was changed after you passed, so this result can't be used to get a role. Press **Start quiz** on the panel to take it again.",
      );
    } else if (session.grantStatus !== "granted") {
      lines.push("This result is too old, so it can't be used to get a role. Press **Start quiz** on the panel to take the quiz again.");
    } else if (roleMissing) {
      lines.push(
        `You were already given <@&${roleId}> for this result, so it can't be used again. If you no longer have the role, press **Start quiz** on the panel to take the quiz again.`,
      );
    } else {
      lines.push(`You have been given <@&${roleId}>.`);
    }
  } else if (gate?.pausedAt) {
    lines.push("This quiz is paused, so you can't try again until it is resumed.");
  } else if (gate && gate.cooldownSeconds > 0 && !session.cooldownWaivedAt && retryAt > (now?.getTime() ?? 0)) {
    lines.push(`You can try again <t:${Math.ceil(retryAt / 1000)}:R> by pressing **Start quiz** on the panel.`);
  } else if (gate) {
    lines.push("To try again, press **Start quiz** on the panel.");
  }

  const heading = `${adminPreview ? `[Preview] ${session.previewLabel}: ` : ""}${passed ? "🎉 Passed" : "Not passed this time"}`;
  const embeds: APIEmbed[] = [
    { title: truncate(heading, 256), description: lines.join("\n"), color: passed ? COLOR.success : COLOR.failure },
  ];
  const components: ReturnType<typeof row>[] = [];

  if ((adminPreview || gate?.showExplanations) && session.detailsClearedAt) {
    embeds.push({ title: "Answers and explanations", description: DETAILS_CLEARED, color: COLOR.info });
  } else if (adminPreview || gate?.showExplanations) {
    const pages = reviewPages(target);
    const unanswered = session.total - session.currentIndex;
    if (unanswered > 0) {
      lines.push(`-# Unanswered questions (${unanswered}) and their answers are not shown.`);
      embeds[0]!.description = lines.join("\n");
    }
    if (pages.length === 0) return { embeds, components };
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
  if (grantError) components.push(row(button(customId.grant(session.id), "Get my role", ButtonStyle.Primary)));
  return { embeds, components };
}

/** セッションの現在の状態（出題中または結果）を描画する。 */
export const sessionMessage = (target: SessionWithGate, options: ResultOptions = {}): APIInteractionResponseCallbackData =>
  target.session.status === "in_progress" ? questionMessage(target) : resultMessage(target, options);
