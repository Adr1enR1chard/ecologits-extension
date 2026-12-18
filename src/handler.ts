import { computeImpact } from "./impacts/compute";
import type {
    BackgroundMessage,
    BackgroundReplies,
    BackgroundReply,
    CapturedResponse,
    ImpactResult,
} from "./messaging";
import { MODEL_MAPPINGS, type ModelMappings } from "./providers/models";
import { clearUsageData, recordImpact } from "./storage";
import { getAdapterStatuses, recordAdapterFailure, recordAdapterSuccess } from "./storage/health";

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * What a captured reply comes to, before anything is stored:
 * - `estimated`: EcoLogits computed its impacts;
 * - `not-estimated`: EcoLogits returned no impacts, an adapter failure;
 * - `crashed`: the computation threw, an adapter failure;
 * - `no-models`: a beta provider without models yet, refused without failure.
 */
export type Evaluation =
    | { kind: "estimated"; result: ImpactResult }
    | { kind: "not-estimated"; result: ImpactResult; failure: string }
    | { kind: "crashed"; error: unknown; failure: string }
    | { kind: "no-models"; error: Error };

/** Decides what a captured reply comes to. Pure: reads and writes no storage. */
export function evaluateCapturedResponse(
    captured: CapturedResponse,
    now: number,
    mappings: ModelMappings = MODEL_MAPPINGS,
): Evaluation {
    if (mappings[captured.provider] === undefined) {
        return { kind: "no-models", error: new Error(`no models for ${captured.provider} yet`) };
    }
    let result: ImpactResult;
    try {
        result = computeImpact(captured, now, mappings);
    } catch (error) {
        return { kind: "crashed", error, failure: errorMessage(error) };
    }
    if (result.impacts === null) {
        const codes = result.errors.map((e) => e.code).join(", ");
        return { kind: "not-estimated", result, failure: codes || "no impacts computed" };
    }
    return { kind: "estimated", result };
}

/**
 * Computes, persists and returns the impacts of a captured reply. Replies EcoLogits cannot
 * compute are reported as adapter failures, so the popup never shows a silent success.
 */
export async function processCapturedResponse(
    captured: CapturedResponse,
    now: number = Date.now(),
): Promise<ImpactResult> {
    const evaluation = evaluateCapturedResponse(captured, now);
    switch (evaluation.kind) {
        case "no-models":
            throw evaluation.error;
        case "crashed":
            await recordAdapterFailure(captured.provider, evaluation.failure, now);
            throw evaluation.error;
        case "not-estimated":
            await recordAdapterFailure(captured.provider, evaluation.failure, now);
            return evaluation.result;
        case "estimated":
            await Promise.all([
                recordImpact(evaluation.result),
                recordAdapterSuccess(captured.provider, now),
            ]);
            return evaluation.result;
    }
}

export function handleBackgroundMessage<T extends BackgroundMessage>(
    message: T,
    now?: number,
): Promise<BackgroundReplies[T["type"]]>;
export async function handleBackgroundMessage(
    message: BackgroundMessage,
    now: number = Date.now(),
): Promise<BackgroundReplies[BackgroundMessage["type"]]> {
    switch (message.type) {
        case "captured-response":
            return processCapturedResponse(message.payload, now);
        case "adapter-failure":
            await recordAdapterFailure(message.provider, message.error, now);
            return null;
        case "get-adapter-status":
            return getAdapterStatuses();
        case "clear-usage-data":
            await clearUsageData();
            return null;
    }
}

/** Handles a message and wraps the outcome, so callers never receive an untyped failure. */
export async function replyToMessage<T extends BackgroundMessage>(
    message: T,
    now?: number,
): Promise<BackgroundReply<BackgroundReplies[T["type"]]>> {
    try {
        return { ok: true, value: await handleBackgroundMessage(message, now) };
    } catch (error) {
        return { ok: false, error: errorMessage(error) };
    }
}
