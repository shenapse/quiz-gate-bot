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
import { isStopped } from "../services/orphans";
import { ATTEMPT_DAYS, DETAILS_DAYS, GRANT_DAYS, grantDeadline } from "../services/retention";
import {
  allGranted,
  failRolesOf,
  isGranted,
  isSingleRole,
  moderationOf,
  targetsOf,
  type FailOutcome,
  type FailSetting,
  type RoleProgress,
  type RoleTargets,
} from "../services/roles";
import { earnedRoles, isChecking, type SessionWithGate } from "../services/sessions";

export const COLOR = { info: 0x5865f2, success: 0x57f287, failure: 0xed4245, warning: 0xfee75c } as const;
const BUTTON_LABEL_MAX = 80;
const MAX_BUTTONS = 5;
const DESCRIPTION_MAX = 4000;
const REVIEW_PAGE_MAX = 3500;
/** 提出前の画面の1ページに並べる問題数の上限。変更する問題を選ぶメニューに収まる数（25）以下にする */
const CHECK_PAGE_QUESTIONS = 10;

export const customId = {
  start: (gateId: string) => `quiz:start:${gateId}`,
  /** 無効にしたボタン用。押されることはない */
  closed: "quiz:closed",
  answerButton: (sessionId: string, question: number, choice: number) => `quiz:ans:${sessionId}:${question}:${choice}`,
  answerSelect: (sessionId: string, question: number) => `quiz:sel:${sessionId}:${question}`,
  /** 途中でやめる確認の画面を開く */
  giveUp: (sessionId: string) => `quiz:giveup:${sessionId}`,
  /** 途中でやめる。確認の後に回答が進むか変わっていれば無効にするため、確認したときの状態を含める */
  confirmGiveUp: ({ id, currentIndex, answersRevision }: QuizSession) =>
    `quiz:giveup-yes:${id}:${currentIndex}:${answersRevision}`,
  /** 提出前の回答の一覧を表示する。提出後の解説（review）とは別 */
  check: (sessionId: string, page: number) => `quiz:check:${sessionId}:${page}`,
  /** 提出前に、回答を変更する問題を選ぶ */
  edit: (sessionId: string) => `quiz:edit:${sessionId}`,
  /** 回答を変更する。古い画面からの上書きを防ぐため、表示したときの answersRevision を含める */
  changeButton: ({ id, answersRevision }: QuizSession, question: number, choice: number) =>
    `quiz:change:${id}:${question}:${answersRevision}:${choice}`,
  changeSelect: ({ id, answersRevision }: QuizSession, question: number) => `quiz:change-sel:${id}:${question}:${answersRevision}`,
  /** 提出して合否を決める。表示した回答と違うものを提出しないよう、answersRevision を含める */
  submit: ({ id, answersRevision }: QuizSession) => `quiz:submit:${id}:${answersRevision}`,
  /** 確認をやめて、出題中の問題か提出前の画面に戻る */
  resume: (sessionId: string) => `quiz:resume:${sessionId}`,
  review: (sessionId: string, page: number) => `quiz:review:${sessionId}:${page}`,
  grant: (sessionId: string) => `quiz:grant:${sessionId}`,
};

export const truncate = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;

