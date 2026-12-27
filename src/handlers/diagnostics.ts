import type { APIInteractionResponseCallbackData } from "discord-api-types/v10";
import type { Gate } from "../db/schema";
import { diagnosisScreen, diagnosticsScreen } from "../discord/diagnosis-messages";
import { probeRoleSetup } from "../discord/rest";
import { describeCause } from "../report";
import { diagnose, type DiagnosisInput, type GateDiagnosis } from "../services/diagnosis";
import { listGates } from "../services/gates";
import { countQuestions } from "../services/packs";
import { groupPanels, type PanelGroup } from "../services/panels";
import type { HandlerContext } from "./context";
import { currentPanelHash } from "./panels";

/*
 * ゲートの診断。読み取りだけを行い、データベースも Discord も変更しない。
 * 確認できなかった項目は、ログチャンネルにも投稿せず、不明として本人に見せる。原因は Workers のログにだけ残す。
 * 通信の回数は、ゲートの数によらず一定にする。
 */

const logFailure = (cause: unknown) => console.error("Gate diagnosis incomplete", describeCause(cause));

/** `gateId` を省略すると、サーバーのすべてのパネルを含める */
async function readInput(ctx: HandlerContext, guildId: string, gateId?: string): Promise<DiagnosisInput> {
  const orUnknown = <T>(task: Promise<T>): Promise<T | null> =>
    task.catch((error) => {
      logFailure(error);
      return null;
    });
  const [{ roles, botRoleIds, errors }, questions, panels] = await Promise.all([
    probeRoleSetup(ctx, guildId),
    orUnknown(countQuestions(ctx.db, guildId)),
    orUnknown(groupPanels(ctx.db, guildId, ctx.now(), gateId)),
  ]);
  errors.forEach(logFailure);
  return { guildId, roles, botRoleIds, questions, panels };
}

async function assess(gate: Gate, input: DiagnosisInput, panels: PanelGroup[] | null): Promise<GateDiagnosis> {
  // パネルのないゲートでは、比べる相手がないハッシュの計算を省く
  return diagnose(gate, { ...input, panels }, panels?.length ? await currentPanelHash(gate) : "");
}

export async function diagnoseGates(ctx: HandlerContext, guildId: string, page: number): Promise<APIInteractionResponseCallbackData> {
  const [gates, input] = await Promise.all([listGates(ctx.db, guildId), readInput(ctx, guildId)]);
  const byGate = new Map<string, PanelGroup[]>();
  for (const group of input.panels ?? []) byGate.set(group.gateId, [...(byGate.get(group.gateId) ?? []), group]);
  const diagnoses = await Promise.all(gates.map((gate) => assess(gate, input, input.panels && (byGate.get(gate.id) ?? []))));

  for (const { id } of gates) byGate.delete(id);
  const oldPanels = [...byGate.values()].flat().reduce((sum, group) => sum + group.total, 0);
  return diagnosticsScreen({ diagnoses, input, oldPanels, checkedAt: ctx.now() }, page);
}

/** `gate` は操作者のサーバーのもの。`page` は一覧に戻るときのページ */
export async function diagnoseGate(ctx: HandlerContext, gate: Gate, page: number): Promise<APIInteractionResponseCallbackData> {
  const input = await readInput(ctx, gate.guildId, gate.id);
  return diagnosisScreen(await assess(gate, input, input.panels), ctx.now(), page || 0);
}
