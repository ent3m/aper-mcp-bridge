import { randomUUID } from "node:crypto";

/** A page that went to sleep may come back; one that is gone never says so. */
const SESSION_IDLE_MS = 60 * 60_000;
/** How long a cancelled call may still ask, since a server need not say that it stopped. */
const CANCELLED_CALL_MS = 60_000;

export type RpcId = string | number | null;
export interface RpcParams {
  readonly _meta?: Record<string, unknown>;
  readonly [key: string]: unknown;
}
export interface RpcMessage {
  readonly jsonrpc: "2.0";
  readonly id?: RpcId;
  readonly method?: string;
  readonly params?: RpcParams;
  readonly result?: RpcParams;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

export const rpcError = (id: RpcId, code: number, message: string): RpcMessage => ({
  jsonrpc: "2.0",
  id,
  error: { code, message },
});
export const METHOD_NOT_FOUND = -32601;

/** One client's connection to a server of the older protocol. */
export interface RelaySession {
  readonly id: string;
  /** The elicitation capability of its `initialize`. */
  readonly elicitation: { readonly form?: unknown; readonly url?: unknown } | undefined;
  lastUsedAt: number;
}

/** Where the answer to a request goes, and what the server says about it before that. */
export interface RequestSink {
  notify(message: RpcMessage): void;
  /** Null for a request its own client cancelled, which gets no answer. */
  finish(message: RpcMessage | null): void;
}

interface PendingRequest {
  readonly sink: RequestSink;
  readonly originalId: RpcId;
  readonly originalProgressToken: unknown;
  readonly session: RelaySession | null;
  readonly isCall: boolean;
  clientGone: boolean;
}

/** A call its client cancelled, which many servers go on working on. */
interface CancelledCall {
  readonly session: RelaySession;
  readonly cancelledAt: number;
}

interface OpenQuestion {
  readonly serverId: RpcId;
  readonly request: number;
  readonly session: RelaySession;
}

/**
 * Lets many clients share one stdio connection. Request IDs and progress tokens get values of the
 * relay's own towards the server, since those of two clients may be equal, and the original ones
 * on the way back. Everything else in a message passes unchanged.
 *
 * What the server says outside any request, such as a changed list, reaches no client: that would
 * take a request each client holds open.
 */
export class MessageRelay {
  readonly #send: (message: RpcMessage) => void;
  readonly #now: () => number;
  readonly #pending = new Map<number, PendingRequest>();
  readonly #cancelledCalls = new Map<number, CancelledCall>();
  readonly #questions = new Map<string, OpenQuestion>();
  readonly #sessions = new Map<string, RelaySession>();
  #nextId = 1;

  constructor(send: (message: RpcMessage) => void, now: () => number = Date.now) {
    this.#send = send;
    this.#now = now;
  }

  // Clients to the server.