export const escapeMarkdown = (value: string): string => value.replace(/[\\*_~`|[\]()<>#@:]/g, "\\$&");

export const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

export const formatRoles = (ids: readonly string[]): string => ids.map((id) => `<@&${id}>`).join(", ");

export const SESSION_GONE =
  `This attempt has ended. The quiz may have been changed, 24 hours may have passed since you started, or the result may be more than ${ATTEMPT_DAYS} days old. Press **Start quiz** on the panel to start again.`;

/** 1つの合格での、ロールごとの処理の結果。画面とログで同じ表示にする。 */
export function describeRoleProgress({ grant, remove }: RoleTargets, progress: RoleProgress): string[] {
  const line = (label: string, ids: string[]) => (ids.length ? [`${label}: ${formatRoles(ids)}`] : []);
  return [
    ...line("✅ Given", grant.filter((id) => progress[id] === "granted")),
    ...line("✅ Already had", grant.filter((id) => progress[id] === "held")),
    ...line("⏳ Not given yet", grant.filter((id) => !isGranted(progress[id]))),
    ...line("✅ Removed", remove.filter((id) => progress[id] === "removed")),
    ...line("⏳ Not removed yet", remove.filter((id) => progress[id] === "failed" || !progress[id])),
  ];
}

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

export function formatPass(gate: Pick<Gate, "passType" | "passThreshold">): string {
  switch (gate.passType) {
    case "all":
      return "All correct";
    case "percentage":
      return `At least ${gate.passThreshold}% correct`;
    case "count":
      return `At least ${plural(gate.passThreshold, "correct answer")}`;
  }
}

export const formatTimeLimit = ({ timeLimitSeconds }: Pick<Gate, "timeLimitSeconds">) =>
  timeLimitSeconds === null ? "None" : formatDuration(timeLimitSeconds);

/** 不合格時の動作。`short` は、ロールのメンションを表示できないボタンなどで使う */
export function formatFailAction(setting: FailSetting, short = false): string {
  switch (setting.failAction) {
    case "none":
      return "Nothing";
    case "role": {
      const ids = failRolesOf(setting);
      return short ? `Give ${plural(ids.length, "role")}` : `Give ${formatRoles(ids)}`;
    }
    case "kick":
      return "Kick from server";
    case "ban":
      return "Ban from server";
  }
}

/** 不合格になると何が起こるかの、受験者への説明。何も起こらなければ null */
export function failureNotice(gate: FailSetting & Pick<Gate, "timeLimitSeconds">): string | null {
  const includes = ` This includes giving up${gate.timeLimitSeconds === null ? "" : " and running out of time"}.`;
  switch (gate.failAction) {
    case "none":
      return null;
    case "role":
      return `**If you don't pass:** You will be given ${formatRoles(failRolesOf(gate))}.${includes}`;
    case "kick":
      return `⚠️ **If you don't pass this quiz, you will be kicked from this server.**${includes}`;
    case "ban":
      return `⚠️ **If you don't pass this quiz, you will be banned from this server.**${includes}`;
  }
}

