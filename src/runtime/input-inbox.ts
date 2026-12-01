import { randomUUID } from "node:crypto";
import type {
  AgentSessionState,
  InputAdmission,
  InputDelivery,
  UserInputRecord,
  UserImage,
  UserInputPresentation,
} from "./types.js";

export interface AdmitInputRequest {
  text: string;
  delivery: InputDelivery;
  expectedRunId?: string;
  messageId?: string;
  images?: UserImage[];
  presentation?: UserInputPresentation;
}

export class NoActiveRunError extends Error {
  constructor() {
    super("There is no active Sancho run to steer.");
    this.name = "NoActiveRunError";
  }
}

export class RunMismatchError extends Error {
  constructor(
    readonly expectedRunId: string,
    readonly activeRunId: string,
  ) {
    super(`Steer targeted run ${expectedRunId}, but the active run is ${activeRunId}.`);
    this.name = "RunMismatchError";
  }
}

export class InputConflictError extends Error {
  constructor(readonly messageId: string) {
    super(`Input message ${messageId} was already used with different content or delivery semantics.`);
    this.name = "InputConflictError";
  }
}

export class InputNotPendingError extends Error {
  constructor(readonly messageId: string) {
    super(`Input message ${messageId} is not pending and cannot be changed.`);
    this.name = "InputNotPendingError";
  }
}

export class InputInbox {
  prepareAdmission(state: Readonly<AgentSessionState>, request: AdmitInputRequest): UserInputRecord {
    const text = request.text.trim();
    if (!text && !request.images?.length) throw new Error("Message cannot be empty.");
    const id = request.messageId ?? randomUUID();
    const existing = state.userInputs.find((input) => input.id === id);
    if (existing) {
      const requeuedAfterRunEnd =
        request.delivery === "steer" &&
        existing.delivery === "follow_up" &&
        existing.targetRunId === null &&
        existing.status === "admitted";
      if (
        existing.text !== text || JSON.stringify(existing.images ?? []) !== JSON.stringify(request.images ?? []) ||
        JSON.stringify(existing.presentation) !== JSON.stringify(request.presentation) ||
        (!requeuedAfterRunEnd && existing.delivery !== request.delivery) ||
        (!requeuedAfterRunEnd &&
          request.delivery === "steer" &&
          request.expectedRunId !== undefined &&
          existing.targetRunId !== request.expectedRunId)
      ) {
        throw new InputConflictError(id);
      }
      return existing;
    }
    const targetRunId = this.resolveTargetRun(state, request);
    return {
      version: 1,
      id,
      sessionId: state.sessionId,
      targetRunId,
      delivery: request.delivery,
      text,
      ...(request.images?.length ? { images: structuredClone(request.images) } : {}),
      ...(request.presentation ? { presentation: structuredClone(request.presentation) } : {}),
      admittedSeq: state.nextInputSequence,
      status: "admitted",
      createdAt: new Date().toISOString(),
    };
  }

  pending(state: Readonly<AgentSessionState>): UserInputRecord[] {
    return state.userInputs
      .filter((input) => input.status === "admitted")
      .sort((left, right) => left.admittedSeq - right.admittedSeq)
      .map((input) => structuredClone(input));
  }

  pendingSteers(
    state: Readonly<AgentSessionState>,
    runId: string,
    cutoff = Number.POSITIVE_INFINITY,
  ): UserInputRecord[] {
    return this.pending(state).filter(
      (input) => input.delivery === "steer" && input.targetRunId === runId && input.admittedSeq <= cutoff,
    );
  }

  nextFollowUp(state: Readonly<AgentSessionState>): UserInputRecord | undefined {
    return this.pending(state).find((input) => input.delivery === "follow_up");
  }

  findPending(state: Readonly<AgentSessionState>, messageId: string): UserInputRecord {
    const input = state.userInputs.find((candidate) => candidate.id === messageId);
    if (!input || input.status !== "admitted") throw new InputNotPendingError(messageId);
    return structuredClone(input);
  }

  toAdmission(input: Readonly<UserInputRecord>): InputAdmission {
    return {
      messageId: input.id,
      delivery: input.delivery,
      targetRunId: input.targetRunId,
      admittedSeq: input.admittedSeq,
      status: input.status,
    };
  }

  private resolveTargetRun(state: Readonly<AgentSessionState>, request: AdmitInputRequest): string | null {
    if (request.delivery === "follow_up") return null;
    if (!state.activeRunId) throw new NoActiveRunError();
    if (request.expectedRunId && request.expectedRunId !== state.activeRunId) {
      throw new RunMismatchError(request.expectedRunId, state.activeRunId);
    }
    return state.activeRunId;
  }
}