  /** Sends a request under an ID of the relay's own, which is returned. */
  request(message: RpcMessage, sink: RequestSink, session: RelaySession | null = null): number {
    const id = this.#nextId++;
    const token = message.params?._meta?.progressToken;
    this.#pending.set(id, {
      sink,
      originalId: message.id ?? null,
      originalProgressToken: token,
      session,
      isCall: message.method === "tools/call",
      clientGone: false,
    });
    this.#send({
      ...message,
      id,
      ...(token === undefined
        ? {}
        : {
            params: {
              ...message.params,
              _meta: { ...message.params?._meta, progressToken: id },
            },
          }),
    });
    return id;
  }

  notify(message: RpcMessage): void {
    this.#send(message);
  }

  /** Cancels a request of this session. Another session's request with the same ID stays. */
  cancel(session: RelaySession, message: RpcMessage): void {
    for (const [id, request] of this.#pending)
      if (request.session === session && request.originalId === message.params?.requestId) {
        this.#send({ ...message, params: { ...message.params, requestId: id } });
        if (request.isCall) this.#cancelledCalls.set(id, { session, cancelledAt: this.#now() });
        this.#drop(id, null);
      }
  }

  /**
   * The client closed the response. In the newer protocol that cancels the request. An older
   * server keeps working on it, and the call still counts as running until it answers.
   */
  clientLeft(id: number): void {
    const request = this.#pending.get(id);
    if (!request) return;
    request.clientGone = true;
    this.#declineQuestions(id);
    if (request.session) return;
    this.#send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } });
    this.#pending.delete(id);
  }

  /** A client's answer to a question the server asked. */
  answer(session: RelaySession, message: RpcMessage): void {
    const question = this.#questions.get(String(message.id));
    if (question?.session !== session) return;
    this.#questions.delete(String(message.id));
    this.#send({ ...message, id: question.serverId });
  }

  openSession(elicitation: RelaySession["elicitation"]): RelaySession {
    for (const session of this.#sessions.values()) this.#dropIfIdle(session);
    const id = randomUUID();
    const session = { id, elicitation, lastUsedAt: this.#now() };
    this.#sessions.set(id, session);
    return session;
  }

  /** The session, or null for one that ended, was dropped or never existed. */
  session(id: string): RelaySession | null {
    const session = this.#sessions.get(id);
    if (!session || this.#dropIfIdle(session)) return null;
    session.lastUsedAt = this.#now();
    return session;
  }

  endSession(session: RelaySession): void {
    this.#sessions.delete(session.id);
  }

  // The server to its clients.

  receive(message: RpcMessage): void {
    if (message.method === undefined) this.#receiveAnswer(message);
    else if (message.id !== undefined) this.#receiveRequest(message);
    else this.#receiveNotification(message);
  }

  /** The server is gone: every request still open ends with this message. */
  close(message: string): void {
    for (const [id, { originalId }] of this.#pending)
      this.#drop(id, rpcError(originalId, -32000, message));
  }

  #receiveAnswer(message: RpcMessage): void {
    this.#cancelledCalls.delete(message.id as number);
    const request = this.#pending.get(message.id as number);
    if (!request) return;
    this.#drop(message.id as number, { ...message, id: request.originalId });
  }

  /**
   * The server does not say which call its question belongs to, so only a single running call makes
   * that certain, without a cancelled call of another session that could be asking instead. Then
   * its client must still be there and accept this kind of question.
   */
  #receiveRequest(message: RpcMessage): void {
    if (message.method === "ping") {
      this.#send({ jsonrpc: "2.0", id: message.id!, result: {} });
      return;
    }
    if (message.method !== "elicitation/create") {
      this.#send(rpcError(message.id!, METHOD_NOT_FOUND, "Method not found"));
      return;
    }
    const calls = [...this.#pending].filter(([, request]) => request.isCall);
    const [id, call] = calls[0] ?? [];
    if (
      calls.length !== 1 ||
      !call?.session ||
      call.clientGone ||
      this.#cancelledElsewhere(call.session) ||
      !acceptsQuestion(call.session, message)
    ) {
      this.#decline(message.id!);
      return;
    }
    const questionId = randomUUID();
    this.#questions.set(questionId, {
      serverId: message.id!,
      request: id!,
      session: call.session,
    });
    call.sink.notify({ ...message, id: questionId });
  }

  /** Whether a call that another session cancelled may still be at work. */
  #cancelledElsewhere(session: RelaySession): boolean {
    for (const [id, call] of this.#cancelledCalls)
      if (this.#now() - call.cancelledAt >= CANCELLED_CALL_MS) this.#cancelledCalls.delete(id);
    return [...this.#cancelledCalls.values()].some((call) => call.session !== session);
  }

  #receiveNotification(message: RpcMessage): void {
    const params = message.params ?? {};
    if (message.method === "notifications/progress") {
      const request = this.#pending.get(params.progressToken as number);
      const progressToken = request?.originalProgressToken;
      request?.sink.notify({ ...message, params: { ...params, progressToken } });
    } else if (message.method === "notifications/cancelled") {
      // The server withdraws a question.
      for (const [questionId, question] of this.#questions)
        if (question.serverId === params.requestId) {
          this.#questions.delete(questionId);
          this.#pending
            .get(question.request)
            ?.sink.notify({ ...message, params: { ...params, requestId: questionId } });
        }
    }
  }

  /** Forgets a request and gives its client the last message. */
  #drop(id: number, last: RpcMessage | null): void {
    const request = this.#pending.get(id);
    this.#pending.delete(id);
    this.#declineQuestions(id);
    if (!request?.clientGone) request?.sink.finish(last);
  }

  #declineQuestions(request: number): void {
    for (const [id, question] of this.#questions)
      if (question.request === request) {
        this.#questions.delete(id);
        this.#decline(question.serverId);
      }
  }

  #decline(id: RpcId): void {
    this.#send({ jsonrpc: "2.0", id, result: { action: "decline" } });
  }

  #dropIfIdle(session: RelaySession): boolean {
    const used =
      this.#now() - session.lastUsedAt < SESSION_IDLE_MS ||
      [...this.#pending.values()].some(
        (request) => request.session === session && !request.clientGone,
      );
    if (!used) this.#sessions.delete(session.id);
    return !used;
  }
}

/** An empty elicitation capability means forms, as before there were other kinds. */
function acceptsQuestion({ elicitation }: RelaySession, message: RpcMessage): boolean {
  if (!elicitation) return false;
  if (message.params?.mode === "url") return elicitation.url !== undefined;
  return elicitation.form !== undefined || elicitation.url === undefined;
}