/** 不合格時の動作の結果。画面とログで同じ表示にする。 */
export function describeFailOutcome(outcome: FailOutcome): string[] {
  if (outcome.action === "role") {
    const { roleIds, progress, reason } = outcome;
    const line = (label: string, ids: string[]) => (ids.length ? [`${label}: ${formatRoles(ids)}`] : []);
    return [
      ...line("✅ Given for not passing", roleIds.filter((id) => progress[id] === "granted")),
      ...line("✅ Already had", roleIds.filter((id) => progress[id] === "held")),
      ...line("⚠️ Not given", roleIds.filter((id) => !isGranted(progress[id]))),
      ...(reason ? [`Reason: ${reason}`] : []),
    ];
  }
  const kick = outcome.action === "kick";
  switch (outcome.status) {
    case "done":
      return [kick ? "👢 Kicked from this server for not passing." : "🔨 Banned from this server for not passing."];
    case "left":
      return ["👢 Not kicked, because the member had already left this server."];
    case "failed":
      return [`⚠️ Not ${kick ? "kicked" : "banned"} from this server.`, `Reason: ${outcome.reason}`];
  }
}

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
  const targets = targetsOf(gate);
  const failure = failureNotice(gate);
  const details = [
    ...(gate.requiredRoleId ? [`**Role you need to take it:** <@&${gate.requiredRoleId}>`] : []),
    `**${targets.grant.length === 1 ? "Role" : "Roles"} you get:** ${formatRoles(targets.grant)}`,
    ...(targets.remove.length ? [`**Removed when you pass:** ${formatRoles(targets.remove)}`] : []),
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
        description: [...(gate.pausedAt ? [paused] : []), ...(gate.description ? [gate.description] : []), details, ...(failure ? [failure] : [])].join("\n\n"),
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

/** 選択肢のボタンかメニュー。`editing` なら回答の変更用で、現在の回答が分かるように表示する */
function answerComponents(session: QuizSession, index: number, question: QuestionSnapshot, numbered: boolean, editing: boolean) {
  const isSelected = (choiceId: string) => editing && session.answers[index]!.includes(choiceId);
  if (question.type === "single" && question.choices.length <= MAX_BUTTONS) {
    return row(
      ...question.choices.map((choice, i) =>
        button(
          editing ? customId.changeButton(session, index, i) : customId.answerButton(session.id, index, i),
          numbered ? String(i + 1) : choice.label,
          isSelected(choice.id) ? ButtonStyle.Primary : ButtonStyle.Secondary,
        ),
      ),
    );
  }
  const multiple = question.type === "multiple";
  return row({
    type: ComponentType.StringSelect,
    custom_id: editing ? customId.changeSelect(session, index) : customId.answerSelect(session.id, index),
    placeholder: multiple ? "Select all that apply" : "Select one",
    min_values: 1,
    max_values: multiple ? question.choices.length : 1,
    options: question.choices.map((choice, i) => ({
      label: choice.label,
      value: String(i),
      ...(isSelected(choice.id) && { default: true }),
    })),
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

const quizTitle = ({ session, gate }: SessionWithGate): string => session.previewLabel ?? gate?.title ?? "Quiz";

/** 本番以外の受験であることを示す表示 */
const kindLabels = ({ previewLabel, isPreview }: QuizSession): string[] =>
  previewLabel !== null ? ["Preview"] : isPreview ? ["For fun"] : [];

/** 出題中の問題、または `editIndex` を渡すと、提出前に回答を変更する問題の画面 */
function questionMessage(target: SessionWithGate, editIndex?: number): APIInteractionResponseCallbackData {
  const { session } = target;
  const editing = editIndex !== undefined;
  const index = editIndex ?? session.currentIndex;
  const question = session.questionsSnapshot[index]!;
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
    ...kindLabels(session),
    ...(session.previewLabel !== null ? [categoryLabel(question.category), ...(question.difficulty ? [question.difficulty] : [])] : []),
  ].join(" • ");
  return {
    embeds: [
      {
        title: truncate(`${editing ? "Change your answer: " : ""}${quizTitle(target)}`, 256),
        description,
        color: COLOR.info,
        footer: { text: footer },
      },
      ...(editing
        ? [{ title: "Your current answer", description: answerText(question, session.answers[index]!), color: COLOR.info }]
        : []),
    ],
    // 選択肢のボタンだけで1行の上限に達することがあるため、別の行に置く
    components: [
      answerComponents(session, index, question, numbered, editing),
      editing
        ? row(button(customId.check(session.id, checkPageOf(session, index)), "Back without changing", ButtonStyle.Secondary))
        : row(button(customId.giveUp(session.id), "Give up", ButtonStyle.Secondary)),
    ],
  };
}

/** 選んだ選択肢をすべて示す。25件の長い選択肢でも省略せずに収める */
function answerText(question: QuestionSnapshot, selected: string[]): string {
  const text = question.choices
    .filter((choice) => selected.includes(choice.id))
    .map((choice) => choice.label)
    .join(" / ");
  const escaped = escapeMarkdown(text);
  return escaped.length <= 2800 ? escaped : text;
}

const oneLine = (value: string): string => value.replace(/\s+/g, " ");

/** 一覧に載せる問題文の抜粋。途中で切れた装飾が、後の問題や回答の表示を崩さないようにする */
function excerpt(prompt: string): string {
  const line = oneLine(prompt);
  return line.length <= 200 && !line.includes("```") ? line : escapeMarkdown(truncate(line, 200));
}

/** 提出前の画面のページ。正誤や正解につながる情報は含めない */
function checkPages(session: QuizSession): { indexes: number[]; text: string }[] {
  const pages: { indexes: number[]; text: string }[] = [];
  for (const [i, question] of session.questionsSnapshot.entries()) {
    const entry = `**${i + 1}.** ${excerpt(question.prompt)}\n> **Your answer:** ${answerText(question, session.answers[i]!)}`;
    const last = pages.at(-1);
    if (last && last.indexes.length < CHECK_PAGE_QUESTIONS && last.text.length + entry.length + 2 <= REVIEW_PAGE_MAX) {
      last.indexes.push(i);
      last.text += `\n\n${entry}`;
    } else {
      pages.push({ indexes: [i], text: entry });
    }
  }
  return pages;
}

const checkPageOf = (session: QuizSession, question: number): number =>
  Math.max(0, checkPages(session).findIndex(({ indexes }) => indexes.includes(question)));

const OUTDATED =
  "⚠️ Your answers were changed after that screen was shown, so nothing was changed or submitted. These are your latest answers.";

/** 全問に答えた後、提出する前に回答を確認する画面 */
function checkMessage(target: SessionWithGate, { page = 0, question, outdated }: ViewOptions): APIInteractionResponseCallbackData {
  const { session, gate } = target;
  const failure = gate && !session.isPreview ? failureNotice(gate) : null;
  const pages = checkPages(session);
  const current = question === undefined ? Math.min(Math.max(Math.trunc(page), 0), pages.length - 1) : checkPageOf(session, question);
  const { indexes, text } = pages[current]!;
  const numbers = indexes.length > 1 ? `questions ${indexes[0]! + 1}–${indexes.at(-1)! + 1}` : `question ${indexes[0]! + 1}`;
  const footer = [...(pages.length > 1 ? [`Page ${current + 1} / ${pages.length}`] : []), "Not submitted yet", ...kindLabels(session)];
  return {
    ...(outdated && { content: OUTDATED }),
    embeds: [
      {
        title: truncate(`Check your answers: ${quizTitle(target)}`, 256),
        description: [
          progressLines(session),
          "Your answers are **not submitted yet**. You can change any of them. When you are ready, press **Submit answers**. You can't change them after that.",
          ...(failure ? [failure] : []),
          text,
        ].join("\n\n"),
        color: COLOR.info,
        footer: { text: footer.join(" • ") },
      },
    ],
    components: [
      row({
        type: ComponentType.StringSelect,
        custom_id: customId.edit(session.id),
        placeholder: `Change an answer (${numbers})`,
        options: indexes.map((i) => {
          const { prompt, choices } = session.questionsSnapshot[i]!;
          const labels = choices.filter(({ id }) => session.answers[i]!.includes(id)).map(({ label }) => label);
          return {
            label: truncate(`${i + 1}. ${oneLine(prompt)}`, 100),
            description: truncate(`Your answer: ${labels.join(" / ")}`, 100),
            value: String(i),
          };
        }),
      }),
      ...(pages.length > 1
        ? [
            row(
              button(customId.check(session.id, current - 1), "Previous", ButtonStyle.Secondary, current === 0),
              button(customId.check(session.id, current + 1), "Next", ButtonStyle.Secondary, current === pages.length - 1),
            ),
          ]
        : []),
      // 前の画面のボタンを連打しても提出にならないよう、前の画面と同じ位置には提出を置かない
      row(
        button(customId.giveUp(session.id), "Give up", ButtonStyle.Secondary),
        button(customId.submit(session), "Submit answers", ButtonStyle.Success),
      ),
    ],
  };
}

/** 提出前に、`question` 番目（0始まり）の回答を変更する画面。その間に提出していれば、現在の状態を表示する */
export const editMessage = (target: SessionWithGate, question: number): APIInteractionResponseCallbackData =>
  isChecking(target.session) && target.session.questionsSnapshot[question] ? questionMessage(target, question) : sessionMessage(target);

/** 途中でやめる前の確認の画面 */
export function giveUpMessage({ session, gate }: SessionWithGate): APIInteractionResponseCallbackData {
  const failure = {
    none: [],
    role: gate ? [`You will be given ${formatRoles(failRolesOf(gate))}.`] : [],
    kick: ["⚠️ **You will be kicked from this server.**"],
    ban: ["⚠️ **You will be banned from this server.**"],
  }[gate?.failAction ?? "none"];
  const consequences = session.isPreview
    ? [session.previewLabel === null ? "You are playing for fun, so there is no cooldown." : "This is a preview, so nothing is recorded and there is no cooldown."]
    : [
        "This attempt will count as **not passed**, even if your answers so far were correct. You can't undo this.",
        ...failure,
        gate && gate.cooldownSeconds > 0
          ? `You will have to wait **${formatDuration(gate.cooldownSeconds)}** before you can try again.`
          : "There is no wait before you can try again.",
        ...(gate && isStopped(gate) ? ["This quiz is paused, so you also can't try again until it is resumed."] : []),
      ];
  return {
    embeds: [{ title: "Give up this attempt?", description: [progressLines(session), consequences.join("\n")].join("\n\n"), color: COLOR.warning }],
    components: [
      row(
        button(customId.confirmGiveUp(session), "Give up", ButtonStyle.Danger),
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
  `The answers and explanations for this result have expired. They are deleted ${DETAILS_DAYS} days after you finish a quiz. Your score and result are kept for ${ATTEMPT_DAYS} days.`;

export interface ViewOptions {
  page?: number;
  /** 提出前の画面で、この番号（0始まり）の問題があるページを表示する */
  question?: number;
  /** ほかの画面で回答が変わっていたため、操作を反映しなかった */
  outdated?: boolean;
}

export interface ResultOptions extends ViewOptions {
  /** 合格したがロールを付与できていないときの説明。再取得ボタンを表示する。 */
  grantError?: string | null;
  /** この合格で付与したロールを、今は持っていない */
  roleMissing?: boolean;
  /** 不合格時の動作の結果。動作を行った直後だけ渡す */
  failOutcome?: FailOutcome | null;
  /** 現在の時刻。渡すと、すでに終わった待機を案内しない */
  now?: Date;
}

const END_REASONS = {
  timed_out: "⌛ **Time ran out** before you submitted your answers. Anything sent after the time limit is not counted.",
  gave_up: "🏳️ **You gave up** before you submitted your answers.",
} as const;

function resultMessage(target: SessionWithGate, { page = 0, grantError, roleMissing, failOutcome, now }: ResultOptions): APIInteractionResponseCallbackData {
  const { session, gate } = target;
  const passed = session.status === "passed";
  const earned = earnedRoles(target);
  const single = !earned || isSingleRole(earned);
  const untouched = gate?.removeRoleIds.length ? "no role is granted or removed" : "no role is granted";
  // 管理者のプレビュー。isPreview だけなら、ロール取得済のメンバーの練習
  const adminPreview = session.previewLabel !== null;
  const lines = [
    ...(session.endReason ? [`${END_REASONS[session.endReason]}${session.isPreview ? "" : " This attempt counts as not passed."}`] : []),
    `Score: **${session.score} / ${session.total}**${session.endReason ? ` (${session.currentIndex} answered)` : ""}`,
  ];
  const retryAt = session.finishedAt && gate ? session.finishedAt.getTime() + gate.cooldownSeconds * 1000 : 0;
  if (gate) lines.push(`To pass: ${formatPass(gate)}`);
  if (session.isPreview && !passed && gate && gate.failAction !== "none") {
    lines.push(`On failure: ${formatFailAction(gate)} (not applied, because this attempt doesn't count)`);
  }
  if (failOutcome) lines.push(...describeFailOutcome(failOutcome));
  if (adminPreview) {
    lines.push(`This is a preview, so ${untouched} and no cooldown is recorded.`);
    if (!gate) lines.push("Category previews count as passed only if every answer is correct.");
  } else if (session.isPreview) {
    lines.push(`You played this one for fun, so ${untouched} and no cooldown is recorded.`);
  } else if (grantError) {
    if (single) {
      lines.push(`⚠️ You passed, but you don't have the role yet.\n${grantError}`);
    } else {
      lines.push("⚠️ You passed, but your roles are not fully updated yet.", ...describeRoleProgress(earned!, session.roleProgress));
      if (earned!.remove.length > 0 && !allGranted(earned!, session.roleProgress)) {
        lines.push("Roles are removed only after you have every new role.");
      }
      lines.push(grantError);
    }
    lines.push(
      `You can close this message. To ${single ? "get the role" : "finish"} later, press **Start quiz** on the panel. You won't have to take the quiz again if you do this before <t:${Math.floor(grantDeadline(session).getTime() / 1000)}:f> (within ${GRANT_DAYS} days of passing).`,
    );
  } else if (passed) {
    if (!earned) {
      lines.push(
        "The quiz was changed after you passed, so this result can't be used to get a role. Press **Start quiz** on the panel to take it again.",
      );
      // 変更前に済んでいた分は取り消さない
      const received = targetsOf({ ...session, roleId: session.roleId ?? "" }).grant.filter((id) => session.roleProgress[id] === "granted");
      if (received.length > 0) lines.push(`Before the change, you were given ${formatRoles(received)}.`);
    } else if (session.grantStatus === "pending") {
      lines.push(
        `The ${GRANT_DAYS} days to ${single ? "get your role" : "finish your role changes"} after passing are over, so this result can't be used any more. Press **Start quiz** on the panel to take the quiz again.`,
      );
      // 期限が過ぎても、済んだ分は取り消さない
      const given = earned.grant.filter((id) => session.roleProgress[id] === "granted");
      const removed = earned.remove.filter((id) => session.roleProgress[id] === "removed");
      if (given.length > 0) lines.push(`Before that, you were given ${formatRoles(given)}.`);
      if (removed.length > 0) lines.push(`Removed: ${formatRoles(removed)}.`);
    } else if (session.grantStatus !== "granted") {
      lines.push("This result is too old, so it can't be used to get a role. Press **Start quiz** on the panel to take the quiz again.");
    } else if (roleMissing) {
      lines.push(
        `You were already given ${formatRoles(earned.grant)} for this result, so it can't be used again. If you no longer have ${single ? "the role" : "every role"}, press **Start quiz** on the panel to take the quiz again.`,
      );
    } else {
      const already = earned.grant.filter((id) => session.roleProgress[id] === "held");
      const given = earned.grant.filter((id) => !already.includes(id));
      const removed = earned.remove.filter((id) => session.roleProgress[id] === "removed");
      // 1つだけなら、渡した時点で記録が済んでいなかっただけの場合もあるため、区別しない
      lines.push(...(single || given.length ? [`You have been given ${formatRoles(single ? earned.grant : given)}.`] : []));
      if (!single && already.length > 0) lines.push(`You already had ${formatRoles(already)}.`);
      if (removed.length > 0) lines.push(`Removed: ${formatRoles(removed)}.`);
    }
  } else if (failOutcome && moderationOf({ failAction: failOutcome.action }) && !("reason" in failOutcome)) {
    // サーバーにいないため、再受験を案内しない
  } else if (gate && isStopped(gate)) {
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
  if (grantError) components.push(row(button(customId.grant(session.id), single ? "Get my role" : "Finish my roles", ButtonStyle.Primary)));
  return { embeds, components };
}

/** セッションの現在の状態（出題中、提出前の見直し中、または結果）を描画する。 */
export function sessionMessage(target: SessionWithGate, options: ResultOptions = {}): APIInteractionResponseCallbackData {
  if (target.session.status !== "in_progress") return resultMessage(target, options);
  return isChecking(target.session) ? checkMessage(target, options) : questionMessage(target);
}
